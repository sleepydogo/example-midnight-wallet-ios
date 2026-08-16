import Combine
import Foundation
import OSLog
import SwiftUI
import UIKit
import ZkirIOS

/// Shared subsystem so the whole demo can be filtered as one in Console.app
/// or `log stream --predicate 'subsystem == "network.midnight.ondevice"'`.
enum Log {
    static let subsystem = "network.midnight.ondevice"

    static let demo = Logger(subsystem: subsystem, category: "demo")
    static let server = Logger(subsystem: subsystem, category: "server")
    static let bridge = Logger(subsystem: subsystem, category: "bridge")
}

/// Wires the three pieces together and exposes what the buttons need.
///
/// The arrangement, top to bottom:
///
///     SwiftUI  ──calls──▶  WebBridge  ──▶  Midnight's wallet SDK (JS/WASM)
///                                              │
///                                              │ HTTP to 127.0.0.1:6300
///                                              ▼
///                                       LocalProofServer  ──▶  ZkirIOS
///
/// The loop is the point: JavaScript asks for a proof over HTTP, the request
/// never leaves the device, and ZkirIOS answers it natively.
@MainActor
final class DemoModel: ObservableObject {
    enum Phase: Equatable {
        case starting
        case ready
        case working(String)
        case failed(String)
    }

    @Published private(set) var phase: Phase = .starting
    @Published private(set) var address: String?
    @Published private(set) var balance: String?
    @Published private(set) var dust: String?
    @Published private(set) var faucet: URL?
    @Published private(set) var message: String?
    @Published private(set) var lastTransaction: (id: String, height: String)?
    @Published private(set) var log: [String] = []

    /// Proofs generated on this device since launch, and how long each took.
    @Published private(set) var proofs: [(path: String, seconds: TimeInterval)] = []

    let bridge = WebBridge()
    private var server: LocalProofServer?
    private var config: DemoConfig?
    private var cancellables = Set<AnyCancellable>()

    /// Static paths already served once. The WebView refetches its bundle on
    /// every navigation and logging all of it buries the interesting lines.
    private var seenPaths = Set<String>()

    var isBusy: Bool { if case .working = phase { return true } else { return false } }
    var hasContract: Bool { config?.contractAddress?.isEmpty == false }
    var isConnected: Bool { address != nil }

    // ─── Startup ────────────────────────────────────────────────────────────

    func start() async {
        do {
            // Everything the page reports lands in the same log as the server's
            // own events, in order. Without this the two halves of a stall —
            // JavaScript waiting, or the server never being asked — look
            // identical from the outside.
            bridge.$messages
                .dropFirst()
                .compactMap(\.last)
                .sink { [weak self] line in self?.note("js · \(line)") }
                .store(in: &cancellables)

            let config = try DemoConfig.loadFromBundle()
            self.config = config

            note("Starting proof server on 127.0.0.1:6300")
            let server = try startServer()
            self.server = server

            note("Loading Midnight bridge")
            try await bridge.load(from: URL(string: "http://127.0.0.1:6300/index.html")!)

            note("Ready. Network: \(config.network)")
            phase = .ready
        } catch {
            phase = .failed(error.localizedDescription)
            note("Failed: \(error.localizedDescription)")
        }
    }

    private func startServer() throws -> LocalProofServer {
        guard let web = Bundle.main.url(forResource: "web", withExtension: nil),
            let artifacts = Bundle.main.url(forResource: "artifacts", withExtension: nil)
        else {
            throw DemoConfig.LoadError.missing
        }

        // Digest verification is mandatory: the SDK refuses to cache anything
        // whose SHA-256 it was not told in advance, which is what stops a
        // compromised CDN from feeding the prover a different circuit.
        guard let digestsURL = Bundle.main.url(forResource: "material-digests", withExtension: "json") else {
            throw DemoConfig.LoadError.missing
        }

        let provider = try CachingKeyMaterialProvider(
            expectedDigests: try MaterialDigests.load(from: digestsURL))

        let server = LocalProofServer(
            provider: provider, webRoot: web, artifactsRoot: artifacts)

        server.onEvent = { [weak self] event in
            guard let self else { return }

            let isProving = event.path == "/prove" || event.path == "/check"
            if event.path == "/prove" {
                self.proofs.append((path: event.path, seconds: event.duration))
            }

            // Proving and anything that failed, always. Static assets only the
            // first time: the bundle is 17 MB across a handful of files and
            // logging every refetch buries the lines that matter.
            let interesting = isProving || event.status != 200 || self.seenPaths.insert(event.path).inserted
            guard interesting else { return }

            let size = event.bytes >= 1_048_576
                ? String(format: "%.1f MB", Double(event.bytes) / 1_048_576)
                : "\(event.bytes) B"
            self.note(
                String(
                    format: "http %@ %@ → %d, %@ in %.1fs",
                    event.method, event.path, event.status, size, event.duration))
        }

        try server.start()
        return server
    }

