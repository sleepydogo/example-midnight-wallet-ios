// Browser entry point: the wallet flow, driven from Swift.
//
// This is the Node CLI (src/cli.ts) with three things swapped and nothing else
// rewritten — src/wallet.ts is imported unchanged and does the real work:
//
//   NodeZkConfigProvider  -> FetchZkConfigProvider   (artifacts over HTTP)
//   level -> classic-level -> level -> browser-level (automatic; IndexedDB)
//   ws                    -> the browser's WebSocket (already global)
//
// The private-state store needed no swap at all: `level` declares a `browser`
// field and resolves to browser-level under esbuild's browser platform.
//
// There is no UI here. The WebView is headless — Swift owns the three buttons
// and calls these functions with callAsyncJavaScript. Everything user-facing is
// native.
//
// The one that matters is `write`. It builds a transaction, which makes the
// wallet SDK POST to its configured proof server — 127.0.0.1:6300, which is
// ZkirIOS running in-process. No Docker, no remote prover, no witness data
// leaving the phone.

import { findDeployedContract } from '@midnight-ntwrk/midnight-js-contracts';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { levelPrivateStateProvider } from '@midnight-ntwrk/midnight-js-level-private-state-provider';
import { FetchZkConfigProvider } from '@midnight-ntwrk/midnight-js-fetch-zk-config-provider';
import { CompiledContract } from '@midnight-ntwrk/midnight-js-protocol/compact-js';
import * as ledger from '@midnight-ntwrk/midnight-js-protocol/ledger';

import { createWallet, persistWalletState, unshieldedToken, type WalletContext } from '../src/wallet';
import { NETWORK_CONFIGS, type NetworkId } from './networks';
import { CHILD_KINDS, WALLET_STATE_DIR } from './wallet-state.browser';

// The compiled Compact contract. Produced by `npm run compile`; the build
// refuses to run without it (see build.mjs), because the failure is otherwise a
// module-resolution error thirty frames deep.
import * as HelloWorld from '../contracts/managed/hello-world/contract/index.js';

/** Must match the id used at deploy time, or the private state won't be found. */
const PRIVATE_STATE_ID = 'helloWorldPrivateState';

export interface Config {
  network: NetworkId;
  /** Hex seed. Same wallet that deployed the contract, or one with funds. */
  seed: string;
  /**
   * Address from `npm run deploy`. Optional: omit it to build and sync the
   * wallet without binding to a contract, which is all the first screen needs
   * and works before anything has been deployed.
   */
  contractAddress?: string;
  /**
   * Base URL serving the compiled contract's `keys/` and `zkir/` directories —
   * i.e. contracts/managed/hello-world, served by the app's local HTTP server.
   */
  artifactsBaseUrl: string;
  /** At least 16 characters; the SDK rejects anything shorter. */
  privateStatePassword?: string;
}

interface Session {
  config: Config;
  walletCtx: WalletContext;
  providers: any;
  deployed: any;
}

let session: Session | null = null;

/**
 * Flatten an error and everything it wraps into one readable string.
 *
 * midnight-js reports failures as `new Error(\`... ${String(err)}\`, { cause: err })`.
 * `String(err)` keeps only the innermost *message*, and the stack that would say
 * where it was thrown lives on `.cause` — which does not survive the trip across
 * the WebKit bridge. The result is a true but useless report:
 * "expected instance of _StateValue", with no indication of who expected it.
 */
function describeError(error: unknown): string {
  const parts: string[] = [];
  let current: any = error;
  let depth = 0;

  while (current && depth < 8) {
    const message = current instanceof Error ? current.message : String(current);
    const stack = current instanceof Error && current.stack ? current.stack : '';

    // The first stack line repeats the message; keep the frames only.
    const frames = stack.split('\n').slice(1, 6).join('\n');
    parts.push(depth === 0 ? message : `caused by: ${message}`);
    if (frames) parts.push(frames);

    current = current?.cause;
    depth++;
  }

  return parts.join('\n');
}

