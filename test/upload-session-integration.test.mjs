import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createHandler } from '../cloudflare/handler.mjs';

const MIGRATION_SQL = readFileSync(new URL('../cloudflare/migrations/001_beaver_upload_sessions.sql', import.meta.url), 'utf8');
const WEB_ORIGIN = 'https://beaver-demo.yggmetro.com';
const UPLOAD_ORIGIN = 'https://beaver-upload.yggmetro.com';
const ISSUER = 'https://id.test.invalid';
const AUD = 'beaver-studio-aud';
const ALLOWED_EMAIL = 'tester@example.invalid';
const OCTORD_TOKEN = 'octord_test_service_secret_12345';

class SqliteD1Adapter {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec(MIGRATION_SQL);
  }
  prepare(sql) {
    const db = this.db;
    const stmt = db.prepare(sql);
    let params = [];
    return {
      bind(...values) {
        params = values;
        return this;
      },
      async first() {
        const row = stmt.get(...params);
        return row ? { ...row } : null;
      },
      async all() {
        return { results: stmt.all(...params).map((r) => ({ ...r })) };
      },
      async run() {
        const res = stmt.run(...params);
        return { meta: { changes: Number(res.changes || 0) } };
      },
      _exec() {
        const res = stmt.run(...params);
        return { meta: { changes: Number(res.changes || 0) } };
      },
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
  constructor() {
    this.objects = new Map();
  }
  async put(key, payload, opts = {}) {
    if (opts.onlyIf?.get("If-None-Match") === "*" && this.objects.has(key)) return null;
    const bytes = payload instanceof ArrayBuffer
      ? new Uint8Array(payload)
      : ArrayBuffer.isView(payload)
        ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
        : new TextEncoder().encode(String(payload));
    const copy = Uint8Array.from(bytes);
    this.objects.set(key, { bytes: copy, customMetadata: opts.customMetadata || {}, httpMetadata: opts.httpMetadata || {} });
    return { key, size: copy.byteLength };
  }
  async head(key) {
    const item = this.objects.get(key);
    return item ? { key, size: item.bytes.byteLength, customMetadata: item.customMetadata } : null;
  }
  async get(key) {
    const item = this.objects.get(key);
    if (!item) return null;
    const copy = Uint8Array.from(item.bytes);
    return {
      key,
      size: copy.byteLength,
      customMetadata: item.customMetadata,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(copy);
          controller.close();
        },
      }),
      async arrayBuffer() {
        return Uint8Array.from(item.bytes).buffer;
      },
    };
  }
  async delete(key) {
    this.objects.delete(key);
  }
}

async function loadPinnedEngine() {
  const root = process.env.BEAVER_TEST_ENGINE_DIR;
  assert.ok(root, 'Set BEAVER_TEST_ENGINE_DIR to the pinned ygg-beaver checkout');
  const eng = await import(pathToFileURL(resolve(root, 'cloudflare/worker/processor.mjs')));
  const core = await import(pathToFileURL(resolve(root, 'assets/beaver-core.mjs')));
  const crop = await import(pathToFileURL(resolve(root, 'cloudflare/worker/crop-layout-contract.mjs')));
  return { ...eng, ...core, ...crop };
}

