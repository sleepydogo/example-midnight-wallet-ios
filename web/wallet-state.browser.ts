// Browser replacement for src/wallet-state.ts.
//
// Same export surface, backed by localStorage instead of the filesystem. The
// bundler swaps this in for './wallet-state' (see build.mjs), so src/wallet.ts
// compiles unchanged and keeps its restore-from-saved-state path — which is the
// difference between a demo that syncs once and one that re-syncs from genesis
// on every launch.
//
// Why localStorage and not IndexedDB: the interface upstream is *synchronous*
// (loadWalletState returns a value, not a promise) and IndexedDB is not. Using
// it would mean changing wallet.ts, which is the one thing this layer exists to
// avoid. The cost is the ~5 MB per-origin quota — see saveWalletState.

import type { NetworkId } from '../src/network';

export const WALLET_STATE_DIR = 'midnight-wallet-state';
export const WALLET_STATE_VERSION = 1 as const;

export type ChildKind = 'shielded' | 'unshielded' | 'dust';
export const CHILD_KINDS: readonly ChildKind[] = ['shielded', 'unshielded', 'dust'] as const;

export interface PersistedWalletState {
  shielded?: unknown;
  unshielded?: unknown;
  dust?: string;
}

/** Kept for signature compatibility with the Node version; `cwd` is meaningless here. */
export interface FsOptions {
  cwd?: string;
}

function key(network: NetworkId, kind: ChildKind): string {
  return `${WALLET_STATE_DIR}/${network}/${kind}`;
}

interface VersionedState<T> {
  version: typeof WALLET_STATE_VERSION;
  state: T;
}

function readVersionedState<T>(k: string): T | undefined {
  const raw = localStorage.getItem(k);
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw) as VersionedState<T>;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== WALLET_STATE_VERSION) {
      return undefined;
    }
    return parsed.state;
  } catch {
    // Corrupt entry — caller falls back to from-seed sync; we overwrite on save.
    return undefined;
  }
}

function writeVersionedState<T>(k: string, state: T): void {
  const payload: VersionedState<T> = { version: WALLET_STATE_VERSION, state };
  try {
    localStorage.setItem(k, JSON.stringify(payload));
  } catch (err) {
    // Almost certainly QuotaExceededError: serialized wallet state outgrew the
    // ~5 MB origin quota. Dropping it is safe — the next launch re-syncs that
    // child from seed, which is slow but correct. Throwing here would instead
    // fail a transaction that had already succeeded on chain.
    console.warn(`[wallet-state] could not persist ${k} (${err}); next launch will re-sync.`);
  }
}

export function loadWalletState(network: NetworkId, _opts: FsOptions = {}): PersistedWalletState {
  return {
    shielded: readVersionedState(key(network, 'shielded')),
    unshielded: readVersionedState(key(network, 'unshielded')),
    dust: readVersionedState<string>(key(network, 'dust')),
  };
}

export function saveWalletState(
  network: NetworkId,
  state: PersistedWalletState,
  _opts: FsOptions = {},
): void {
  if (state.shielded !== undefined) writeVersionedState(key(network, 'shielded'), state.shielded);
  if (state.unshielded !== undefined) writeVersionedState(key(network, 'unshielded'), state.unshielded);
  if (state.dust !== undefined) writeVersionedState(key(network, 'dust'), state.dust);
}

export function clearWalletState(network: NetworkId, _opts: FsOptions = {}): void {
  for (const kind of CHILD_KINDS) localStorage.removeItem(key(network, kind));
}