/** Wrap an entry point so failures arrive with their whole chain intact. */
async function reporting<T>(what: string, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    const detail = describeError(error);
    console.error(`[${what}] ${detail}`);
    throw new Error(`${what} failed: ${detail}`);
  }
}

/** Progress goes to Swift when the bridge is present, and to the console otherwise. */
function report(stage: string, detail?: string): void {
  const handler = (window as any).webkit?.messageHandlers?.progress;
  if (handler) handler.postMessage({ stage, detail: detail ?? null });
  else console.log(`[${stage}]`, detail ?? '');
}

/**
 * Prime the sync-state store from state shipped in the app, when empty.
 *
 * A wallet with no saved state walks the chain from genesis. On preview that is
 * ~437,000 blocks of trial decryption, measured at 951 seconds on an iPhone —
 * sixteen minutes of the device at full tilt before the first screen is usable,
 * and it grows with the chain.
 *
 * The wallet SDK offers no way to start from a height; the only alternatives
 * are genesis or `restore()` of a serialized state. So we restore: the machine
 * that deployed the contract has already done this work, and
 * `scripts/stage-ios.sh` copies its `.midnight-wallet-state` into the bundle.
 * The phone picks up from there and syncs only the remainder.
 *
 * Two things worth being clear about. This is *not* a security shortcut — the
 * state holds no secrets, only sync progress; the keys are still derived from
 * the seed on the device. And the bundled state ages: the further behind it is,
 * the longer the remaining sync, so re-running the staging script is what keeps
 * a first launch fast.
 *
 * Only ever fills in what is missing, so a phone that has synced once keeps its
 * own newer state.
 */
async function seedWalletStateIfEmpty(network: NetworkId): Promise<number> {
  let seeded = 0;

  for (const kind of CHILD_KINDS) {
    const key = `${WALLET_STATE_DIR}/${network}/${kind}`;
    if (localStorage.getItem(key) !== null) continue;

    try {
      const response = await fetch(`/wallet-state/${network}/${kind}.json`);
      if (!response.ok) continue;

      const text = await response.text();
      // Parsed before storing: a 404 page or a truncated copy written into the
      // store would be read back as corrupt on every launch, and the fallback
      // for corrupt state is the from-genesis sync this exists to avoid.
      JSON.parse(text);

      localStorage.setItem(key, text);
      seeded++;
    } catch (error) {
      // Nothing bundled, or it did not survive the trip. Syncing from genesis
      // is slow but correct, so this is a degradation and not a failure.
      console.warn(`[wallet-state] no bundled ${kind} state (${error})`);
    }
  }

  return seeded;
}

/**
 * Report progress while a long wallet operation runs.
 *
 * `waitForSyncedState()` is a single await that can take minutes with no
 * output, which on a phone is indistinguishable from a hang — the screen says
 * "Connecting…" and nothing else, forever. This subscribes to the wallet's
 * state stream and emits a heartbeat, so the log shows both that the process is
 * alive and which of the three child wallets is still behind.
 *
 * Everything here is defensive: the shape of the child states is not part of
 * the SDK's public contract, and instrumentation that throws would break the
 * very operation it is meant to observe.
 */