function parseZipEntries(zipBuffer) {
  const view = new DataView(zipBuffer.buffer, zipBuffer.byteOffset, zipBuffer.byteLength);
  const eocdOffset = zipBuffer.byteLength - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50, 'Valid ZIP EOCD');
  const count = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const entries = [];
  let ptr = cdOffset;
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(ptr, true), 0x02014b50, 'Central dir header');
    const compressedSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOffset = view.getUint32(ptr + 42, true);
    const name = new TextDecoder().decode(zipBuffer.subarray(ptr + 46, ptr + 46 + nameLen));
    assert.equal(view.getUint32(localOffset, true), 0x04034b50, 'Local file header');
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = zipBuffer.subarray(dataStart, dataStart + compressedSize);
    entries.push({ name, data });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function shaHex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function makeFixture({ engine, nowStart = 2_000_000_000_000, verifyGuestChallenge } = {}) {
  let now = nowStart;
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'k1' }] });
  const signAccess = (email = ALLOWED_EMAIL, aud = AUD) =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience(aud)
      .setExpirationTime('5m')
      .sign(privateKey);

  const pages = {
    '/': readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'),
    '/beaver-image.mjs': readFileSync(new URL('../public/beaver-image.mjs', import.meta.url), 'utf8'),
    '/upload.html': readFileSync(new URL('../public/upload.html', import.meta.url), 'utf8'),
    '/customer.html': readFileSync(new URL('../public/customer.html', import.meta.url), 'utf8'),
    '/customer.mjs': readFileSync(new URL('../public/customer.mjs', import.meta.url), 'utf8'),
  };

  const env = {
    BEAVER_WEB_ORIGIN: WEB_ORIGIN,
    BEAVER_UPLOAD_ORIGIN: UPLOAD_ORIGIN,
    BEAVER_PUBLIC_UPLOAD_ENABLED: 'true',
    BEAVER_ACCESS_ISSUER: ISSUER,
    BEAVER_ACCESS_AUD: AUD,
    BEAVER_ALLOWED_EMAIL: ALLOWED_EMAIL,
    BEAVER_OCTORD_TOKEN: OCTORD_TOKEN,
    CF_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
    R2_BUCKET_NAME: 'the-beaver-upload-demo',
    R2_ACCESS_KEY_ID: 'test-access-key',
    R2_SECRET_ACCESS_KEY: 'test-secret-key',
    UPLOAD_DB: new SqliteD1Adapter(),
    BEAVER_BUCKET: new MemoryR2(),
  };

  let seq = 0;
  const handler = createHandler({
    pages,
    engine,
    testKey: jwks,
    verifyGuestChallenge,
    clock: () => now,
    newId: () => (++seq).toString(16).padStart(32, '0'),
    cut: async () => [],
    pack: async () => new Uint8Array(),
  });

  const call = (origin, path, init = {}) => handler(new Request(origin + path, init), env);
  return {
    env,
    call,
    signAccess,
    advance(ms) { now += ms; },
    async createOrder(headers = { Authorization: `Bearer ${OCTORD_TOKEN}` }) {
      const res = await call(UPLOAD_ORIGIN, '/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ product_type: 'stickers' }),
      });
      return { res, body: await res.json() };
    },
  };
}

