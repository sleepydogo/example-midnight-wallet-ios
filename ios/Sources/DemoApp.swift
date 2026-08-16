import SwiftUI

/// A Midnight dApp that generates its zero-knowledge proofs on the phone.
///
/// The proof server that Midnight normally runs in Docker runs inside this
/// process instead, backed by ZkirIOS. Nothing about the wallet SDK above it
/// was forked or patched — it is pointed at 127.0.0.1 and cannot tell.
@main
struct DemoApp: App {
    var body: some Scene {
        WindowGroup { ContentView() }
    }
}