async function withSyncProgress<T>(walletCtx: WalletContext, body: () => Promise<T>): Promise<T> {
  const started = Date.now();
  let latest: any = null;
  let subscription: { unsubscribe(): void } | null = null;

  try {
    subscription = (walletCtx.wallet as any).state?.()?.subscribe?.((s: any) => (latest = s));
  } catch {
    // No stream available; the heartbeat alone still proves liveness.
  }

  const describe = (): string => {
    const seconds = Math.round((Date.now() - started) / 1000);
    if (!latest) return `${seconds}s — waiting for first state`;

    const flags = ['shielded', 'unshielded', 'dust']
      .map((kind) => {
        const child = latest[kind];
        if (!child) return null;
        // Different child wallets expose their progress differently; take
        // whichever of these exists rather than assuming one shape.
        const synced = child.isSynced ?? child.synced;
        return `${kind}=${synced === undefined ? '?' : synced ? 'ok' : 'syncing'}`;
      })
      .filter(Boolean)
      .join(' ');

    return `${seconds}s — ${flags || 'in progress'}${latest.isSynced ? ' — all synced' : ''}`;
  };

  const beat = setInterval(() => report('sync', describe()), 5000);

  try {
    return await body();
  } finally {
    clearInterval(beat);
    try {
      subscription?.unsubscribe();
    } catch {
      /* nothing to do */
    }
    report('sync', `finished after ${Math.round((Date.now() - started) / 1000)}s`);
  }
}

function requireSession(): Session {
  if (!session) throw new Error('not connected: call connect() first');
  return session;
}

/** For the calls that need a contract, not just a wallet. */
function requireContract(): Session & { config: Config & { contractAddress: string } } {
  const s = requireSession();
  if (!s.deployed || !s.config.contractAddress) {
    throw new Error('no contract bound: call connect() again with contractAddress set');
  }
  return s as any;
}

export interface ConnectResult {
  address: string;
  balance: string;
  dust: string;
  /** How many of the three child wallets resumed from saved state rather than re-syncing. */
  restored: number;
  /** Set when the wallet has no funds and the network has a faucet. */
  faucet: string | null;
}

/**
 * Build the wallet, sync it, and connect to the deployed contract.
 *
 * Slow on first run — the wallet syncs from genesis. Subsequent runs resume
 * from localStorage, which is what wallet-state.browser.ts exists for.
 */
export async function connect(config: Config): Promise<ConnectResult> {
  return reporting('connect', () => connectImpl(config));
}

async function connectImpl(config: Config): Promise<ConnectResult> {
  const networkConfig = NETWORK_CONFIGS[config.network];
  if (!networkConfig) throw new Error(`unknown network: ${config.network}`);

  const seeded = await seedWalletStateIfEmpty(config.network);
  if (seeded > 0) report('wallet', `restoring ${seeded}/3 wallets from bundled state`);

  report('wallet', 'deriving keys');
  const walletCtx = await createWallet({
    network: config.network,
    networkConfig: networkConfig as any,
    seed: config.seed,
  });

  const restored = Object.values(walletCtx.restored).filter(Boolean).length;
  report('sync', restored > 0 ? `resuming ${restored}/3 wallets` : 'syncing from genesis');

  const state = await withSyncProgress(walletCtx, () => walletCtx.wallet.waitForSyncedState());
  await persistWalletState(config.network, walletCtx);

  const balance = state.unshielded.balances[unshieldedToken().raw] ?? 0n;
  const dust = state.dust.balance(new Date());
  const address = walletCtx.unshieldedKeystore.getBech32Address().toString();

  const compiledContract = CompiledContract.make('hello-world', (HelloWorld as any).Contract).pipe(
    CompiledContract.withVacantWitnesses,
    // Stores a string in the contract's context and nothing in the dependency
    // tree reads it — the type system requires the call, the runtime ignores
    // it. Artifacts are actually fetched by zkConfigProvider below.
    (c: any) => CompiledContract.withCompiledFileAssets(c, config.artifactsBaseUrl),
  );

  const walletProvider = {
    getCoinPublicKey: () => walletCtx.shieldedSecretKeys.coinPublicKey,
    getEncryptionPublicKey: () => walletCtx.shieldedSecretKeys.encryptionPublicKey,
    async balanceTx(tx: any, ttl?: Date) {
      const recipe = await walletCtx.wallet.balanceUnboundTransaction(
        tx,
        { shieldedSecretKeys: walletCtx.shieldedSecretKeys, dustSecretKey: walletCtx.dustSecretKey },
        { ttl: ttl ?? new Date(Date.now() + 30 * 60 * 1000) },
      );
      return walletCtx.wallet.finalizeRecipe(recipe);
    },
    submitTx: (tx: any) => walletCtx.wallet.submitTransaction(tx) as any,
  };

  // The bound wrapper is required, not stylistic. FetchZkConfigProvider stores
  // this function and later calls it as `this.fetchFunc(...)`, which invokes
  // fetch with the provider as its receiver; WebKit rejects that outright with
  // "Can only call Window.fetch on instances of Window". Node and Chrome are
  // more forgiving, so this only ever fails on the device.
  const zkConfigProvider = new FetchZkConfigProvider(
    config.artifactsBaseUrl,
    (input: any, init: any) => fetch(input, init),
  );

  const providers = {
    privateStateProvider: levelPrivateStateProvider({
      privateStateStoreName: 'hello-world-state',
      accountId: address,
      privateStoragePasswordProvider: () =>
        config.privateStatePassword ?? 'Local-Devnet-Development-Placeholder-1',
    }),
    publicDataProvider: indexerPublicDataProvider(networkConfig.indexer, networkConfig.indexerWS),
    zkConfigProvider,
    // Points at ZkirIOS in this same process.
    proofProvider: httpClientProofProvider(networkConfig.proofServer, zkConfigProvider),
    walletProvider,
    midnightProvider: walletProvider,
  };

  let deployed: any = null;
  if (config.contractAddress) {
    report('contract', 'connecting');
    deployed = await findDeployedContract(providers, {
      compiledContract: compiledContract as any,
      contractAddress: config.contractAddress,
      privateStateId: PRIVATE_STATE_ID,
      initialPrivateState: {},
    });
  }

  session = { config, walletCtx, providers, deployed };
  report('ready');

  return {
    address,
    balance: balance.toString(),
    dust: dust.toString(),
    restored,
    faucet: balance === 0n ? networkConfig.faucet : null,
  };
}

