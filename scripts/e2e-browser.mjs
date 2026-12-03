import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createHandler } from '../cloudflare/handler.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const MIGRATION_SQL = readFileSync(new URL('../cloudflare/migrations/001_beaver_upload_sessions.sql', import.meta.url), 'utf8');
const OCTORD_TOKEN = 'e2e_octord_token';
const ACCESS_ISSUER = 'https://access-fixture.example.test';
const ACCESS_AUDIENCE = 'beaver-studio-fixture';
const OWNER_EMAIL = 'owner@example.test';

class SqliteD1Adapter {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec(MIGRATION_SQL);
  }
  prepare(sql) {
    const stmt = this.db.prepare(sql);
    let params = [];
    return {
      bind(...values) { params = values; return this; },
      async first() { const r = stmt.get(...params); return r ? { ...r } : null; },
      async all() { return { results: stmt.all(...params).map((r) => ({ ...r })) }; },
      async run() { const r = stmt.run(...params); return { meta: { changes: Number(r.changes || 0) } }; },
      _exec() { const r = stmt.run(...params); return { meta: { changes: Number(r.changes || 0) } }; },
    };
  }
  async batch(statements) {
    this.db.exec('BEGIN');
    try {
      const results = [];
      for (const s of statements) results.push(s._exec());
      this.db.exec('COMMIT');
      return results;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

class MemoryR2 {
  constructor() { this.objects = new Map(); }
  async put(key, payload, opts = {}) {
    const bytes = payload instanceof ArrayBuffer ? new Uint8Array(payload) : Uint8Array.from(payload);
    this.objects.set(key, { bytes: Uint8Array.from(bytes), customMetadata: opts.customMetadata || {} });
    return { key, size: bytes.byteLength };
  }
  async head(key) {
    const item = this.objects.get(key);
    return item ? { key, size: item.bytes.byteLength } : null;
  }
  async get(key) {
    const item = this.objects.get(key);
    if (!item) return null;
    const copy = Uint8Array.from(item.bytes);
    return {
      key, size: copy.byteLength,
      body: new ReadableStream({ start(c) { c.enqueue(copy); c.close(); } }),
      async arrayBuffer() { return Uint8Array.from(item.bytes).buffer; },
    };
  }
  async delete(key) { this.objects.delete(key); }
}

function parseZipEntries(zipBuffer) {
  const view = new DataView(zipBuffer.buffer, zipBuffer.byteOffset, zipBuffer.byteLength);
  const eocdOffset = zipBuffer.byteLength - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50);
  const count = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const entries = [];
  let ptr = cdOffset;
  for (let i = 0; i < count; i++) {
    const compressedSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOffset = view.getUint32(ptr + 42, true);
    const name = new TextDecoder().decode(zipBuffer.subarray(ptr + 46, ptr + 46 + nameLen));
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    entries.push({ name, data: zipBuffer.subarray(dataStart, dataStart + compressedSize) });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

const root = process.env.BEAVER_TEST_ENGINE_DIR;
assert.ok(root, 'Set BEAVER_TEST_ENGINE_DIR');
const eng = await import(pathToFileURL(resolve(root, 'cloudflare/worker/processor.mjs')));
const core = await import(pathToFileURL(resolve(root, 'assets/beaver-core.mjs')));
const crop = await import(pathToFileURL(resolve(root, 'cloudflare/worker/crop-layout-contract.mjs')));
const engine = { ...eng, ...core, ...crop };

const bucket = new MemoryR2();
const db = new SqliteD1Adapter();
const { publicKey, privateKey } = await generateKeyPair('RS256');
const keySet = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'browser-fixture' }] });
const accessToken = (email) => new SignJWT({ email })
  .setProtectedHeader({ alg: 'RS256', kid: 'browser-fixture' })
  .setIssuer(ACCESS_ISSUER).setAudience(ACCESS_AUDIENCE).setExpirationTime('5m').sign(privateKey);

let appOrigin;
let studioOrigin;
let r2Origin;
let now = Date.now();
let expiredOwnerKey;

// 1. Local R2 CORS PUT server (simulates *.r2.cloudflarestorage.com presigned PUT)
const r2Server = createServer(async (req, res) => {
  if ([appOrigin, studioOrigin].includes(req.headers.origin)) {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'PUT');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'ETag');
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
  if (req.method === 'PUT') {
    const key = decodeURIComponent(new URL(req.url, r2Origin).pathname.slice(1));
    if (key.startsWith('staging/_owner/') && !expiredOwnerKey) {
      expiredOwnerKey = key;
      now += 900_001;
      req.resume();
      res.writeHead(403).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    await bucket.put(key, Buffer.concat(chunks));
    res.writeHead(200, { ETag: '"e2e-etag"' }).end();
    return;
  }
  res.writeHead(404).end();
});

