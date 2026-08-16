// Bundles web/index.ts for the WebView.
//
// Run: node web/build.mjs   (output in web/dist)
//
// Two things here are load-bearing:
//
//   platform: 'browser'  makes esbuild honour the `browser` field in
//                        package.json, which is how `level` resolves to
//                        browser-level (IndexedDB) instead of classic-level
//                        (native LevelDB). Without it the private-state
//                        provider tries to open a .so and the bundle dies.
//
//   the resolve plugin swaps the filesystem-backed sync-state store for the
//                        localStorage one, so src/wallet.ts compiles unchanged.
//                        It has to be a plugin rather than esbuild's `alias`,
//                        which only rewrites bare package specifiers — the
//                        import we need to intercept is relative.
//
// The banner exists because src/wallet.ts writes restore warnings to
// process.stderr. Rather than fork the file over two lines, we give the bundle
// a `process` shim. It has to be a banner and not an import: ESM imports are
// hoisted above the module body, so anything defined in index.ts would land too
// late.

import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Makes wasm-bindgen's `bundler` target work under esbuild.
 *
 * @midnight-ntwrk/ledger-v8 and onchain-runtime-v3 are built with
 * `wasm-bindgen --target bundler`, whose browser entry point is:
 *
 *     import * as wasm from "./midnight_ledger_wasm_bg.wasm";
 *     wasm.__wbindgen_start();
 *
 * That is a *module* import of a .wasm file. Webpack and Vite implement it
 * natively; esbuild does not, and its `file` loader silently hands back a URL
 * string instead. Every wasm export then reads as undefined, and the first
 * symptom is `(void 0) is not a function` five thousand lines into the bundle,
 * with nothing pointing at WebAssembly.
 *
 * So we synthesise the module esbuild won't: read the binary at build time, ask
 * it which modules it imports (149 functions from the main glue file, plus one
 * per inline snippet for the ledger), and emit a shim that imports exactly
 * those, instantiates, and re-exports each wasm export by name.
 *
 * The circular import this creates is the one wasm-bindgen already relies on:
 * the glue module's `__wbg_*` bindings are hoisted function declarations, so
 * they exist while the wasm is still instantiating. Nothing calls into JS until
 * `__wbindgen_start()` runs, which the entry point does afterwards.
 */