test('full R2 upload session flow: Octord create -> presign PUT -> commit -> Beaver 18-slot intake -> review -> 18-PNG ZIP', async () => {
  const engine = await loadPinnedEngine();
  const f = await makeFixture({ engine });

  // 1. Separated origin security checks
  assert.equal((await f.call(UPLOAD_ORIGIN, '/')).status, 404);
  assert.equal((await f.call(WEB_ORIGIN, '/')).status, 401);
  const accessJwt = await f.signAccess();
  assert.equal((await f.call(WEB_ORIGIN, '/', { headers: { 'cf-access-jwt-assertion': accessJwt } })).status, 200);
  assert.equal((await f.call(UPLOAD_ORIGIN, '/api/orders', { method: 'POST', body: '{}' })).status, 401);

  // 2. Create order with Octord service token
  const { res: ordRes, body: ordBody } = await f.createOrder();
  assert.equal(ordRes.status, 201);
  assert.equal(ordBody.order.slots.length, 18);
  const { order_id: orderId, order_token: orderToken } = ordBody;

  // 3. Create upload session fails without auth or with order_id alone
  const unauthCreate = await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}/upload-sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'board' }),
  });
  assert.equal(unauthCreate.status, 403);

  // 4. Create upload session with valid order_token (and check no presigned_put_url in chat response)
  const sesRes = await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}/upload-sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Beaver-Order-Token': orderToken },
    body: JSON.stringify({ target: 'board', expected_mime: 'image/png', max_bytes: 15 * 1024 * 1024, ttl_seconds: 900 }),
  });
  assert.equal(sesRes.status, 201);
  const ses = await sesRes.json();
  assert.equal(ses.presigned_put_url, undefined);
  assert.equal(ses.upload_page_url, `${UPLOAD_ORIGIN}/u/${ses.session_id}`);

  // 5. Upload page loads with connect-src allowing R2 and read endpoint returns real SigV4 URL
  const pageRes = await f.call(UPLOAD_ORIGIN, `/u/${ses.session_id}`);
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.headers.get('content-security-policy'), /https:\/\/\*\.r2\.cloudflarestorage\.com/);
  const readRes = await f.call(UPLOAD_ORIGIN, `/api/upload-sessions/${ses.session_id}`);
  assert.equal(readRes.status, 200);
  const view = await readRes.json();
  assert.match(view.presigned_put_url, /^https:\/\/0123456789abcdef0123456789abcdef\.r2\.cloudflarestorage\.com\/the-beaver-upload-demo\/staging\//);
  assert.match(view.presigned_put_url, /X-Amz-Signature=/);

  // 6. Simulate direct browser PUT of real 4x4 PNG (400x400 RGBA) into R2 staging key
  const rgba = new Uint8Array(400 * 400 * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 200; rgba[i + 1] = 120; rgba[i + 2] = 60; rgba[i + 3] = 255;
  }
  const boardPng = new Uint8Array(await engine.encodePng({ width: 400, height: 400, rgba }));
  const boardSha = await shaHex(boardPng);
  const dbRow = await f.env.UPLOAD_DB.prepare('SELECT staging_key FROM beaver_upload_sessions WHERE session_id = ?').bind(ses.session_id).first();
  await f.env.BEAVER_BUCKET.put(dbRow.staging_key, boardPng, { httpMetadata: { contentType: 'image/png' } });

  // 7. Commit -> verifies bytes, copies to accepted/, cuts 16 tiles via Beaver engine, returns durable receipt
  const commitRes = await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}/upload-sessions/${ses.session_id}/commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: UPLOAD_ORIGIN },
    body: JSON.stringify({ client_sha256: boardSha }),
  });
  assert.equal(commitRes.status, 200);
  const committed = await commitRes.json();
  assert.equal(committed.status, 'REGISTERED');
  assert.match(committed.receipt_id, /^bvr_[0-9a-f]{32}$/);

  // 8. Verify accepted/ immutable & staging overwritten later cannot affect accepted/ or slot images
  const acceptedObj = await f.env.BEAVER_BUCKET.get(`accepted/${orderId}/${ses.session_id}.png`);
  assert.ok(acceptedObj);
  assert.equal(await shaHex(new Uint8Array(await acceptedObj.arrayBuffer())), boardSha);
  await f.env.BEAVER_BUCKET.put(dbRow.staging_key, Uint8Array.of(0xff, 0xd8, 0xff, 0xe0)); // attacker reuses old presigned URL
  assert.equal(await shaHex(new Uint8Array(await (await f.env.BEAVER_BUCKET.get(`accepted/${orderId}/${ses.session_id}.png`)).arrayBuffer())), boardSha);

  // 9. Session read after REGISTERED does NOT return presigned_put_url
  const afterRead = await (await f.call(UPLOAD_ORIGIN, `/api/upload-sessions/${ses.session_id}`)).json();
  assert.equal(afterRead.status, 'REGISTERED');
  assert.equal(afterRead.presigned_put_url, undefined);

  // 10. Order preview requires valid session/token; loads 18 slots + images; approve + pack -> 18-PNG ZIP
  assert.equal((await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}`)).status, 403);
  const ordViewRes = await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}`, {
    headers: { 'X-Beaver-Session-Id': ses.session_id },
  });
  assert.equal(ordViewRes.status, 200);
  const ordView = await ordViewRes.json();
  assert.equal(ordView.order.status, 'BOARD_READY');
  assert.equal(ordView.order.slots.filter((s) => s.has_art).length, 18);

  const imgRes = await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}/slots/stickers-01/image`, {
    headers: { 'X-Beaver-Session-Id': ses.session_id },
  });
  assert.equal(imgRes.status, 200);
  const tileBytes = new Uint8Array(await imgRes.arrayBuffer());
  const tileDecoded = await engine.decodePng(tileBytes);
  assert.equal(tileDecoded.width, 100);
  assert.equal(tileDecoded.height, 100);

  // Pack without review must fail 409
  const unreviewedPack = await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}/pack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Beaver-Session-Id': ses.session_id, Origin: UPLOAD_ORIGIN },
    body: JSON.stringify({}),
  });
  assert.equal(unreviewedPack.status, 409);
  const packClaim = await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}/pack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Beaver-Session-Id': ses.session_id },
    body: JSON.stringify({ reviewed: true }),
  });
  assert.equal(packClaim.status, 409);

  // Approve and pack all 18 PNGs via Beaver engine
  const revRes = await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Beaver-Session-Id': ses.session_id, Origin: UPLOAD_ORIGIN },
    body: JSON.stringify({ reviewed: true }),
  });
  assert.equal(revRes.status, 200);

  const packRes = await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}/pack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Beaver-Session-Id': ses.session_id, Origin: UPLOAD_ORIGIN },
    body: JSON.stringify({ from_order: true, reviewed: true }),
  });
  assert.equal(packRes.status, 200);
  assert.equal(packRes.headers.get('content-type'), 'application/zip');
  const zipBuf = new Uint8Array(await packRes.arrayBuffer());
  const zipEntries = parseZipEntries(zipBuf);
  assert.equal(zipEntries.length, 18);
  assert.deepEqual(zipEntries.map((e) => e.name), [
    ...Array.from({ length: 16 }, (_, i) => String(i + 1).padStart(2, '0') + '.png'),
    'main.png',
    'tab.png',
  ]);
  for (let i = 0; i < 16; i++) {
    const d = await engine.decodePng(zipEntries[i].data);
    assert.equal(d.width, 370);
    assert.equal(d.height, 320);
  }
  const mainD = await engine.decodePng(zipEntries[16].data);
  assert.deepEqual([mainD.width, mainD.height], [240, 240]);
  const tabD = await engine.decodePng(zipEntries[17].data);
  assert.deepEqual([tabD.width, tabD.height], [96, 74]);
});

test('negative & resilience cases: bad type, corrupt PNG, oversize, SHA mismatch, expired, concurrent commit, factory failure & operator reconcile', async () => {
  const engine = await loadPinnedEngine();
  const f = await makeFixture({ engine });
  const { body: { order_id: orderId, order_token: orderToken } } = await f.createOrder();
  const authHeaders = { 'Content-Type': 'application/json', 'X-Beaver-Order-Token': orderToken };

  const newSession = async (extra = {}) => {
    const r = await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}/upload-sessions`, {
      method: 'POST', headers: authHeaders, body: JSON.stringify({ target: 'board', ...extra }),
    });
    assert.equal(r.status, 201);
    return (await r.json()).session_id;
  };
  const stage = async (sid, bytes) => {
    const row = await f.env.UPLOAD_DB.prepare('SELECT staging_key FROM beaver_upload_sessions WHERE session_id = ?').bind(sid).first();
    await f.env.BEAVER_BUCKET.put(row.staging_key, bytes);
  };
  const commit = (sid, body = {}) => f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}/upload-sessions/${sid}/commit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: UPLOAD_ORIGIN }, body: JSON.stringify(body),
  });

  // 1. Renamed JPEG -> 415 INVALID_PNG_SIGNATURE & no accepted object
  const s1 = await newSession();
  await stage(s1, Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10));
  const r1 = await commit(s1);
  assert.equal(r1.status, 415);
  assert.equal((await r1.json()).error, 'INVALID_PNG_SIGNATURE');
  assert.equal(await f.env.BEAVER_BUCKET.head(`accepted/${orderId}/${s1}.png`), null);

  // 2. Fake 8-byte PNG signature with corrupt body -> caught by Beaver decodePng (415 INVALID_PNG_DECODE)
  const s2 = await newSession();
  await stage(s2, Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4));
  const r2 = await commit(s2);
  assert.equal(r2.status, 415);
  assert.equal((await r2.json()).error, 'INVALID_PNG_DECODE');
  assert.equal(await f.env.BEAVER_BUCKET.head(`accepted/${orderId}/${s2}.png`), null);

  // 3. Oversized file -> 413 FILE_SIZE_OUT_OF_RANGE
  const validPng = new Uint8Array(await engine.encodePng({ width: 16, height: 16, rgba: new Uint8Array(16 * 16 * 4).fill(255) }));
  const s3 = await newSession({ max_bytes: 16 });
  await stage(s3, validPng);
  const r3 = await commit(s3);
  assert.equal(r3.status, 413);

  // 4. SHA-256 mismatch -> 422 SHA256_MISMATCH
  const s4 = await newSession();
  await stage(s4, validPng);
  const r4 = await commit(s4, { client_sha256: '0'.repeat(64) });
  assert.equal(r4.status, 422);
  assert.equal((await r4.json()).error, 'SHA256_MISMATCH');

  // 5. Expired token/session -> 410 SESSION_EXPIRED
  const s5 = await newSession({ ttl_seconds: 60 });
  await stage(s5, validPng);
  f.advance(61_000);
  assert.equal((await f.call(UPLOAD_ORIGIN, `/api/upload-sessions/${s5}`)).status, 410);
  assert.equal((await commit(s5)).status, 410);

  // 6. Concurrent commits -> one 200 REGISTERED, one 202 SESSION_IN_PROGRESS, single receipt
  const s6 = await newSession();
  await stage(s6, validPng);
  const [cA, cB] = await Promise.all([commit(s6), commit(s6)]);
  assert.ok([cA.status, cB.status].includes(200));
  assert.ok([cA.status, cB.status].includes(202));
  const receiptCount = (await f.env.UPLOAD_DB.prepare('SELECT COUNT(*) AS cnt FROM beaver_intake_receipts WHERE session_id = ?').bind(s6).first()).cnt;
  assert.equal(receiptCount, 1);

  // 7. Simulated Factory failure (R2 read fails during registration) -> 503 COMMITTED, then retry succeeds idempotently
  const s7 = await newSession();
  await stage(s7, validPng);
  const origGet = f.env.BEAVER_BUCKET.get.bind(f.env.BEAVER_BUCKET);
  let failAcceptedOnce = true;
  f.env.BEAVER_BUCKET.get = async (key) => {
    if (failAcceptedOnce && key.startsWith('accepted/')) {
      failAcceptedOnce = false;
      throw new Error('simulated transient R2 failure');
    }
    return origGet(key);
  };
  const failedCommit = await commit(s7);
  assert.equal(failedCommit.status, 503);
  const failedBody = await failedCommit.json();
  assert.equal(failedBody.status, 'COMMITTED');
  assert.equal(failedBody.error, 'FACTORY_REGISTRATION_PENDING');

  const retriedCommit = await commit(s7);
  assert.equal(retriedCommit.status, 200);
  const retriedBody = await retriedCommit.json();
  assert.equal(retriedBody.status, 'REGISTERED');
  assert.match(retriedBody.receipt_id, /^bvr_/);

  // 8. Operator-only reconciliation for stuck VERIFYING session
  const s8 = await newSession();
  await stage(s8, validPng);
  await f.env.UPLOAD_DB.prepare("UPDATE beaver_upload_sessions SET status = 'VERIFYING' WHERE session_id = ?").bind(s8).run();
  // Unauthenticated or order_token cannot call operator reconcile
  assert.equal((await f.call(UPLOAD_ORIGIN, `/api/operator/upload-sessions/${s8}/reconcile`, { method: 'POST', headers: { 'X-Beaver-Order-Token': orderToken } })).status, 401);
  // Operator (Access JWT or Octord Bearer) can reconcile VERIFYING -> PENDING cleanly
  const recRes = await f.call(UPLOAD_ORIGIN, `/api/operator/upload-sessions/${s8}/reconcile`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${OCTORD_TOKEN}` },
  });
  assert.equal(recRes.status, 200);
  assert.equal((await recRes.json()).status, 'PENDING');
  // Now commit succeeds
  assert.equal((await commit(s8)).status, 200);

  // 9. Slot-level asset replacement (target: 'asset', asset_id: 'main') + invalid slot rejected
  const badAsset = await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}/upload-sessions`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ target: 'asset', asset_id: 'nonexistent-slot' }),
  });
  assert.equal(badAsset.status, 403);
  const sMain = await f.call(UPLOAD_ORIGIN, `/api/orders/${orderId}/upload-sessions`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ target: 'asset', asset_id: 'main' }),
  });
  assert.equal(sMain.status, 201);
  const sMainId = (await sMain.json()).session_id;
  await stage(sMainId, validPng);
  const mainCommit = await commit(sMainId);
  assert.equal(mainCommit.status, 200);
  assert.equal((await mainCommit.json()).status, 'REGISTERED');
});

