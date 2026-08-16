import Foundation
import OSLog
import SwiftUI
import WebKit

/// The WebView that runs Midnight's JavaScript, and the calls into it.
///
/// # Why there is a WebView here at all
///
/// Midnight's wallet stack is JavaScript over WebAssembly, and neither
/// JavaScriptCore nor Hermes supports WebAssembly on iOS. A WKWebView is the
/// only JavaScript engine on the platform that does. This is also why moving
/// the app to React Native would not remove it — the constraint is the engine,
/// not the UI framework.
///
/// The WebView draws nothing. It is a headless runtime: SwiftUI owns every
/// pixel, and this class is the only thing that talks to it.
@MainActor
final class WebBridge: NSObject, ObservableObject {
    enum BridgeError: LocalizedError {
        case notLoaded
        case badResult(String)
        case javascript(String)

        var errorDescription: String? {
            switch self {
            case .notLoaded: return "The bridge has not finished loading."
            case let .badResult(what): return "Unexpected result from the bridge: \(what)"
            case let .javascript(message): return message
            }
        }
    }

    @Published private(set) var isLoaded = false
    /// Latest progress stage reported from JavaScript, for the UI to show.
    @Published private(set) var stage: String?

    let webView: WKWebView
    private var loadContinuation: CheckedContinuation<Void, Error>?

    /// Everything the page reports, in order. The only view into the
    /// JavaScript once it is running on a device.
    @Published private(set) var messages: [String] = []

    override init() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()

        let controller = WKUserContentController()
        config.userContentController = controller

        webView = WKWebView(frame: .zero, configuration: config)
        super.init()

        webView.navigationDelegate = self

        // Registered on the controller we built above, and *before* anything
        // navigates. WKWebViewConfiguration is copied when the web view is
        // constructed, so handlers added to the original afterwards are
        // attached to an object the web view no longer uses — the messages go
        // nowhere, silently. That was the bug that made this screen opaque.
        controller.add(self, name: "progress")
        controller.add(self, name: "log")

        // console.log and uncaught errors are invisible on a device without a
        // debugger attached, which is exactly when they matter most. Forward
        // them over the same channel.
        let forwarding = """
            (() => {
              const post = (level, args) => {
                try {
                  window.webkit.messageHandlers.log.postMessage({
                    level,
                    text: args.map(a =>
                      a instanceof Error ? (a.stack ?? a.message) :
                      typeof a === 'object' ? JSON.stringify(a) : String(a)
                    ).join(' ')
                  });
                } catch {}
              };
              for (const level of ['log', 'warn', 'error']) {
                const original = console[level].bind(console);
                console[level] = (...args) => { post(level, args); original(...args); };
              }
              window.addEventListener('error', e => post('error', [e.message]));
              window.addEventListener('unhandledrejection', e => post('error', ['unhandled: ' + (e.reason?.stack ?? e.reason)]));
            })();
            """
        controller.addUserScript(
            WKUserScript(source: forwarding, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        #if DEBUG
            // Safari's Web Inspector can attach to this; when a proof fails
            // inside the JavaScript, it is the only way to see why.
            if #available(iOS 16.4, *) { webView.isInspectable = true }
        #endif
    }

    /// Load the bridge page and wait until its module has finished evaluating.
    func load(from url: URL) async throws {
        try await withCheckedThrowingContinuation { continuation in
            loadContinuation = continuation
            webView.load(URLRequest(url: url))
        }

        // `didFinish` fires when the document is parsed, which is well before a
        // 5 MB module has evaluated and 11 MB of WebAssembly has instantiated.
        // Wait for the module to publish its API rather than guessing a delay.
        try await waitForAPI()
        isLoaded = true
    }

    private func waitForAPI() async throws {
        let deadline = Date().addingTimeInterval(60)
        while Date() < deadline {
            let ready = try? await webView.callAsyncJavaScript(
                "return typeof window.Midnight?.connect === 'function'",
                contentWorld: .page)
            if (ready as? Bool) == true { return }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        throw BridgeError.notLoaded
    }

    // ─── Calls into the bridge ──────────────────────────────────────────────

    @discardableResult
    func call(_ function: String, _ arguments: [String: Any] = [:]) async throws -> [String: Any] {
        guard isLoaded else { throw BridgeError.notLoaded }

        let names = arguments.keys.sorted()
        let call = "return await window.Midnight.\(function)(\(names.joined(separator: ", ")))"

        do {
            let result = try await webView.callAsyncJavaScript(
                call, arguments: arguments, contentWorld: .page)

            if let dictionary = result as? [String: Any] { return dictionary }
            if result == nil || result is NSNull { return [:] }
            throw BridgeError.badResult(String(describing: result))
        } catch let error as BridgeError {
            throw error
        } catch {
            // WKWebView reports a thrown JavaScript Error as a generic
            // WKError; the message is the only part worth showing.
            throw BridgeError.javascript(Self.message(from: error))
        }
    }

    private static func message(from error: Error) -> String {
        let nsError = error as NSError
        if let message = nsError.userInfo["WKJavaScriptExceptionMessage"] as? String, !message.isEmpty {
            return message
        }
        return nsError.localizedDescription
    }
}

extension WebBridge: WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loadContinuation?.resume()
        loadContinuation = nil
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        Log.bridge.error("navigation failed: \(error.localizedDescription, privacy: .public)")
        loadContinuation?.resume(throwing: error)
        loadContinuation = nil
    }

    func webView(
        _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error
    ) {
        // The usual cause is the local server not listening yet, which reads as
        // "could not connect to the server" and looks like a network problem.
        Log.bridge.error(
            "could not load the bridge page: \(error.localizedDescription, privacy: .public)")
        loadContinuation?.resume(throwing: error)
        loadContinuation = nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // The WebView holds ~17 MB of bundle plus instantiated WebAssembly. If
        // iOS reclaims its content process the page is gone and every later
        // call fails with something unhelpful, so name it here.
        Log.bridge.error("the web content process was terminated — most likely out of memory")
        isLoaded = false
    }
}

extension WebBridge: WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }

        switch message.name {
        case "progress":
            guard let stage = body["stage"] as? String else { return }
            let detail = body["detail"] as? String
            let line = detail.map { "\(stage) — \($0)" } ?? stage
            self.stage = line
            record(line)

        case "log":
            guard let text = body["text"] as? String else { return }
            let level = body["level"] as? String ?? "log"
            record(level == "log" ? text : "[\(level)] \(text)")

        default:
            break
        }
    }

    private func record(_ line: String) {
        messages.append(line)
        // Sync emits a heartbeat every few seconds and can run for minutes;
        // without a cap the array grows without bound behind a screen that is
        // only ever showing the tail of it.
        if messages.count > 300 { messages.removeFirst(messages.count - 300) }
    }
}

/// Hosts the WebView in the SwiftUI hierarchy.
///
/// It has to be in the hierarchy even though it shows nothing: WebKit throttles
/// — and can suspend — a WKWebView that never reaches a window, and a suspended
/// bridge stalls mid-proof with no error.
struct WebViewHost: UIViewRepresentable {
    let webView: WKWebView

    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_ webView: WKWebView, context: Context) {}
}