await new Promise((r) => r2Server.listen(0, '127.0.0.1', r));
r2Origin = `http://127.0.0.1:${r2Server.address().port}`;

const pages = {
  '/': readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'),
  '/beaver-image.mjs': readFileSync(new URL('../public/beaver-image.mjs', import.meta.url), 'utf8'),
  '/upload.html': readFileSync(new URL('../public/upload.html', import.meta.url), 'utf8'),
  '/customer.html': readFileSync(new URL('../public/customer.html', import.meta.url), 'utf8'),
  '/customer.mjs': readFileSync(new URL('../public/customer.mjs', import.meta.url), 'utf8'),
};

let handlerRef;
async function serveApp(req, res, origin) {
  const url = new URL(req.url, origin);
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const webReq = new Request(url, {
    method: req.method,
    headers: req.headers,
    ...(body && !['GET', 'HEAD'].includes(req.method) ? { body } : {}),
  });
  const env = {
    BEAVER_WEB_ORIGIN: studioOrigin,
    BEAVER_UPLOAD_ORIGIN: appOrigin,
    BEAVER_PUBLIC_UPLOAD_ENABLED: 'true',
    BEAVER_ALLOW_LOCALHOST_ORIGIN: 'true',
    BEAVER_TEST_R2_ORIGIN: r2Origin,
    BEAVER_OCTORD_TOKEN: OCTORD_TOKEN,
    BEAVER_ACCESS_ISSUER: ACCESS_ISSUER,
    BEAVER_ACCESS_AUD: ACCESS_AUDIENCE,
    BEAVER_ALLOWED_EMAIL: OWNER_EMAIL,
    BEAVER_GUEST_UPLOAD_ENABLED: 'true',
    BEAVER_GUEST_SITE_KEY: 'e2e-public-key',
    BEAVER_GUEST_TURNSTILE_SECRET: 'e2e-guest-secret',
    UPLOAD_DB: db,
    BEAVER_BUCKET: bucket,
  };
  const webRes = await handlerRef(webReq, env);
  res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
  res.end(Buffer.from(await webRes.arrayBuffer()));
}
const appServer = createServer((req, res) => serveApp(req, res, appOrigin));
const studioServer = createServer((req, res) => serveApp(req, res, studioOrigin));

handlerRef = createHandler({
  pages,
  engine,
  testKey: keySet,
  clock: () => now,
  verifyGuestChallenge: async ({token}) => token === 'browser-test-verified',
  signPutUrl: async (_env, { key }) => `${r2Origin}/${key.split('/').map(encodeURIComponent).join('/')}?X-Amz-Signature=e2e`,
});

await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
appOrigin = `http://127.0.0.1:${appServer.address().port}`;
await new Promise((r) => studioServer.listen(0, '127.0.0.1', r));
studioOrigin = `http://127.0.0.1:${studioServer.address().port}`;

const workDir = await mkdtemp(join(tmpdir(), 'beaver-e2e-'));
const rgba = new Uint8Array(400 * 400 * 4);
for (let y = 0; y < 400; y++) {
  for (let x = 0; x < 400; x++) {
    const i = (y * 400 + x) * 4;
    rgba[i] = (Math.floor(x / 100) * 60 + 40) % 256;
    rgba[i + 1] = (Math.floor(y / 100) * 60 + 50) % 256;
    rgba[i + 2] = 180;
    rgba[i + 3] = 255;
  }
}
const boardPngPath = join(workDir, 'board-4x4.png');
await writeFile(boardPngPath, Buffer.from(await engine.encodePng({ width: 400, height: 400, rgba })));
const fakePngPath = join(workDir, 'renamed-jpg.png');
await writeFile(fakePngPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]));

const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
});

