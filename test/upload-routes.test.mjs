import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createUploadRoutes } from '../cloudflare/upload-routes.mjs';
import { createHandler } from '../cloudflare/handler.mjs';
import { signR2PutUrl } from '../cloudflare/r2-presign.mjs';
import { createOrder, authorizeCreateSession, checkD1RateLimit } from '../cloudflare/order-store.mjs';

const MIGRATION_SQL = readFileSync(new URL('../cloudflare/migrations/001_beaver_upload_sessions.sql', import.meta.url), 'utf8');
const PNG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4);
const JPG = Uint8Array.of(255, 216, 255, 1, 2, 3);
const ORIGIN = 'https://beaver-upload.yggmetro.com';
const OCTORD_TOKEN = 'ci_octord_token';

test('disabled customer hostname denies upload routes and shared Studio hostname keeps Access', async () => {
  const handle = createHandler({ pages: { '/upload.html': 'upload' } });
  const web = 'https://beaver-demo.yggmetro.com';
  const id = 'ups_' + 'a'.repeat(32);
  const paths = ['/u/' + id, '/api/upload-sessions/' + id, '/o/ord_demo', '/beaver-image.mjs', '/api/orders/ord_demo'];
  const env = { BEAVER_WEB_ORIGIN: web, BEAVER_UPLOAD_ORIGIN: ORIGIN };
  for (const path of paths) {
    assert.equal((await handle(new Request(ORIGIN + path), env)).status, 404, path);
  }
  const shared = { ...env, BEAVER_UPLOAD_ORIGIN: web, BEAVER_PUBLIC_UPLOAD_ENABLED: 'true' };
  assert.equal((await handle(new Request(web + '/u/' + id), shared)).status, 401);
  assert.equal((await handle(new Request(ORIGIN + '/u/' + id), { ...env, BEAVER_PUBLIC_UPLOAD_ENABLED: 'true' })).status, 200);
});