/**
 * Read a Compact `Opaque<"string">` out of ledger state.
 *
 * It arrives as a JavaScript **string**, not bytes — `Ledger.message` is typed
 * `string` in the generated contract, and the runtime hands one back. The
 * obvious-looking `new TextDecoder().decode(new Uint8Array(value))` is wrong for
 * that: `new Uint8Array` on a string does not encode it, it yields a
 * zero-length array, so every read came back empty while the value sat on chain
 * perfectly intact. A bug that reports "nothing there" is a bad one — it reads
 * as a failed write.
 *
 * The byte branches are kept because Compact's opaque types are a family, and a
 * contract holding `Opaque<"bytes">` would land here as a Uint8Array.
 */
function decodeOpaqueString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  if (Array.isArray(value)) return new TextDecoder().decode(new Uint8Array(value));
  if (value == null) return '';
  return String(value);
}

/** Read the current message straight from the indexer. No proving involved. */
export async function read(): Promise<{ message: string | null }> {
  return reporting('read', readImpl);
}

async function readImpl(): Promise<{ message: string | null }> {
  const s = requireContract();
  report('read', 'querying contract state');

  const contractState = await s.providers.publicDataProvider.queryContractState(
    s.config.contractAddress,
  );
  if (!contractState) return { message: null };

  const ledgerState = (HelloWorld as any).ledger(contractState.data);
  return { message: decodeOpaqueString(ledgerState.message) };
}

/**
 * Store a message on chain.
 *
 * This is the path the demo exists to show: building this transaction requires
 * a ZK proof, and the proof is generated on this device.
 */
export async function write(message: string): Promise<{ txId: string; blockHeight: string }> {
  return reporting('write', () => writeImpl(message));
}

async function writeImpl(message: string): Promise<{ txId: string; blockHeight: string }> {
  const s = requireContract();
  report('prove', 'generating proof on device');

  const tx = await s.deployed.callTx.storeMessage(message);

  report('submitted', String(tx.public.txId));
  await persistWalletState(s.config.network, s.walletCtx);

  return { txId: String(tx.public.txId), blockHeight: String(tx.public.blockHeight) };
}