async function runViewportFlow(label, viewport) {
  // Create order + session via Octord service auth
  const ordRes = await fetch(`${appOrigin}/api/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${OCTORD_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ product_type: 'stickers' }),
  });
  const ord = await ordRes.json();
  assert.equal(ordRes.status, 201);

  const sesRes = await fetch(`${appOrigin}/api/orders/${ord.order_id}/upload-sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${OCTORD_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'board', expected_mime: 'image/png', max_bytes: 15 * 1024 * 1024, ttl_seconds: 900 }),
  });
  const ses = await sesRes.json();
  assert.equal(sesRes.status, 201);

  const context = await browser.newContext({ viewport, acceptDownloads: true });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(ses.upload_page_url, { waitUntil: 'networkidle' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, `${label}: upload page horizontal overflow`);

  // Upload valid 4x4 PNG
  await page.locator('#file').setInputFiles(boardPngPath);
  await page.locator('#upload').click();
  await page.locator('#open-preview').waitFor({ state: 'visible', timeout: 15000 });
  const statusText = await page.locator('#status').textContent();
  assert.match(statusText, /ตรวจผ่านและรับเข้าใบงานเรียบร้อยแล้ว/);
  assert.match(statusText, /bvr_[0-9a-f]{32}/);

  // Navigate to preview & verify hash secret is stripped from address bar
  await page.locator('#open-preview').click();
  await page.locator('#tray .slot').first().waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await page.locator('#tray .slot').count(), 18, `${label}: 18 slots visible`);
  assert.equal(await page.evaluate(() => location.hash), '', `${label}: hash stripped from URL`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, `${label}: studio horizontal overflow`);

  // Approve & pack 18-PNG ZIP
  await page.locator('#reviewed').check();
  await page.locator('#pack').click();
  const downloadLink = page.locator('#pack-result a');
  await downloadLink.waitFor({ state: 'visible', timeout: 15000 });

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    downloadLink.click(),
  ]);
  const downloadedPath = join(workDir, `${label}.zip`);
  await download.saveAs(downloadedPath);
  const zipBytes = new Uint8Array(readFileSync(downloadedPath));
  const entries = parseZipEntries(zipBytes);
  assert.equal(entries.length, 18, `${label}: ZIP must have 18 files`);
  assert.deepEqual(entries.map((e) => e.name), [
    ...Array.from({ length: 16 }, (_, i) => String(i + 1).padStart(2, '0') + '.png'),
    'main.png',
    'tab.png',
  ]);
  for (const entry of entries) {
    const decoded = await engine.decodePng(entry.data);
    assert.ok(decoded.width > 0 && decoded.height > 0);
  }
  assert.deepEqual(pageErrors, [], `${label}: zero page errors`);
  await context.close();
}

async function runGuestFlow() {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  try {
    const turnstileScript = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=beaverGuestTurnstileLoaded';
    await context.route(url => url.href === turnstileScript, route => route.fulfill({
      contentType: 'application/javascript',
      body: `
        window.turnstile = {
          ready() { throw new Error('Turnstile.ready is incompatible with async loading'); },
          render(element, options) {
            element.dataset.fixture = 'ready';
            options.callback('browser-test-verified');
            return 'guest';
          },
          remove() {},
        };
        setTimeout(() => window.beaverGuestTurnstileLoaded(), 0);
      `,
    }));
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(appOrigin, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-file]').setInputFiles(boardPngPath);
    await page.locator('[data-fixture=ready]').waitFor({ state: 'attached' });
    await page.locator('[data-submit]').click();
    await page.locator('[data-panel="2"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.tile').count(), 18);
    assert.equal(await page.locator('[data-pack]').isDisabled(), true);
    await page.getByRole('button', { name: 'tab.png', exact: true }).click();
    await page.getByRole('dialog', { name: 'tab.png' }).waitFor();
    await page.getByRole('button', { name: 'กลับไปดูทั้ง 18 ช่อง' }).click();
    await page.locator('[data-confirm]').check();
    await page.locator('[data-pack]').click();
    const link = page.locator('[data-download]');
    await link.waitFor({ state: 'visible' });
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
    const zipPath = join(workDir, 'guest.zip');
    await download.saveAs(zipPath);
    const entries = parseZipEntries(new Uint8Array(readFileSync(zipPath)));
    assert.equal(entries.length, 18);
    assert.deepEqual(entries.slice(-2).map(entry => entry.name), ['main.png', 'tab.png']);
    assert.deepEqual(errors, []);
    console.log('Guest browser E2E passed: direct homepage, PNG selection, 18-slot review, 18-PNG ZIP');
  } finally {
    await context.close();
  }
}

