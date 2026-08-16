#!/usr/bin/env bash
# Prepares everything the iOS app needs that is produced elsewhere.
#
#   ./scripts/stage-ios.sh
#
# Four things, none of which the Xcode build can do for itself:
#
#   1. the browser bundle          (web/dist, built by esbuild)
#   2. the compiled contract       (contracts/managed/hello-world → keys/ + zkir/)
#   3. the wallet seed and         (.midnight-state.json → demo-config.json)
#      contract address
#   4. the key-material digests    (from the SDK, so downloads can be verified)
#
# Copying rather than symlinking is deliberate: Xcode follows a symlinked folder
# reference at build time but not at incremental-build time, so a stale bundle
# survives edits and produces failures that look like caching bugs.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SDK="${ZKIR_SDK_PATH:-$(cd "$ROOT/../proof-server-sdk" 2>/dev/null && pwd || true)}"
RES="$ROOT/ios/Resources"

fail() { echo "ERROR: $*" >&2; exit 1; }

# ─── 1 · Web bundle ──────────────────────────────────────────────────────────

echo "==> Building the web bundle"
node "$ROOT/web/build.mjs"

rm -rf "$RES/web"
mkdir -p "$RES/web"
# The source map is 16 MB and only useful with a desktop debugger attached.
# Shipping it would nearly double the bundle for nothing.
find "$ROOT/web/dist" -maxdepth 1 -type f ! -name '*.map' -exec cp {} "$RES/web/" \;

# ─── 1b · Pre-synced wallet state ────────────────────────────────────────────

# Without this the phone syncs from genesis: ~437,000 blocks on preview,
# measured at 951 seconds on an iPhone. This machine already did that work when
# it deployed, and the wallet SDK can restore from it — see
# seedWalletStateIfEmpty in web/index.ts.
#
# The state carries no secrets, only sync progress. It does go stale, though:
# the older it is, the more the phone has to catch up, so re-run this script to
# refresh it.
STATE_DIR="$ROOT/.midnight-wallet-state/${MIDNIGHT_NETWORK:-preview}"
rm -rf "$RES/web/wallet-state"
if [ -d "$STATE_DIR" ]; then
  echo "==> Copying pre-synced wallet state"
  mkdir -p "$RES/web/wallet-state/${MIDNIGHT_NETWORK:-preview}"
  cp "$STATE_DIR"/*.json "$RES/web/wallet-state/${MIDNIGHT_NETWORK:-preview}/" 2>/dev/null || true
else
  echo "==> No pre-synced wallet state on this machine — the phone will sync from genesis (slow)."
  echo "    Run any of npm run check-balance / deploy / cli first to produce it."
fi

# ─── 2 · Contract artifacts ──────────────────────────────────────────────────

MANAGED="$ROOT/contracts/managed/hello-world"
[ -d "$MANAGED/keys" ] || fail "contract not compiled. Run: npm run compile"

echo "==> Copying contract artifacts"
rm -rf "$RES/artifacts"
mkdir -p "$RES/artifacts"
# FetchZkConfigProvider asks for keys/<id>.prover and zkir/<id>.bzkir, so the
# two directories must keep their names.
cp -R "$MANAGED/keys" "$RES/artifacts/keys"
cp -R "$MANAGED/zkir" "$RES/artifacts/zkir"

# ─── 3 · Wallet seed and contract address ────────────────────────────────────

NETWORK="${MIDNIGHT_NETWORK:-preview}"

echo "==> Writing demo-config.json for network '$NETWORK'"
mkdir -p "$RES"

# Resolved through the project's own getOrCreateWallet rather than by reading
# .midnight-state.json, so that MIDNIGHT_WALLET_MNEMONIC and
# MIDNIGHT_WALLET_SEED take precedence here exactly as they do for `npm run
# deploy`. Reading the file directly would quietly ship a *different* wallet
# than the one that deployed the contract — the app would sync fine and then
# fail to pay for a transaction.
MIDNIGHT_NETWORK="$NETWORK" npx tsx -e '
import { getOrCreateWallet, getDeployment, isNetworkId } from "./src/network";
import * as fs from "node:fs";

const network = process.env.MIDNIGHT_NETWORK!;
if (!isNetworkId(network)) throw new Error(`unknown network: ${network}`);

const wallet = getOrCreateWallet(network);
if (wallet.created) {
  console.error(
    "  NOTE: no wallet was configured, so a new empty one was generated.\n" +
    "  To use a funded wallet instead, set MIDNIGHT_WALLET_MNEMONIC and re-run.");
}

const deployment = getDeployment(network);
if (!deployment?.address) {
  console.error(
    `  WARNING: no deployment for ${network}. The app will connect and show a ` +
    `balance, but cannot read or write the contract. Run: npm run deploy`);
}

fs.writeFileSync(process.argv[1], JSON.stringify({
  network,
  seed: wallet.seed,
  contractAddress: deployment?.address ?? null,
}, null, 2) + "\n");
' "$RES/demo-config.json"

# ─── 4 · Key-material digests ────────────────────────────────────────────────

# Without these the SDK refuses to cache anything it downloads, which is the
# behaviour we want: an unverifiable proving key is worse than a missing one.
if [ -f "$RES/material-digests.json" ]; then
  echo "==> Key-material digests already staged"
elif [ -n "$SDK" ] && [ -x "$SDK/scripts/export-digests.sh" ]; then
  echo "==> Exporting key-material digests from the SDK"
  "$SDK/scripts/export-digests.sh" > "$RES/material-digests.json"
else
  fail "cannot find the SDK to export digests from.
Set ZKIR_SDK_PATH to a checkout of midnight-prover-ios, or place a
material-digests.json in $RES by hand."
fi

# ─── Done ────────────────────────────────────────────────────────────────────

cat <<EOF

Staged into ios/Resources:
  web/         $(du -sh "$RES/web" | cut -f1)
  artifacts/   $(du -sh "$RES/artifacts" | cut -f1)
  demo-config.json
  material-digests.json

Next:
  cd ios && xcodegen generate && open MidnightOnDevice.xcodeproj
EOF