    // ─── The three buttons ──────────────────────────────────────────────────

    func connect() async {
        guard let config else { return }
        await run("Connecting") {
            var arguments: [String: Any] = [
                "network": config.network,
                "seed": config.seed,
                "artifactsBaseUrl": "http://127.0.0.1:6300/artifacts",
            ]
            if let address = config.contractAddress, !address.isEmpty {
                arguments["contractAddress"] = address
            }

            let result = try await self.bridge.call("connect", ["config": arguments])

            self.address = result["address"] as? String
            self.balance = result["balance"] as? String
            self.dust = result["dust"] as? String
            self.faucet = (result["faucet"] as? String).flatMap(URL.init(string:))

            if let restored = result["restored"] as? Int {
                self.note("Synced. \(restored)/3 wallets resumed from saved state.")
            }
            if self.faucet != nil {
                self.note("Wallet has no tNIGHT — fund it before writing.")
            }
        }
    }

    func readMessage() async {
        await run("Reading") {
            let result = try await self.bridge.call("read")
            self.message = result["message"] as? String
            self.note("Message: \(self.message ?? "(empty)")")
        }
    }

    func writeMessage(_ text: String) async {
        await run("Proving on device") {
            let started = Date()
            let result = try await self.bridge.call("write", ["message": text])
            let elapsed = Date().timeIntervalSince(started)

            if let id = result["txId"] as? String, let height = result["blockHeight"] as? String {
                self.lastTransaction = (id: id, height: height)
                self.note(String(format: "Accepted in block %@ after %.1fs", height, elapsed))
            }
            self.message = text
        }
    }

    /// Wipe what the page has stored on this device.
    ///
    /// The recovery path for state written by an older build. Private state is
    /// serialized by whichever version was running when it was saved, and a
    /// dependency change can leave it unreadable by the current one — which
    /// surfaces as a type error mid-transaction and survives every rebuild,
    /// because the fault is in the data, not the code.
    func resetLocalState() async {
        await run("Clearing local state") {
            let result = try await self.bridge.call("reset")
            let cleared = (result["cleared"] as? [String]) ?? []
            self.note("Cleared: \(cleared.isEmpty ? "nothing" : cleared.joined(separator: ", "))")

            self.address = nil
            self.balance = nil
            self.dust = nil
            self.message = nil
            self.lastTransaction = nil
            self.note("Connect again — the next sync resumes from the state bundled with the app.")
        }
    }

    // ─── Plumbing ───────────────────────────────────────────────────────────

    private func run(_ label: String, _ body: @escaping () async throws -> Void) async {
        phase = .working(label)

        // Proving is minutes of sustained CPU. Without this the screen locks,
        // iOS throttles the process, and the same proof that takes 20 seconds
        // takes four minutes — measured, during the SDK's own benchmarking.
        UIApplication.shared.isIdleTimerDisabled = true
        defer { UIApplication.shared.isIdleTimerDisabled = false }

        note(label + "…")
        do {
            try await body()
            phase = .ready
        } catch {
            let message = error.localizedDescription
            phase = .failed(message)
            note("Failed: \(message)")
        }
    }

    /// Every line goes to both places: the on-screen log, for a device running
    /// without Xcode attached, and the unified log, which is what the Xcode
    /// console shows.
    ///
    /// `privacy: .public` is required, not cosmetic. Interpolated values in
    /// Logger default to private and are redacted to `<private>` — the whole
    /// message would arrive empty, which is a worse failure than no logging at
    /// all because it looks like the app went quiet. Nothing here is sensitive:
    /// addresses and transaction ids are public chain data, and the seed never
    /// passes through.
    private func note(_ line: String) {
        let stamp = Date().formatted(date: .omitted, time: .standard)
        log.append("\(stamp)  \(line)")

        if line.contains("Failed") || line.hasPrefix("js · [error]") {
            Log.demo.error("\(line, privacy: .public)")
        } else {
            Log.demo.info("\(line, privacy: .public)")
        }
    }
}