async function runOwnerFlow() {
  const token = await accessToken(OWNER_EMAIL);
  const auth = { 'Cf-Access-Jwt-Assertion': token };
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    // Model what Cloudflare Access forwards to the protected hostname only.
    await context.route(url => url.origin === studioOrigin, route => route.continue({
      headers: { ...route.request().headers(), ...auth },
    }));
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(studioOrigin, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'สร้างใบงานและส่ง PNG', exact: true }).click();
    await page.locator('#upload').waitFor({ state: 'visible' });
    const stableUrl = page.url();
    const path = new URL(stableUrl).pathname;
    const match = /^\/o\/([^/]+)\/upload$/.exec(path);
    assert.ok(match, 'opened the stable upload page from Studio');
    const orderId = match[1];
    assert.equal(new URL(stableUrl).hash, '');
    const orderSessions = async () => (await db.prepare(
      'SELECT session_id, staging_key, status, expires_at_ms FROM beaver_upload_sessions WHERE order_id = ? ORDER BY created_at_ms',
    ).bind(orderId).all()).results;
    assert.deepEqual(await orderSessions(), [], 'opening the page does not create an upload session');

    assert.equal((await fetch(stableUrl)).status, 401);
    const wrongAccount = await accessToken('someone-else@example.test');
    assert.equal((await fetch(stableUrl, { headers: { 'Cf-Access-Jwt-Assertion': wrongAccount } })).status, 403);
    assert.equal((await fetch(appOrigin + path, { headers: auth })).status, 404);

    await page.locator('#file').setInputFiles(boardPngPath);
    await page.locator('#upload').click();
    await page.waitForFunction(() => document.querySelector('#status')?.textContent.includes('ตรวจผ่านและรับเข้าใบงานเรียบร้อยแล้ว'));
    assert.equal(page.url(), stableUrl);
    assert.match(await page.locator('#status').textContent(), /bvr_[0-9a-f]{32}/);
    const records = await orderSessions();
    assert.equal(records.length, 2);
    const [expired, accepted] = records;
    assert.equal(expired.staging_key, expiredOwnerKey);
    assert.ok(expired.expires_at_ms < now);
    assert.equal(accepted.status, 'REGISTERED');
    assert.deepEqual(
      bucket.objects.get(`accepted/${orderId}/${accepted.session_id}.png`).bytes,
      new Uint8Array(readFileSync(boardPngPath)),
    );
    assert.equal((await fetch(`${appOrigin}/api/upload-sessions/${accepted.session_id}`)).status, 410);
    assert.equal((await fetch(`${appOrigin}/api/orders/${orderId}`, {
      headers: { 'X-Beaver-Session-Id': accepted.session_id },
    })).status, 403);

    await page.reload({ waitUntil: 'domcontentloaded' });
    const preview = page.locator('#open-preview');
    await preview.waitFor({ state: 'visible' });
    assert.equal(await preview.getAttribute('href'), `/o/${orderId}`);
    await preview.click();
    await page.locator('#tray .slot').first().waitFor({ state: 'visible' });
    assert.equal(await page.locator('#tray .slot').count(), 18);
    assert.equal(await page.locator('#owner-upload-resume').getAttribute('href'), path);
    assert.deepEqual(errors, []);
    console.log('Owner browser E2E passed: signed test identity, anonymous and wrong-account denial, expiry recovery, exact PNG bytes, receipt, same order URL and 18-slot preview');
  } finally {
    await context.close();
  }
}

try {
  await runGuestFlow();
  await runOwnerFlow();
  await runViewportFlow('desktop', { width: 1280, height: 800 });
  await runViewportFlow('mobile', { width: 390, height: 844 });

  // Also test renamed JPG -> PNG rejection in real browser UI
  const ordRes = await fetch(`${appOrigin}/api/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${OCTORD_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ product_type: 'stickers' }),
  });
  const ord = await ordRes.json();
  const sesRes = await fetch(`${appOrigin}/api/orders/${ord.order_id}/upload-sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${OCTORD_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'board' }),
  });
  const ses = await sesRes.json();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(ses.upload_page_url, { waitUntil: 'networkidle' });
  await page.locator('#file').setInputFiles(fakePngPath);
  await page.locator('#upload').click();
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('INVALID_PNG_SIGNATURE'));
  await ctx.close();

  console.log('E2E browser tests passed: desktop (1280x800), mobile (390x844), 18-PNG ZIP verified, renamed JPG rejected');
} finally {
  await browser.close();
  await new Promise((r) => appServer.close(r));
  await new Promise((r) => studioServer.close(r));
  await new Promise((r) => r2Server.close(r));
  await rm(workDir, { recursive: true, force: true });
}
