// Loads the bundle in a real browser and reports what happened.
//
//   node web/smoke.mjs          offline: does the bundle load and does WASM run?
//   node web/smoke.mjs --sync   online:  does it reach the indexer and sync a wallet?
//
// Why this exists: `node web/build.mjs` succeeding proves the bundle *links*,
// which is a much weaker claim than it looks. wasm-bindgen initialises lazily,
// so a bundle can build and import cleanly and still fail the moment anything
// touches WebAssembly — which is exactly what happened before the wasm-bindgen
// plugin went into build.mjs.
//
// The page posts its result back rather than being screenshotted: Chrome's
// --dump-dom snapshots at a moment we'd have to guess, and --virtual-time-budget
// fakes timers without faking the network, so a sync test would be cut off
// mid-request. Posting means the browser decides when it is done.
//
// It also pins down the MIME types the app's own HTTP server has to serve:
// WebAssembly.instantiateStreaming rejects anything that isn't application/wasm.

import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'web', 'dist');
const SYNC = process.argv.includes('--sync');
const WRITE = process.argv.includes('--write');

if (!fs.existsSync(path.join(dist, 'index.js'))) {
  console.error('No bundle. Run: node web/build.mjs');
  process.exit(1);
}

const TYPES = {
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.html': 'text/html',
  '.map': 'application/json',
};

const PRELUDE = `
const log = [];
const post = (body) => navigator.sendBeacon('/result', body);
const say = (s) => { log.push(s); document.getElementById('out').textContent = log.join('\\n'); };
const tick = (s) => { say(s); post('PROGRESS\\n' + log.join('\\n')); };
const done = () => post('DONE\\n' + log.join('\\n'));

window.addEventListener('error', (e) => { say('PAGE ERROR: ' + e.message); done(); });
window.addEventListener('unhandledrejection', (e) => { say('UNHANDLED: ' + (e.reason?.stack ?? e.reason)); done(); });

const realLog = console.log.bind(console);
console.log = (...a) => { tick('console: ' + a.join(' ')); realLog(...a); };
console.warn = (...a) => tick('warn: ' + a.join(' '));
`;

const OFFLINE = `
try {
  await import('./index.js');
  say('IMPORT: ok');
  say('API: ' + Object.keys(window.Midnight ?? {}).join(', '));

  const r = await window.Midnight.selftest();
  say('SELFTEST: ok');
  say('  token=' + String(r.token).slice(0, 24) + '…');
  say('  coinPublicKey=' + String(r.coinPublicKey).slice(0, 24) + '…');

  // Proves the swapped-in private-state store is reachable, which would
  // otherwise only fail deep inside a real transaction.
  localStorage.setItem('smoke', '1');
  say('LOCALSTORAGE: ' + (localStorage.getItem('smoke') === '1' ? 'ok' : 'FAILED'));

  say('RESULT: PASS');
} catch (e) {
  say('RESULT: FAIL — ' + (e?.stack ?? e));
}
done();
`;

// Midnight's published genesis test seed. Not a secret, holds nothing; on a
// public network it is simply an empty wallet, which is all this needs — the
// claim under test is that the browser can reach the indexer and sync, not that
// any particular wallet has funds.
const SYNC_PROBE = `
try {
  await import('./index.js');
  say('IMPORT: ok');
  tick('CONNECT: syncing against preview (first run walks the chain; minutes)…');

  const started = Date.now();
  const beat = setInterval(() => tick('  … ' + Math.round((Date.now() - started) / 1000) + 's'), 15000);

  const r = await window.Midnight.connect({
    network: 'preview',
    seed: '0000000000000000000000000000000000000000000000000000000000000001',
    artifactsBaseUrl: location.origin + '/artifacts',
    // No contractAddress: this tests the wallet and indexer path only.
  });

  clearInterval(beat);
  say('CONNECT: ok in ' + Math.round((Date.now() - started) / 1000) + 's');
  say('  address=' + r.address);
  say('  balance=' + r.balance + ' tNight');
  say('  dust=' + r.dust);
  say('  restored=' + r.restored + '/3');
  say('RESULT: PASS');
} catch (e) {
  say('RESULT: FAIL — ' + (e?.stack ?? e));
}
done();
`;


