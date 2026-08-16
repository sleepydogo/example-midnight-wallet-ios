# Midnight on device

A Midnight dApp for iOS that generates its zero-knowledge proofs **on the phone**.

Midnight's stack normally sends proof requests to a proof server running in Docker. This app runs
that proof server inside itself, backed by [ZkirIOS](https://github.com/sleepydogo/midnight-prover-ios).
Midnight's wallet SDK is neither forked nor patched — it is pointed at `127.0.0.1` and cannot tell
the difference.

Three buttons: connect a wallet, read a message from chain, store one. The third is the point — it
is the one that proves.

## Measured

On an iPhone 11 Pro (A13, 2019), against Midnight's `preview` network:

| | |
|---|---|
| Proof for the contract circuit | 0.84 s |
| Proof for the wallet's DUST circuit | 3.5 s warm, 9.4 s cold |
| Whole transaction, built and accepted | 27.9 s |
| Wallet sync, resuming from bundled state | ~30 s |
| Wallet sync, from genesis | 951 s — see [Sync](#sync) |

## How it works

```
 SwiftUI  ──▶  WKWebView  ──▶  Midnight wallet SDK (JavaScript + WebAssembly)
                                        │
                                        │  HTTP to 127.0.0.1:6300
                                        ▼
                                 LocalProofServer  ──▶  ZkirIOS  (native, Rust)
```

**Why a WebView.** Midnight's wallet stack is JavaScript over WebAssembly, and neither
JavaScriptCore nor Hermes supports WebAssembly on iOS. A `WKWebView` is the only JavaScript engine
on the platform that does — which is also why moving to React Native would not remove it: the
constraint is the engine, not the UI framework. The WebView draws nothing. SwiftUI owns every pixel.

**Why an HTTP server.** Midnight's wallet SDK does not accept an injected prover; it takes a URL and
speaks HTTP to it. That is the seam. `LocalProofServer` answers the two routes the real proof server
does — `POST /prove` and `POST /check` — by calling ZkirIOS in-process, and serves the web bundle and
the contract's artifacts from the same origin.

**Where key material comes from.** The two clients split the work, and the split decides what the
phone downloads:

- `midnight-js` fetches the contract's proving key and sends it **inside** the request.
- The wallet SDK sends none. Proofs for Zswap and DUST — the ones that pay for the transaction —
  are resolved on the device by ZkirIOS, which downloads and digest-verifies them. ~33 MB, once.

## Requirements

| | |
|---|---|
| iOS | 16.0+, on a real device |
| Xcode | 15+ |
| Node | 20+ |
| Docker | for deployment only, on your machine — never on the phone |
| [Compact](https://docs.midnight.network) | `compact` 0.5+ on `PATH` |
| [XcodeGen](https://github.com/yonaskolb/XcodeGen) | `brew install xcodegen` |

You also need a funded `preview` wallet. If you have none, `npm run check-balance` prints an address
to fund from [the faucet](https://midnight-tmnight-preview.nethermind.dev).

## Setup

```bash
npm install
npm run compile

# Use a wallet you already funded, and keep this exported for every command
# below: stage-ios.sh resolves the wallet exactly as `deploy` does, and a
# mismatch ships an app that syncs fine and then cannot pay for a transaction.
read -s MIDNIGHT_WALLET_MNEMONIC && export MIDNIGHT_WALLET_MNEMONIC

npm run check-balance -- --network preview   # confirm tNIGHT and DUST
npm run proof-server:start                   # Docker, to deploy from this machine
npm run deploy -- --network preview
npm run proof-server:stop

./scripts/stage-ios.sh                       # bundle, artifacts, seed, digests
cd ios && xcodegen generate && open MidnightOnDevice.xcodeproj
```

Then run on a device from Xcode: **Connect and sync**, **Read stored message**, **Prove and submit**.

Docker appears once, to deploy. Deployment is a developer step run from a machine; the phone neither
needs it nor uses it.

**On the simulator**, stop the Docker proof server first — the simulator shares your Mac's network
and both want port 6300. On a device there is no conflict.

## Verifying without a phone

The web layer runs in any browser, and the harness drives a headless Chrome:

```bash
node web/smoke.mjs           # bundle loads, WebAssembly instantiates, storage works
node web/smoke.mjs --sync    # reaches the indexer and syncs a wallet
node web/smoke.mjs --write   # connects, proves, submits — spends testnet funds
```

The offline check takes about a second and catches most breakage. It exists because a bundle that
*links* is a much weaker claim than it looks: wasm-bindgen initialises lazily, so a build can import
cleanly and still fail the moment anything touches WebAssembly.

## Notes

<a name="sync"></a>**Sync.** A wallet with no saved state walks the chain from genesis: ~437,000
blocks on preview, 951 seconds on an iPhone with the device at full tilt. The wallet SDK offers no
way to start from a height — only genesis, or `restore()` of a serialized state. So `stage-ios.sh`
copies the state your machine already built into the bundle and the phone resumes from there. That
state carries no secrets, only sync progress, but it ages: re-running the script is what keeps a
first launch fast.

**Local state.** The app has a **Clear local state** button. State written by an older build can
outlive a code fix and keep reproducing a bug that is already repaired — private state is serialized
by whichever version saved it, and a dependency change can leave it unreadable by the next. Clearing
is the recovery path, and the first thing to try when something fails identically across rebuilds.

**The seed is in the app bundle.** This is a demo against a test network. A real wallet would derive
its seed from a passphrase held in the Secure Enclave and never let it reach a bundle.
`stage-ios.sh` writes `ios/Resources/demo-config.json`, which is gitignored for that reason; see
`demo-config.example.json` for the shape.

**Duplicate runtimes.** `web/build.mjs` fails the build if more than one copy of a Midnight runtime
package reaches the bundle. Each copy defines its own classes, so a value from one fails the other's
`instanceof` — surfacing as `expected instance of _StateValue` during a contract call, nowhere near
the cause. It happened here once, and diagnosing it took long enough to be worth a guard.

## The Node side

This project began as a `create-mn-app` scaffold, and its command-line dApp still works — deploy,
CLI, balance checks, and a local devnet. `web/` reuses `src/wallet.ts` unchanged rather than
reimplementing it. The scaffold's own documentation, including the network model and environment
overrides, is in [docs/scaffold.md](docs/scaffold.md).

## License

Apache-2.0. Built on [ZkirIOS](https://github.com/sleepydogo/midnight-prover-ios) and on Midnight's
SDK and scaffold, both Apache-2.0.
