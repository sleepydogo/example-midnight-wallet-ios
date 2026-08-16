import Foundation
import Network
import OSLog
import ZkirIOS

/// The proof server, running inside the app.
///
/// Midnight's wallet stack does not accept an injected prover — it takes a URL
/// and speaks HTTP to it. Normally that URL points at a Docker container. Here
/// it points at this object, which answers the same two routes by calling
/// ZkirIOS in-process. Nothing about the JavaScript above it knows the
/// difference, which is the whole trick: no fork of the wallet SDK, no patched
/// provider, just the seam Midnight already left open.
///
/// # Routes
///
/// | Route            | Who calls it                                        |
/// |------------------|-----------------------------------------------------|
/// | `POST /prove`    | midnight-js (contract circuits) and wallet-sdk (fees)|
/// | `POST /check`    | both, to validate a preimage without proving        |
/// | `GET /*`         | the WebView, fetching the bundle and its WASM       |
/// | `GET /artifacts/*` | FetchZkConfigProvider, fetching the contract's keys |
///
/// Serving the web assets from here rather than from `file://` is not a
/// convenience: WKWebView gives `file://` pages an opaque origin, ES modules
/// don't execute, and `WebAssembly.instantiateStreaming` needs a real
/// `application/wasm` response. One origin for everything also means no CORS.
///
/// # Where key material comes from
///
/// The two clients split the work, and the split is worth knowing because it
/// decides what this process has to download:
///
/// - midnight-js sends the contract's proving key **inside** the request body,
///   having fetched it from `/artifacts` moments earlier.
/// - wallet-sdk sends none. Proofs for Zswap and Dust — the ones that pay for
///   the transaction — must be resolved here, which is what the provider passed
///   to `init` is for. Expect ~33 MB on first use.
public final class LocalProofServer {
    public enum State: Equatable {
        case stopped
        case running(port: UInt16)
        case failed(String)
    }

    /// One request/response exchange. Reported for the UI, not for control flow.
    public struct Event: Sendable {
        public let method: String
        public let path: String
        public let status: Int
        public let bytes: Int
        public let duration: TimeInterval
    }

    private let port: NWEndpoint.Port
    private let provider: KeyMaterialProvider
    private let webRoot: URL
    private let artifactsRoot: URL
    private var listener: NWListener?

    /// Proving is CPU- and memory-bound and takes seconds; the accept loop must
    /// not sit behind it.
    private let work = DispatchQueue(label: "network.midnight.proofserver.work", attributes: .concurrent)
    private let control = DispatchQueue(label: "network.midnight.proofserver.control")

    public private(set) var state: State = .stopped
    public var onStateChange: ((State) -> Void)?
    public var onEvent: ((Event) -> Void)?

    public init(
        port: UInt16 = 6300,
        provider: KeyMaterialProvider,
        webRoot: URL,
        artifactsRoot: URL
    ) {
        self.port = NWEndpoint.Port(rawValue: port)!
        self.provider = provider
        self.webRoot = webRoot
        self.artifactsRoot = artifactsRoot
    }

    // ─── Lifecycle ──────────────────────────────────────────────────────────

    public func start() throws {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        // Loopback only. This process holds the wallet's key material; there is
        // no reason for anything off-device to reach it.
        //
        // Binding goes here and *not* in `NWListener(using:on:)`. Passing both
        // is contradictory and fails with POSIX error 22, which reads like a
        // permissions problem and is not one.
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: port)

        let listener = try NWListener(using: params)
        self.listener = listener

