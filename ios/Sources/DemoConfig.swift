import Foundation

/// What the demo needs to know that the code cannot work out for itself.
///
/// Two of these come from steps run on a development machine, not from the
/// phone, and there is no way around that:
///
///   1. `npm run setup -- --network preview` creates a wallet, which then has
///      to be funded from the faucet by hand. A wallet with no tNIGHT cannot
///      pay for a transaction, so the third button would fail.
///   2. `npm run deploy` puts the contract on chain and prints its address.
///
/// Both land in `.midnight-state.json`. `scripts/stage-ios.sh` reads that file
/// and writes `demo-config.json` into the app bundle, so the values are copied
/// by a script rather than pasted into source — pasted secrets end up in commits.
struct DemoConfig: Codable {
    /// `preview` or `preprod`. `undeployed` expects a local node and will not
    /// work from a phone.
    let network: String

    /// Hex seed of the funded wallet.
    ///
    /// This is a demo against a test network with faucet tokens. A real wallet
    /// would derive this from a passphrase held in the Secure Enclave and never
    /// let it reach a bundle — see the note in the README.
    let seed: String

    /// Address printed by `npm run deploy`. Absent means the demo can still
    /// connect and show a balance, but cannot read or write the contract.
    let contractAddress: String?

    enum LoadError: LocalizedError {
        case missing
        case malformed(String)

        var errorDescription: String? {
            switch self {
            case .missing:
                return """
                    demo-config.json is not in the bundle.

                    Run scripts/stage-ios.sh, which builds the web bundle and copies \
                    the wallet seed and contract address out of .midnight-state.json.
                    """
            case let .malformed(why):
                return "demo-config.json could not be read: \(why)"
            }
        }
    }

    static func loadFromBundle() throws -> DemoConfig {
        guard let url = Bundle.main.url(forResource: "demo-config", withExtension: "json") else {
            throw LoadError.missing
        }
        do {
            return try JSONDecoder().decode(DemoConfig.self, from: Data(contentsOf: url))
        } catch {
            throw LoadError.malformed(String(describing: error))
        }
    }
}
