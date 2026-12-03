import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Script, createContext } from 'node:vm';

test('Studio initializes and the sample proceeds through 18 slots to the ZIP link', async () => {
  const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const elements = new Map();
  const element = () => ({ value: '', hidden: false, children: [], dataset: {}, style: { setProperty() {} },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    focus() {}, setAttribute() {}, addEventListener() {} });
  const get = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  get('product').value = 'stickers';
  get('screen').value = 'chats';
  const document = { getElementById: get, createElement: element, querySelector: element,
    querySelectorAll: () => [], addEventListener() {} };
  const png = 'data:image/png;base64,sample';
  const tiles = Array.from({length:16}, (_, i) => png + i);
  let expected = tiles.concat([tiles[0], tiles[0]]);
  const imageModule = {
    sampleSheet: () => png,
    cutSheet: async url => { assert.equal(url, png); return tiles; },
    buildStickerZip: async slots => {
      assert.equal(slots.length, 18);
      assert.equal(slots.at(-2).name, 'main.png');
      assert.equal(slots.at(-1).name, 'tab.png');
      assert.deepEqual(Array.from(slots, slot => slot.art), expected);
      assert.deepEqual(Array.from(slots, slot => [slot.width,slot.height]),
        Array.from({length:16}, () => [370,320]).concat([[240,240],[96,74]]));
      return new Blob(['fixture']);
    },
  };
  const ctx = createContext({ document, window: { scrollTo() {} }, structuredClone, URL, setTimeout, imageModule });
  for (const { 1: attrs, 2: source } of page.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
    const script = attrs.includes('type="module"') ? '(()=>{' + source.replace(/import \{([^}]+)\} from "[^"]+";/, 'const {$1}=imageModule;') + '})();' : source;
    new Script(script).runInContext(ctx);
  }
  get('sample').onclick();
  assert.equal(get('source-image').src, png);
  await get('submit').onclick();
  assert.equal(get('tray').children.length, 18);
  assert.equal(get('workspace').hidden, false);
  get('reviewed').checked = true;
  get('reviewed').onchange();
  assert.equal(get('pack').disabled, false);
  await get('pack').onclick();
  const link = get('pack-result').children[0];
  assert.equal(link.download, 'the-beaver-line-stickers.zip');
  URL.revokeObjectURL(link.href);
  for (const [source, target] of [[3,16],[12,17]]) {
    get('tray').children[source].onclick();
    get('swap-slot').value = get('swap-slot').children[target].value;
    get('save-editor').onclick();
    [expected[source], expected[target]] = [expected[target], expected[source]];
  }
  get('reviewed').checked = true;
  get('reviewed').onchange();
  await get('pack').onclick();
  assert.notEqual(get('pack-result').children[0], link);
  assert.equal(get('pack-result').hidden, false);
  assert.equal(get('pack-result').children[0]?.download, 'the-beaver-line-stickers.zip',
    get('pack-message').textContent);
  URL.revokeObjectURL(get('pack-result').children[0].href);
});

test('stable owner upload starts on demand and renews a rejected R2 link for the same order', async () => {
  const file = new Blob(['fixture PNG'], { type: 'image/png' });
  const orderId = 'fixture-order';
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, {
      hidden: true, disabled: true,
      addEventListener(name, listener) { this[name] = listener; },
    });
    return elements.get(id);
  };
  get('file').files = [file];
  const seen = [];
  let nextSession = 0;
  let commitAttempts = 0;
  const good = data => Response.json({ ok: true, ...data });
  const fetch = async (url, init = {}) => {
    seen.push([url, init.method || 'GET']);
    if (url === '/api/orders/' + orderId) return good({ order: { order_id: orderId } });
    if (url === '/api/orders/' + orderId + '/owner-upload-sessions') {
      assert.equal(init.method, 'POST');
      assert.equal(JSON.parse(init.body).target, 'board');
      return good({ session_id: 'fixture-' + (++nextSession) });
    }
    if (url.startsWith('/api/upload-sessions/fixture-')) return good({
      order_id: orderId, session_id: 'fixture-' + nextSession, status: 'PENDING',
      target: 'board', max_bytes: 1000, expires_at: new Date(Date.now() + 60_000).toISOString(),
      presigned_put_url: 'https://fixture.r2.cloudflarestorage.com/' + nextSession,
    });
    if (init.method === 'PUT') {
      assert.equal(init.body, file);
      return new Response(null, { status: nextSession === 1 ? 403 : 200 });
    }
    assert.equal(url, '/api/orders/' + orderId + '/upload-sessions/fixture-2/commit');
    assert.match(JSON.parse(init.body).client_sha256, /^[a-f0-9]{64}$/);
    if (++commitAttempts === 1) return Response.json({ status: 'COMMITTED' }, { status: 503 });
    return good({ status: 'REGISTERED', receipt_id: 'receipt-fixture' });
  };
  const page = readFileSync(new URL('../public/upload.html', import.meta.url), 'utf8');
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  new Script(script).runInContext(createContext({
    document: { getElementById: get }, location: { pathname: '/o/' + orderId + '/upload' },
    fetch, crypto, Uint8Array, setTimeout,
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(get('upload').disabled, false);
  assert.deepEqual(seen, [['/api/orders/' + orderId, 'GET']]);
  await get('upload').click();
  assert.equal(nextSession, 2);
  assert.equal(get('retry').hidden, false);
  assert.equal(get('upload').disabled, true);
  await get('retry').click();
  assert.equal(nextSession, 2);
  assert.equal(get('open-preview').href, '/o/' + orderId);
  assert.match(get('status').textContent, /receipt-fixture/);
  assert.equal(seen.filter(([, method]) => method === 'PUT').length, 2);
});