        listener.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                self.set(.running(port: self.port.rawValue))
            case let .failed(error):
                self.set(.failed(String(describing: error)))
            case .cancelled:
                self.set(.stopped)
            default:
                break
            }
        }

        listener.newConnectionHandler = { [weak self] connection in
            self?.accept(connection)
        }

        listener.start(queue: control)
    }

    public func stop() {
        listener?.cancel()
        listener = nil
    }

    private func set(_ new: State) {
        state = new
        switch new {
        case let .failed(why):
            Log.server.error("listener failed: \(why, privacy: .public)")
        case let .running(port):
            Log.server.info("listening on 127.0.0.1:\(port, privacy: .public)")
        case .stopped:
            Log.server.info("stopped")
        }
        DispatchQueue.main.async { [onStateChange] in onStateChange?(new) }
    }

    // ─── Connection handling ────────────────────────────────────────────────

    private func accept(_ connection: NWConnection) {
        connection.start(queue: work)
        receive(on: connection, buffer: Data())
    }

    /// Accumulate until the head is complete, then until the declared body is.
    ///
    /// A single `receive` is not enough for either: proving requests carry a
    /// preimage plus, from midnight-js, an entire proving key, and TCP will
    /// hand that over in whatever pieces it likes.
    private func receive(on connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) {
            [weak self] chunk, _, isComplete, error in
            guard let self else { return }

            if error != nil {
                connection.cancel()
                return
            }

            var buffer = buffer
            if let chunk { buffer.append(chunk) }

            guard let request = HTTPRequest(buffer) else {
                if isComplete {
                    // Connection closed mid-request; nothing to answer.
                    connection.cancel()
                } else {
                    self.receive(on: connection, buffer: buffer)
                }
                return
            }

            self.work.async {
                let started = Date()
                // Built as one string first: OSLogMessage is a compiler-built
                // literal type and cannot be assembled with `+`.
                let incoming = "\(request.method) \(request.path) (\(request.body.count) B in)"
                Log.server.debug("\(incoming, privacy: .public)")

                let response = self.respond(to: request)
                self.send(response, on: connection)

                let duration = Date().timeIntervalSince(started)
                // Everything goes to the console — unlike the on-screen log,
                // which filters static assets to stay readable.
                let line =
                    "\(request.method) \(request.path) → \(response.status), "
                    + "\(response.body.count) B in \(String(format: "%.2f", duration))s"
                if response.status == 200 {
                    Log.server.info("\(line, privacy: .public)")
                } else {
                    Log.server.error("\(line, privacy: .public)")
                }

                self.onEvent.map { emit in
                    let event = Event(
                        method: request.method,
                        path: request.path,
                        status: response.status,
                        bytes: response.body.count,
                        duration: duration
                    )
                    DispatchQueue.main.async { emit(event) }
                }
            }
        }
    }

    private func send(_ response: HTTPResponse, on connection: NWConnection) {
        connection.send(
            content: response.serialized(),
            completion: .contentProcessed { _ in
                // Closed after every exchange rather than kept alive: the
                // client is one WebView making a handful of large requests, and
                // a keep-alive state machine would be more code with more ways
                // to hang.
                connection.cancel()
            })
    }

    // ─── Routing ────────────────────────────────────────────────────────────

    private func respond(to request: HTTPRequest) -> HTTPResponse {
        switch (request.method, request.path) {
        case ("POST", "/prove"):
            return proofResponse { try ZkirIOS.handleProveRequest(request: request.body, provider: self.provider) }
        case ("POST", "/check"):
            return proofResponse { try ZkirIOS.handleCheckRequest(request: request.body, provider: self.provider) }
        case ("GET", _), ("HEAD", _):
            return staticResponse(for: request.path, includeBody: request.method == "GET")
        default:
            return HTTPResponse(status: 405, contentType: "text/plain", body: Data("method not allowed".utf8))
        }
    }

    private func proofResponse(_ work: () throws -> Data) -> HTTPResponse {
        do {
            return HTTPResponse(status: 200, contentType: "application/octet-stream", body: try work())
        } catch {
            // The clients surface the body verbatim, so this text is what a
            // developer sees when a proof fails. Worth keeping specific.
            let message = "proving failed: \(error)"
            return HTTPResponse(status: 500, contentType: "text/plain", body: Data(message.utf8))
        }
    }

    private func staticResponse(for path: String, includeBody: Bool) -> HTTPResponse {
        let (root, relative): (URL, String) =
            path.hasPrefix("/artifacts/")
            ? (artifactsRoot, String(path.dropFirst("/artifacts".count)))
            : (webRoot, path == "/" ? "/index.html" : path)

        // Percent-decode before touching the filesystem: circuit ids reach us
        // encoded, and `..` is rejected outright rather than normalised, since
        // a traversal here would read from the app's container.
        let decoded = relative.removingPercentEncoding ?? relative
        guard !decoded.contains("..") else {
            return HTTPResponse(status: 403, contentType: "text/plain", body: Data("forbidden".utf8))
        }

        let file = root.appendingPathComponent(decoded)
        guard let data = try? Data(contentsOf: file, options: .mappedIfSafe) else {
            return HTTPResponse(status: 404, contentType: "text/plain", body: Data("not found: \(decoded)".utf8))
        }

        return HTTPResponse(
            status: 200,
            contentType: Self.contentType(for: file.pathExtension),
            body: includeBody ? data : Data(),
            declaredLength: data.count
        )
    }

    /// `application/wasm` is load-bearing: `instantiateStreaming` rejects
    /// anything else, and reports it as a compile error that mentions neither
    /// the MIME type nor the URL.
    private static func contentType(for ext: String) -> String {
        switch ext.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "json", "map": return "application/json"
        case "wasm": return "application/wasm"
        case "css": return "text/css; charset=utf-8"
        default: return "application/octet-stream"
        }
    }
}