function wasmBindgenPlugin() {
  return {
    name: 'wasm-bindgen',
    setup(build) {
      // The shim asks for the raw binary through this suffix; strip it and let
      // the normal `file` loader emit it as an asset and return its URL.
      build.onResolve({ filter: /\?asset$/ }, (args) => ({
        path: args.path.replace(/\?asset$/, ''),
        namespace: 'file',
      }));

      build.onResolve({ filter: /\.wasm$/ }, (args) => {
        if (args.namespace === 'wasm-bindgen') return null;
        return {
          path: path.isAbsolute(args.path) ? args.path : path.resolve(args.resolveDir, args.path),
          namespace: 'wasm-bindgen',
        };
      });

      build.onLoad({ filter: /.*/, namespace: 'wasm-bindgen' }, async (args) => {
        const bytes = await fs.promises.readFile(args.path);
        const module = new WebAssembly.Module(bytes);

        const modules = [...new Set(WebAssembly.Module.imports(module).map((i) => i.module))];
        const exports = WebAssembly.Module.exports(module).map((e) => e.name);

        const bad = exports.filter((n) => !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(n));
        if (bad.length) {
          throw new Error(`wasm export names are not valid identifiers: ${bad.join(', ')}`);
        }

        const imports = modules
          .map((m, i) => `import * as __m${i} from ${JSON.stringify(m)};`)
          .join('\n');
        const table = modules.map((m, i) => `  ${JSON.stringify(m)}: __m${i},`).join('\n');
        const reexports = exports.map((n) => `export const ${n} = __e.${n};`).join('\n');

        return {
          contents: `
${imports}
import __url from ${JSON.stringify(`${args.path}?asset`)};

const __imports = {
${table}
};

// instantiateStreaming needs the response served as application/wasm and
// rejects anything else with a compile error that names neither. The fallback
// keeps a mis-configured server from looking like a corrupt binary.
let __instance;
try {
  __instance = (await WebAssembly.instantiateStreaming(fetch(__url), __imports)).instance;
} catch (e) {
  const bytes = await (await fetch(__url)).arrayBuffer();
  __instance = (await WebAssembly.instantiate(bytes, __imports)).instance;
}
const __e = __instance.exports;

${reexports}
`,
          // Snippet imports are relative to the .wasm file, not to whoever
          // imported it.
          resolveDir: path.dirname(args.path),
          loader: 'js',
        };
      });
    },
  };
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const contract = path.join(root, 'contracts', 'managed', 'hello-world', 'contract', 'index.js');

if (!fs.existsSync(contract)) {
  console.error(`
The contract is not compiled — expected:
  ${path.relative(root, contract)}

Run:
  npm run compile

Bundling without it fails as a module-resolution error deep inside esbuild,
which is a much worse way to learn this.
`);
  process.exit(1);
}

const outdir = path.join(root, 'web', 'dist');

const result = await esbuild.build({
  entryPoints: [path.join(root, 'web', 'index.ts')],
  outdir,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['safari15'],
  sourcemap: true,
  // Not minified on purpose: when something fails on the phone, the only
  // debugger available is a stack trace relayed through Swift.
  minify: false,
  metafile: true,
  loader: { '.wasm': 'file' },
  assetNames: '[name]',
  inject: [path.join(root, 'web', 'node-globals.ts')],
  define: {
    // Some transitive dependencies reference Node's `global` rather than
    // globalThis. Cheaper to map it than to find out which, one crash at a time.
    global: 'globalThis',
  },
  plugins: [
    wasmBindgenPlugin(),
    {
      name: 'browser-wallet-state',
      setup(build) {
        const replacement = path.join(root, 'web', 'wallet-state.browser.ts');
        // Anchored so it matches ./wallet-state and ./wallet-state.js but not,
        // say, a future ./wallet-state-migration.
        build.onResolve({ filter: /(^|\/)wallet-state(\.js|\.ts)?$/ }, (args) => {
          if (args.importer.startsWith(path.join(root, 'src'))) {
            return { path: replacement };
          }
          return null;
        });
      },
    },
  ],
  banner: {
    js: `globalThis.process = globalThis.process || { env: {}, stderr: { write: (s) => console.warn(String(s).trim()) }, cwd: () => '/' };`,
  },
  logLevel: 'info',
});

// Two copies of a WASM runtime in one bundle is a silent, brutal failure mode.
// Each copy defines its own classes, so a value produced by one fails the
// other's `instanceof` — and the error surfaces far from the cause, as
// "expected instance of _StateValue" thrown from inside a contract call, with
// nothing pointing at duplicate packages.
//
// It happened here: compact-runtime asks for onchain-runtime-v3 `^3.0.0` and
// npm gave it 3.1.0, while midnight-js-protocol pins 3.0.0 exactly. Reads
// worked, writes failed. The fix was an `overrides` entry plus `npm dedupe`;
// this check is what makes the next occurrence obvious in one line.
const DEDUPE = ['onchain-runtime-v3', 'ledger-v8', 'compact-runtime'];

// esbuild keys metafile inputs by namespace, and the wasm-bindgen plugin above
// introduces one — so the same directory appears both as a bare relative path
// and as `wasm-bindgen:/absolute/path`. Strip the namespace and resolve to a
// single form, or every wasm package looks duplicated.
const normalise = (file) => {
  const withoutNamespace = file.replace(/^[a-z0-9-]+:(?=[/.])/i, '');
  return path.relative(root, path.resolve(root, withoutNamespace));
};

const duplicates = DEDUPE.map((pkg) => {
  const copies = new Set();
  for (const file of Object.keys(result.metafile.inputs)) {
    const match = normalise(file).match(new RegExp(`^(.*node_modules/@midnight-ntwrk/${pkg})/`));
    if (match) copies.add(match[1]);
  }
  return { pkg, copies: [...copies] };
}).filter(({ copies }) => copies.length > 1);

if (duplicates.length > 0) {
  console.error('\nMore than one copy of a runtime package is in this bundle:\n');
  for (const { pkg, copies } of duplicates) {
    console.error(`  ${pkg}`);
    for (const copy of copies) console.error(`    ${copy}`);
  }
  console.error(`
Each copy defines its own classes, so values from one will fail the other's
instanceof checks — typically as "expected instance of _StateValue" during a
contract call, long after the real mistake.

Fix it in package.json with an "overrides" entry pinning the package to a single
version, then run: npm dedupe
`);
  process.exit(1);
}

// The WebView is headless — Swift owns the UI. This page exists only to pull in
// the bundle and to give a browser somewhere to load it from when debugging on
// a desktop.
fs.writeFileSync(
  path.join(outdir, 'index.html'),
  `<!doctype html>
<meta charset="utf-8">
<title>Midnight bridge</title>
<script type="module" src="./index.js"></script>
<body>Headless bridge. Drive it through <code>window.Midnight</code>.</body>
`,
);

const out = Object.entries(result.metafile.outputs)
  .map(([f, m]) => `  ${path.relative(root, f).padEnd(40)} ${(m.bytes / 1_048_576).toFixed(1)} MB`)
  .sort()
  .join('\n');

console.log(`\nBundled:\n${out}\n`);