test('permanent customer URL registers one guest order and produces a reviewed ZIP of 18 PNGs', async () => {
  const engine = await loadPinnedEngine();
  let checks = 0;
  const f = await makeFixture({
    engine,
    verifyGuestChallenge: async ({ token, hostname }) => {
      checks++;
      return token === 'test-valid-token' && hostname === 'beaver-upload.yggmetro.com';
    },
  });
  Object.assign(f.env, { BEAVER_GUEST_UPLOAD_ENABLED: 'true', BEAVER_GUEST_SITE_KEY: 'test-site-key', BEAVER_GUEST_TURNSTILE_SECRET: 'test-secret' });
  const page = await f.call(UPLOAD_ORIGIN, '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /data-sitekey="test-site-key"/);
  assert.equal((await f.call(UPLOAD_ORIGIN, '/customer.mjs')).status, 200);
  assert.equal((await f.call(WEB_ORIGIN, '/')).status, 401);
  assert.equal((await f.call(UPLOAD_ORIGIN, '/api/orders', { method:'POST', body:'{}' })).status, 401);

  const pixels = new Uint8Array(80 * 80 * 4).fill(255);
  const png = new Uint8Array(await engine.encodePng({ width: 80, height: 80, rgba: pixels }));
  const sha = await shaHex(png);
  const attempt = 'c'.repeat(64);
  const submit = (overrides = {}, body = png) => f.call(UPLOAD_ORIGIN, '/api/customer/upload', {
    method: 'POST',
    headers: {
      Origin: UPLOAD_ORIGIN, 'CF-Connecting-IP': '198.51.100.12', 'Content-Type': 'image/png',
      'X-Beaver-Attempt': attempt, 'X-Beaver-Sha256': sha, 'X-Beaver-Challenge': 'test-valid-token',
      ...overrides,
    },
    body,
  });
  assert.equal((await submit({Origin: WEB_ORIGIN})).status, 403);
  assert.equal((await submit({'X-Beaver-Challenge':'bad'})).status, 403);
  assert.equal((await submit({'X-Beaver-Sha256':'0'.repeat(64)})).status, 422);
  const before = await f.env.UPLOAD_DB.prepare('SELECT count(*) AS n FROM beaver_orders').first();
  assert.equal(before.n, 0);

  const [first, second] = await Promise.all([submit(), submit()]);
  assert.ok([first.status, second.status].every(status => status === 200 || status === 202));
  const checksAfterCreation = checks;
  const response = await submit({'X-Beaver-Challenge':''});
  assert.equal(response.status, 200);
  const session = await response.json();
  assert.equal(session.status, 'REGISTERED');
  assert.equal(session.sha256, sha);
  assert.ok(session.receipt_id);
  assert.equal(session.presigned_put_url, undefined);
  const count = await f.env.UPLOAD_DB.prepare('SELECT count(*) AS n FROM beaver_orders WHERE created_by = ?').bind('guest').first();
  assert.equal(count.n, 1);
  assert.equal(checks, checksAfterCreation);
  assert.equal((await submit({'X-Beaver-Sha256':'0'.repeat(64)})).status, 409);
  const accepted = await f.env.BEAVER_BUCKET.get(`accepted/${session.order_id}/${session.session_id}.png`);
  assert.equal(await shaHex(new Uint8Array(await accepted.arrayBuffer())), sha);

  const path = '/api/orders/' + session.order_id;
  const headers = { 'Content-Type': 'application/json', 'X-Beaver-Session-Id': session.session_id };
  assert.equal((await f.call(UPLOAD_ORIGIN, path)).status, 403);
  const order = await (await f.call(UPLOAD_ORIGIN, path, {headers})).json();
  assert.equal(order.order.slots.filter(s => s.has_art).length, 18);
  const post = (tail, body) => f.call(UPLOAD_ORIGIN, path + tail, { method:'POST', headers, body:JSON.stringify(body) });
  assert.equal((await post('/pack', {})).status, 409);
  assert.equal((await post('/review', {reviewed:true})).status, 200);
  const packed = await post('/pack', {});
  assert.equal(packed.status, 200);
  const entries = parseZipEntries(new Uint8Array(await packed.arrayBuffer()));
  assert.deepEqual(entries.map(entry => entry.name),
    [...Array.from({length:16}, (_, i) => String(i + 1).padStart(2,'0') + '.png'), 'main.png', 'tab.png']);
  for (const entry of entries) assert.ok((await engine.decodePng(entry.data)).width > 0);
});
