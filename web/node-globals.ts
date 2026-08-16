// Node globals the wallet SDK expects to find in scope.
//
// esbuild's `inject` rewrites free references to the names exported here, which
// is how `Buffer` inside @midnight-ntwrk/wallet-sdk resolves without patching
// the package. Browsers have no Buffer; the `buffer` package is a dependency of
// the scaffold already, so nothing new is being pulled in.
//
// The global assignment covers the other half: `inject` only rewrites
// identifiers esbuild can see at build time, and code that reaches for
// globalThis.Buffer at runtime — or that was already bundled as CommonJS —
// would still come up empty.

import { Buffer } from 'buffer';

(globalThis as any).Buffer = (globalThis as any).Buffer ?? Buffer;

export { Buffer };