class SqliteD1 {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec(MIGRATION_SQL);
  }
  prepare(sql) {
    const stmt = this.db.prepare(sql);
    let params = [];
    return {
      bind(...v) { params = v; return this; },
      async first() { const r = stmt.get(...params); return r ? { ...r } : null; },
      async all() { return { results: stmt.all(...params).map((r) => ({ ...r })) }; },
      async run() { const r = stmt.run(...params); return { meta: { changes: Number(r.changes || 0) } }; },
      _exec() { const r = stmt.run(...params); return { meta: { changes: Number(r.changes || 0) } }; },
    };
  }
  async batch(stmts) {
    this.db.exec('BEGIN');
    try {
      const out = [];
      for (const s of stmts) out.push(s._exec());
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}

class MemoryR2 {
  constructor() { this.objects = new Map(); }
  async put(key, payload) {
    const b = payload instanceof ArrayBuffer ? new Uint8Array(payload) : Uint8Array.from(payload);
    this.objects.set(key, Uint8Array.from(b));
    return { key, size: b.length };
  }
  async head(key) {
    const v = this.objects.get(key);
    return v ? { key, size: v.length } : null;
  }
  async get(key) {
    const v = this.objects.get(key);
    return v ? { size: v.length, arrayBuffer: async () => Uint8Array.from(v).buffer } : null;
  }
  async delete(key) { this.objects.delete(key); }
}

test('stable order upload requires Access and a private session cannot be used on the public host', async () => {
  const web = 'https://beaver-demo.yggmetro.com';
  const issuer = 'https://beaver-access.example.test';
  const audience = 'beaver-studio';
  const owner = 'owner@example.test';
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const testKey = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'fixture' }] });
  const sign = email => new SignJWT({ email }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
    .setIssuer(issuer).setAudience(audience).setExpirationTime('5m').sign(privateKey);
  const auth = { 'Cf-Access-Jwt-Assertion': await sign(owner) };
  const env = {
    BEAVER_WEB_ORIGIN: web, BEAVER_UPLOAD_ORIGIN: ORIGIN, BEAVER_PUBLIC_UPLOAD_ENABLED: 'true',
    BEAVER_ACCESS_ISSUER: issuer, BEAVER_ACCESS_AUD: audience, BEAVER_ALLOWED_EMAIL: owner,
    UPLOAD_DB: new SqliteD1(), BEAVER_BUCKET: new MemoryR2(),
  };
  let now = 2_000_000_000_000, nextId = 0, signed = 0;
  const handle = createHandler({
    pages: { '/': '<body data-owner-studio="false">', '/upload.html': 'fixture upload form' },
    engine: {
      decodePng: async () => ({ width: 4, height: 4, rgba: new Uint8Array(64) }),
      renderSlotLayout: image => image,
      encodePng: async () => PNG,
    },
    testKey, clock: () => now,
    newId: () => (++nextId).toString(16).padStart(32, '0'),
    signPutUrl: async () => { signed++; return 'https://fixture.r2.cloudflarestorage.com/signed'; },
  });
  const { order, orderToken } = await createOrder(env, { createdBy: owner, now });
  const prefix = '/o/' + order.order_id;
  const sessionPath = '/api/orders/' + order.order_id + '/owner-upload-sessions';
  const call = (origin, path, init) => handle(new Request(origin + path, init), env);
  const post = (headers, body = { target: 'board', ttl_seconds: 60 }) => ({
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  assert.equal((await call(web, prefix + '/upload')).status, 401);
  assert.equal((await call(ORIGIN, prefix + '/upload', { headers: auth })).status, 404);
  assert.equal((await call(web, prefix + '/upload', { headers: { 'Cf-Access-Jwt-Assertion': await sign('other@example.test') } })).status, 403);
  assert.equal((await call(web, '/o/nonexistent/upload', { headers: auth })).status, 404);
  const page = await call(web, prefix + '/upload', { headers: auth });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), 'fixture upload form');
  assert.match(page.headers.get('Content-Security-Policy'), /r2\.cloudflarestorage\.com/);
  assert.match(await (await call(web, prefix, { headers: auth })).text(), /data-owner-studio="true"/);
  assert.match(await (await call(ORIGIN, prefix)).text(), /data-owner-studio="false"/);
  assert.equal((await call(web, sessionPath, post({ Origin: web, 'X-Beaver-Order-Token': orderToken }))).status, 401);
  assert.equal((await call(web, sessionPath, post({ ...auth, Origin: ORIGIN }))).status, 403);
  assert.equal((await call(ORIGIN, sessionPath, post({ ...auth, Origin: ORIGIN }))).status, 404);

  const createPrivate = async () => {
    const reply = await call(web, sessionPath, post({ ...auth, Origin: web }));
    assert.equal(reply.status, 201);
    return reply.json();
  };
  const first = await createPrivate();
  assert.equal(first.upload_page_url, web + prefix + '/upload');
  assert.equal(first.presigned_put_url, undefined);
  assert.equal(signed, 0);
  const readFirst = '/api/upload-sessions/' + first.session_id;
  assert.equal((await call(web, readFirst)).status, 401);
  assert.equal((await call(ORIGIN, readFirst)).status, 410);
  const read = await call(web, readFirst, { headers: auth });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).presigned_put_url, 'https://fixture.r2.cloudflarestorage.com/signed');
  assert.equal(signed, 1);
  const commit = '/api/orders/' + order.order_id + '/upload-sessions/' + first.session_id + '/commit';
  assert.equal((await call(ORIGIN, commit, post({ Origin: ORIGIN }, {}))).status, 410);
  now += 60_001;
  assert.equal((await (await call(web, readFirst, { headers: auth })).json()).error, 'SESSION_EXPIRED');
  const replacement = await createPrivate();
  assert.notEqual(replacement.session_id, first.session_id);
  assert.equal(replacement.order_id, first.order_id);
  assert.equal(replacement.upload_page_url, first.upload_page_url);
  const stored = await env.UPLOAD_DB.prepare("SELECT staging_key FROM beaver_upload_sessions WHERE session_id = ?")
    .bind(replacement.session_id).first();
  await env.BEAVER_BUCKET.put(stored.staging_key, PNG);
  const newCommit = '/api/orders/' + order.order_id + '/upload-sessions/' + replacement.session_id + '/commit';
  assert.equal((await call(web, newCommit, post({ Origin: web }, {}))).status, 401);
  const committed = await call(web, newCommit, post({ ...auth, Origin: web }, {}));
  assert.equal(committed.status, 200);
  const receipt = await committed.json();
  assert.equal(receipt.status, 'REGISTERED');
  assert.match(receipt.receipt_id, /^bvr_/);
  const recorded = await env.BEAVER_BUCKET.get('accepted/' + order.order_id + '/' + replacement.session_id + '.png');
  assert.deepEqual(new Uint8Array(await recorded.arrayBuffer()), PNG);
  const replay = await (await call(web, newCommit, post({ ...auth, Origin: web }, {}))).json();
  assert.equal(replay.receipt_id, receipt.receipt_id);
  const orderApi = '/api/orders/' + order.order_id;
  assert.equal((await call(ORIGIN, orderApi, { headers: { 'X-Beaver-Session-Id': replacement.session_id } })).status, 403);
  const savedOrder = await (await call(web, orderApi, { headers: auth })).json();
  assert.equal(savedOrder.order.board_session_id, replacement.session_id);
  assert.equal(savedOrder.order.slots.filter(slot => slot.has_art).length, 18);
});

