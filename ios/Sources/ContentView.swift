import SwiftUI

/// Three buttons: connect, read, write.
///
/// Only the third one is really the point — it is the one that generates a
/// zero-knowledge proof on the phone. The other two exist so that it has
/// something to prove about, and so a failure can be localised to the wallet,
/// the chain, or the prover.
struct ContentView: View {
    @StateObject private var model = DemoModel()
    @State private var draft = "hello from my phone"

    var body: some View {
        NavigationStack {
            Form {
                walletSection
                contractSection
                proofSection
                logSection
            }
            .navigationTitle("Midnight on device")
            .navigationBarTitleDisplayMode(.inline)
            // Disabled per control, not on the Form: disabling the container
            // also blocks scrolling, and the log is the only thing worth
            // looking at while a long operation runs.
            .overlay(alignment: .bottom) { statusBar }
            .background {
                // Present but never seen. See WebViewHost for why it cannot
                // simply live outside the hierarchy.
                WebViewHost(webView: model.bridge.webView)
                    .frame(width: 1, height: 1)
                    .opacity(0)
                    .allowsHitTesting(false)
            }
            .task { await model.start() }
        }
    }

    // ─── 1 · Wallet ─────────────────────────────────────────────────────────

    private var walletSection: some View {
        Section("1 · Wallet") {
            Button("Connect and sync") {
                Task { await model.connect() }
            }
            .disabled(model.isBusy || model.phase == .starting)

            if let address = model.address {
                LabeledContent("Balance", value: "\(model.balance ?? "0") tNIGHT")
                LabeledContent("DUST", value: model.dust ?? "0")
                Text(address)
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }

            if let faucet = model.faucet {
                Link("Fund this wallet from the faucet", destination: faucet)
                    .font(.callout)
            }
        }
    }

    // ─── 2 · Read ───────────────────────────────────────────────────────────

    private var contractSection: some View {
        Section("2 · Read from chain") {
            Button("Read stored message") {
                Task { await model.readMessage() }
            }
            .disabled(model.isBusy || !model.isConnected || !model.hasContract)

            if let message = model.message {
                Text(message).font(.body.weight(.medium))
            }

            if !model.hasContract {
                Text("No contract address configured — run `npm run deploy`.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    // ─── 3 · Prove ──────────────────────────────────────────────────────────

    private var proofSection: some View {
        Section("3 · Prove on this device") {
            TextField("Message", text: $draft)

            Button("Prove and submit") {
                Task { await model.writeMessage(draft) }
            }
            .disabled(model.isBusy || !model.isConnected || !model.hasContract || draft.isEmpty)

            if let transaction = model.lastTransaction {
                LabeledContent("Block", value: transaction.height)
                Text(transaction.id)
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }

            ForEach(Array(model.proofs.enumerated()), id: \.offset) { index, proof in
                LabeledContent(
                    "Proof \(index + 1)",
                    value: String(format: "%.1f s on device", proof.seconds))
            }
        }
    }

    // Two sections, so this needs the builder attribute a computed property
    // does not get for free.
    @ViewBuilder
    private var logSection: some View {
        Section {
            // Recovery for state left behind by an older build, which no
            // amount of rebuilding fixes because the problem is in the stored
            // data. Same effect as deleting the app, without losing it.
            Button("Clear local state", role: .destructive) {
                Task { await model.resetLocalState() }
            }
            .disabled(model.isBusy)

            Text("Deletes this device's sync progress and contract state, then re-syncs on the next connect.")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }

        Section("Log") {
            ForEach(Array(model.log.suffix(80).enumerated()), id: \.offset) { _, line in
                Text(line)
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(line.contains("Failed") ? .red : .secondary)
                    .textSelection(.enabled)
            }
        }
    }

    // ─── Status ─────────────────────────────────────────────────────────────

    @ViewBuilder
    private var statusBar: some View {
        switch model.phase {
        case .starting:
            banner("Starting…", systemImage: "hourglass", tint: .secondary)
        case .ready:
            EmptyView()
        case let .working(what):
            banner(model.bridge.stage ?? what, systemImage: "gearshape.2", tint: .accentColor)
        case let .failed(why):
            banner(why, systemImage: "exclamationmark.triangle", tint: .red)
        }
    }

    private func banner(_ text: String, systemImage: String, tint: Color) -> some View {
        Label(text, systemImage: systemImage)
            .font(.caption)
            .foregroundStyle(tint)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.thinMaterial)
    }
}
