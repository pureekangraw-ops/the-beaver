import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { build } from 'esbuild';

const buf = readFileSync('image-bridge.mjs', 'utf8');
const operations = buf
  .slice(buf.indexOf('  const { decodePng'), buf.indexOf('  let busy = false;'))
  .replace(' = engine ?? await loadPinnedEngine(repo);', ' = engine;');

const sources = [
  'assets/beaver-core.mjs',
  'cloudflare/worker/processor.mjs',
  'cloudflare/worker/crop-layout-contract.mjs',
];

const pages = {
  '/': readFileSync('public/index.html', 'utf8'),
  '/beaver-image.mjs': readFileSync('public/beaver-image.mjs', 'utf8'),
  '/upload.html': readFileSync('public/upload.html', 'utf8'),
  '/customer.html': readFileSync('public/customer.html', 'utf8'),
  '/customer.mjs': readFileSync('public/customer.mjs', 'utf8'),
};

const entry = `
${sources.map((p, i) => `import * as e${i} from './.worker-engine/${p}';`).join('\n')}
import { createHandler } from './cloudflare/handler.mjs';
const engine = { ...e0, ...e1, ...e2 };
${operations}
const pages = ${JSON.stringify(pages)};
export default { fetch: createHandler({ pages, engine, cut, pack }) };
`;

mkdirSync('.worker-build', { recursive: true });
await build({
  stdin: {
    contents: entry,
    resolveDir: process.cwd(),
    sourcefile: 'beaver-worker.mjs',
    loader: 'js',
  },
  platform: 'browser',
  target: 'es2023',
  format: 'esm',
  bundle: true,
  minify: true,
  outfile: '.worker-build/beaver-worker.mjs',
});