test('upload-routes + aws4fetch presign + order-store auth + reconcile work against real SQLite schema', async () => {
  let now = 2_000_000_000_000;
  let seq = 0;
  const env = {
    UPLOAD_DB: new SqliteD1(),
    BEAVER_BUCKET: new MemoryR2(),
    BEAVER_UPLOAD_ORIGIN: ORIGIN,
    BEAVER_OCTORD_TOKEN: OCTORD_TOKEN,
    CF_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
    R2_BUCKET_NAME: 'the-beaver-upload-demo',
    R2_ACCESS_KEY_ID: 'ak_test',
    R2_SECRET_ACCESS_KEY: 'sk_test',
  };
  const { order, orderToken } = await createOrder(env, { createdBy: 'ci', now });
  let failRegister = false;
  let regCalls = 0;
  const routes = createUploadRoutes({
    clock: () => now,
    newId: () => (++seq).toString(16).padStart(32, '0'),
    signPutUrl: signR2PutUrl,
    checkRateLimit: checkD1RateLimit,
    authorizeCreate: ({ request, env: e, orderId, target, assetId }) =>
      authorizeCreateSession({ request, env: e, orderId, target, assetId }),
    registerAcceptedSource: async ({ sessionId }) => {
      regCalls += 1;
      if (failRegister) throw new Error('factory down');
      return { receiptId: `bvr_${sessionId}` };
    },
  });

  // Denied without token
  const denied = await routes.create(
    new Request(`${ORIGIN}/api/orders/${order.order_id}/upload-sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target: 'board' }),
    }),
    env,
    order.order_id
  );
  assert.equal(denied.status, 403);

  // Authorized with order token
  const created = await routes.create(
    new Request(`${ORIGIN}/api/orders/${order.order_id}/upload-sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Beaver-Order-Token': orderToken },
      body: JSON.stringify({ target: 'board' }),
    }),
    env,
    order.order_id
  );
  assert.equal(created.status, 201);
  const createdJson = await created.json();
  assert.equal(createdJson.presigned_put_url, undefined);

  // Read generates real aws4fetch presigned PUT URL
  const readRes = await routes.read(new Request(`${ORIGIN}/api/upload-sessions/${createdJson.session_id}`), env, createdJson.session_id);
  assert.equal(readRes.status, 200);
  const readJson = await readRes.json();
  assert.match(readJson.presigned_put_url, /X-Amz-Signature=/);

  // Stage JPG -> rejected 415
  const row = await env.UPLOAD_DB.prepare('SELECT staging_key FROM beaver_upload_sessions WHERE session_id = ?').bind(createdJson.session_id).first();
  await env.BEAVER_BUCKET.put(row.staging_key, JPG);
  const badCommit = await routes.commit(
    new Request(`${ORIGIN}/api/orders/${order.order_id}/upload-sessions/${createdJson.session_id}/commit`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    }),
    env,
    order.order_id,
    createdJson.session_id
  );
  assert.equal(badCommit.status, 415);

  // Second session: factory failure -> COMMITTED -> retry -> REGISTERED
  const created2 = await (await routes.create(
    new Request(`${ORIGIN}/api/orders/${order.order_id}/upload-sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OCTORD_TOKEN}` },
      body: JSON.stringify({ target: 'asset', asset_id: 'stickers-01' }),
    }),
    env,
    order.order_id
  )).json();
  const row2 = await env.UPLOAD_DB.prepare('SELECT staging_key FROM beaver_upload_sessions WHERE session_id = ?').bind(created2.session_id).first();
  await env.BEAVER_BUCKET.put(row2.staging_key, PNG);
  failRegister = true;
  const pendingRes = await routes.commit(
    new Request(`${ORIGIN}/api/orders/${order.order_id}/upload-sessions/${created2.session_id}/commit`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    }),
    env,
    order.order_id,
    created2.session_id
  );
  assert.equal(pendingRes.status, 503);
  assert.equal((await pendingRes.json()).status, 'COMMITTED');

  failRegister = false;
  const okRes = await routes.commit(
    new Request(`${ORIGIN}/api/orders/${order.order_id}/upload-sessions/${created2.session_id}/commit`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    }),
    env,
    order.order_id,
    created2.session_id
  );
  assert.equal(okRes.status, 200);
  assert.equal((await okRes.json()).status, 'REGISTERED');
  assert.equal(regCalls, 2);
});