/**
 * Delete everything this page has stored on the device.
 *
 * Both stores go: localStorage, which holds wallet sync progress, and IndexedDB,
 * which is where the private-state provider keeps contract state.
 *
 * This exists because stale state survives a code fix and keeps reproducing a
 * bug that is already repaired. Private state is written by whichever build was
 * running at the time; read back by a different one — after a dependency change
 * that alters which runtime constructs those values — it fails as "expected
 * instance of _StateValue", far from anything the user did. Reinstalling the app
 * clears it too; this is the version that does not lose the app.
 *
 * The cost is a full re-sync on the next connect, and for a wallet with real
 * value it would also destroy private state that cannot be recovered from the
 * seed. Safe here because the demo's contract has no witnesses and therefore no
 * private state worth keeping.
 */
export async function reset(): Promise<{ cleared: string[] }> {
  const cleared: string[] = [];

  try {
    const count = localStorage.length;
    localStorage.clear();
    cleared.push(`localStorage (${count} entries)`);
  } catch (error) {
    console.warn(`[reset] localStorage: ${error}`);
  }

  try {
    // databases() is not in older WebKit; without it we cannot enumerate, and
    // guessing names would silently leave the real store in place.
    const databases = (await (indexedDB as any).databases?.()) ?? null;
    if (databases === null) {
      cleared.push('indexedDB: cannot enumerate on this engine — delete the app to be sure');
    } else {
      for (const { name } of databases) {
        if (!name) continue;
        await new Promise<void>((resolve) => {
          const request = indexedDB.deleteDatabase(name);
          // Resolve on blocked as well: another tab or a live connection can
          // hold the delete open indefinitely, and hanging here would be worse
          // than reporting an incomplete wipe.
          request.onsuccess = request.onerror = request.onblocked = () => resolve();
        });
        cleared.push(`indexedDB: ${name}`);
      }
    }
  } catch (error) {
    console.warn(`[reset] indexedDB: ${error}`);
  }

  session = null;
  report('reset', cleared.join(', '));
  return { cleared };
}

/** Current balances, without rebuilding anything. */
export async function balance(): Promise<{ balance: string; dust: string }> {
  const s = requireSession();
  const state = await s.walletCtx.wallet.waitForSyncedState();
  return {
    balance: (state.unshielded.balances[unshieldedToken().raw] ?? 0n).toString(),
    dust: state.dust.balance(new Date()).toString(),
  };
}

/**
 * Prove the WASM actually instantiated, without touching the network.
 *
 * Worth having as a separate entry point: the bundle importing cleanly says
 * nothing about whether WebAssembly ran, because wasm-bindgen initialises
 * lazily. This forces both modules — the ledger (token type) and the HD wallet
 * (key derivation) — so a failure shows up here, offline and in one second,
 * instead of thirty seconds into a sync.
 *
 * The seed is Midnight's published genesis test seed. It is not a secret and
 * holds nothing.
 */
export async function selftest(): Promise<{ token: string; coinPublicKey: string }> {
  const seed = '0000000000000000000000000000000000000000000000000000000000000001';
  const keys = ledgerSecretKeysFromSeed(seed);
  return { token: String(unshieldedToken().raw), coinPublicKey: String(keys) };
}

function ledgerSecretKeysFromSeed(seedHex: string): unknown {
  const bytes = new Uint8Array(
    (seedHex.match(/.{2}/g) ?? []).map((b) => parseInt(b, 16)),
  );
  return (ledger as any).ZswapSecretKeys.fromSeed(bytes).coinPublicKey;
}

// Swift reaches these through callAsyncJavaScript, which evaluates in a scope
// where module exports are not visible — hence the explicit global.
(window as any).Midnight = { connect, read, write, balance, selftest, reset };

report('loaded');