// Exercises the path that fails on the device: connect to the deployed contract
// and store a message. Uses whatever the app is configured with, and the proof
// server on 6300 — Docker here, ZkirIOS on the phone. If this reproduces, the
// fault is in the shared JavaScript and not in anything device-specific.
const WRITE_PROBE = (config) => `
try {
  await import('./index.js');
  say('IMPORT: ok');

  const started = Date.now();
  const beat = setInterval(() => tick('  ... ' + Math.round((Date.now() - started) / 1000) + 's'), 10000);

  const r = await window.Midnight.connect({
    network: ${JSON.stringify(config.network)},
    seed: ${JSON.stringify(config.seed)},
    contractAddress: ${JSON.stringify(config.contractAddress)},
    artifactsBaseUrl: location.origin + '/artifacts',
  });
  clearInterval(beat);
  say('CONNECT: ok in ' + Math.round((Date.now() - started) / 1000) + 's, balance=' + r.balance);

  const before = await window.Midnight.read();
  say('READ: ' + JSON.stringify(before));

  const text = 'probe ' + ${JSON.stringify(String(Math.floor(1)))};
  say('WRITE: proving...');
  const w = await window.Midnight.write(text);
  say('WRITE: ok, tx=' + w.txId + ' block=' + w.blockHeight);

  const after = await window.Midnight.read();
  say('READ AFTER: ' + JSON.stringify(after));
  say('RESULT: PASS');
} catch (e) {
  say('RESULT: FAIL');
  say(String(e?.message ?? e));
  if (e?.stack) say(e.stack.split('\\n').slice(0, 8).join('\\n'));
}
done();
`;

let writeConfig = null;
if (WRITE) {
  const configPath = path.join(root, 'ios', 'Resources', 'demo-config.json');
  if (!fs.existsSync(configPath)) {
    console.error('No ios/Resources/demo-config.json. Run scripts/stage-ios.sh first.');
    process.exit(1);
  }
  writeConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!writeConfig.contractAddress) {
    console.error('demo-config.json has no contractAddress. Run npm run deploy first.');
    process.exit(1);
  }
}

const PROBE = `<!doctype html>
<meta charset="utf-8">
<body><pre id="out">running</pre></body>
<script type="module">
${PRELUDE}
${WRITE ? WRITE_PROBE(writeConfig) : SYNC ? SYNC_PROBE : OFFLINE}
</script>`;

let resolveResult;
const result = new Promise((r) => (resolveResult = r));

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');

  if (req.method === 'POST' && url.pathname === '/result') {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      res.writeHead(204).end();
      const [kind, ...rest] = body.split('\n');
      const text = rest.join('\n');
      if (kind === 'DONE') resolveResult(text);
      else process.stdout.write(`\r  ${text.split('\n').pop()?.slice(0, 100).padEnd(100)}`);
    });
    return;
  }

  if (url.pathname === '/probe.html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PROBE);
    return;
  }

  // Compiled contract artifacts, laid out as FetchZkConfigProvider expects
  // (keys/<id>.prover, zkir/<id>.bzkir) — the same routes the iOS app serves.
  // Wallet state too, so a probe resumes instead of re-walking 437,000 blocks.
  let base = dist;
  let rel = url.pathname;
  if (url.pathname.startsWith('/artifacts/')) {
    base = path.join(root, 'contracts', 'managed', 'hello-world');
    rel = url.pathname.replace(/^\/artifacts\//, '/');
  } else if (url.pathname.startsWith('/wallet-state/')) {
    base = path.join(root, '.midnight-wallet-state');
    rel = url.pathname.replace(/^\/wallet-state\//, '/');
  }
  const file = path.join(base, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));

  if (!file.startsWith(base) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!fs.existsSync(CHROME)) {
  console.error(`No Chrome at ${CHROME}. Open http://127.0.0.1:${port}/probe.html by hand instead.`);
  process.exit(1);
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'midnight-smoke-'));
const chrome = spawn(CHROME, [
  '--headless',
  '--disable-gpu',
  '--no-sandbox',
  `--user-data-dir=${profile}`,
  `http://127.0.0.1:${port}/probe.html`,
]);
chrome.stderr.on('data', () => {}); // noisy even when healthy

const timeoutMs = SYNC || WRITE ? 20 * 60_000 : 60_000;
const timer = setTimeout(() => resolveResult(`RESULT: FAIL — timed out after ${timeoutMs / 1000}s`), timeoutMs);

const text = await result;
clearTimeout(timer);
chrome.kill();
server.close();
fs.rmSync(profile, { recursive: true, force: true });

process.stdout.write('\r'.padEnd(102) + '\r');
console.log(text);
process.exit(text.includes('RESULT: PASS') ? 0 : 1);