// ─── Minimal HTTP ───────────────────────────────────────────────────────────

/// Just enough HTTP/1.1 to serve one known client.
///
/// Deliberately not a general server: no keep-alive, no chunked encoding, no
/// ranges. It answers a WebView on loopback, and every request it will ever see
/// is a GET for a bundled file or a POST with a declared length.
private struct HTTPRequest {
    let method: String
    let path: String
    let body: Data

    /// Returns nil while the request is still arriving.
    init?(_ buffer: Data) {
        let separator = Data("\r\n\r\n".utf8)
        guard let headEnd = buffer.range(of: separator) else { return nil }

        guard let head = String(data: buffer[..<headEnd.lowerBound], encoding: .utf8) else { return nil }
        let lines = head.components(separatedBy: "\r\n")
        let parts = lines.first?.components(separatedBy: " ") ?? []
        guard parts.count >= 2 else { return nil }

        var declared = 0
        for line in lines.dropFirst() {
            let pieces = line.split(separator: ":", maxSplits: 1)
            guard pieces.count == 2,
                pieces[0].trimmingCharacters(in: .whitespaces).lowercased() == "content-length"
            else { continue }
            declared = Int(pieces[1].trimmingCharacters(in: .whitespaces)) ?? 0
        }

        let bodyStart = headEnd.upperBound
        let available = buffer.count - bodyStart
        guard available >= declared else { return nil }

        self.method = parts[0]
        // Queries are not used by any of our routes, but a client is free to
        // append one and it must not become part of the path.
        self.path = String(parts[1].split(separator: "?", maxSplits: 1)[0])
        self.body = buffer.subdata(in: bodyStart..<(bodyStart + declared))
    }
}

private struct HTTPResponse {
    let status: Int
    let contentType: String
    let body: Data
    /// Set for HEAD, where the length is declared but the body withheld.
    var declaredLength: Int?

    init(status: Int, contentType: String, body: Data, declaredLength: Int? = nil) {
        self.status = status
        self.contentType = contentType
        self.body = body
        self.declaredLength = declaredLength
    }

    func serialized() -> Data {
        let reason =
            [200: "OK", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 500: "Internal Server Error"][
                status] ?? "OK"
        var head = "HTTP/1.1 \(status) \(reason)\r\n"
        head += "Content-Type: \(contentType)\r\n"
        head += "Content-Length: \(declaredLength ?? body.count)\r\n"
        // The bundle instantiates WebAssembly and reads structured state; both
        // want the page to be a secure context and cross-origin isolated. On
        // loopback WebKit already treats the origin as potentially trustworthy,
        // but the isolation headers still have to be asked for.
        head += "Cross-Origin-Opener-Policy: same-origin\r\n"
        head += "Cross-Origin-Embedder-Policy: require-corp\r\n"
        head += "Cross-Origin-Resource-Policy: same-origin\r\n"
        head += "Cache-Control: no-store\r\n"
        head += "Connection: close\r\n\r\n"

        var out = Data(head.utf8)
        out.append(body)
        return out
    }
}
