// Reader Processor macOS launcher.
//
// Owns the local Node server and shows its dashboard in a window of its own.
// Quitting the app, or closing that window, stops the server, so nothing is
// left holding the port or SQLite.
//
// The dashboard used to open in a Chrome app-mode process with a profile of
// its own. That put a second icon in the Dock, needed Chrome installed, and
// opened every outside link in a profile signed in to nothing.

import AppKit
import WebKit

let repoPath = Bundle.main.object(forInfoDictionaryKey: "ReaderProcessorRepoRoot") as? String
    ?? "\(NSHomeDirectory())/Developer/reader-processor"

// GUI apps don't inherit your shell PATH, so node has to be found by hand.
let nodeCandidates = [
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    "/usr/bin/node",
]

let childPath = (nodeCandidates.map { ($0 as NSString).deletingLastPathComponent } + ["/bin"])
    .joined(separator: ":")

final class LauncherApp: NSObject, NSApplicationDelegate {
    private enum State {
        case stopped
        case starting(Process)
        case running(Process, Int)

        var process: Process? {
            switch self {
            case .stopped: return nil
            case .starting(let process): return process
            case .running(let process, _): return process
            }
        }
    }

    private var state: State = .stopped { didSet { refreshMenu() } }
    private var serverPipe: Pipe?
    private var serverLog = ""
    private var authProcess: Process?
    private var isTerminating = false

    private var mainWindow: NSWindow?
    private var webView: WKWebView?
    private var dashboardPort: Int?
    private var downloads: [ObjectIdentifier: URL] = [:]

    private var loadingWindow: NSWindow!
    private var loadingLabel: NSTextField!
    private let statusLine = NSMenuItem(title: "Server: stopped", action: nil, keyEquivalent: "")
    private let authItem = NSMenuItem(
        title: "Re-authenticate Gmail...", action: #selector(reauthenticate), keyEquivalent: "")

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        buildLoadingWindow()
        refreshMenu()
        showLoadingWindow()
        startServer()
    }

    func applicationShouldHandleReopen(
        _ sender: NSApplication, hasVisibleWindows: Bool
    ) -> Bool {
        if let mainWindow {
            mainWindow.makeKeyAndOrderFront(nil)
        } else if state.process == nil {
            showLoadingWindow()
            startServer()
        } else {
            showLoadingWindow()
        }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func applicationWillTerminate(_ notification: Notification) {
        isTerminating = true
        killServer()
        if let authProcess, authProcess.isRunning { authProcess.terminate() }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard urls.contains(where: {
            $0.scheme == "reader-processor" && $0.host == "authenticate"
        }) else { return }
        if authProcess?.isRunning != true { reauthenticate() }
    }

    // MARK: - Server lifecycle

    private func resolveTooling() -> (node: String, script: String)? {
        let script = "\(repoPath)/bin/reader-process.js"
        guard FileManager.default.isReadableFile(atPath: script) else {
            alert("Can't find the app", "Expected the checkout at \(repoPath).")
            return nil
        }
        guard let node = nodeCandidates.first(where: {
            FileManager.default.isExecutableFile(atPath: $0)
        }) else {
            alert("Can't find node", "Looked in:\n" + nodeCandidates.joined(separator: "\n"))
            return nil
        }
        return (node, script)
    }

    private func childProcess(_ tooling: (node: String, script: String), _ args: [String]) -> Process {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: tooling.node)
        process.arguments = [tooling.script] + args
        process.currentDirectoryURL = URL(fileURLWithPath: repoPath)
        var environment = ProcessInfo.processInfo.environment
        environment["PATH"] = childPath
        process.environment = environment
        return process
    }

    private func startServer() {
        guard state.process == nil, let tooling = resolveTooling() else { return }
        let process = childProcess(tooling, [])
        process.environment?["NO_OPEN"] = "1"

        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        serverLog = ""
        var buffer = Data()
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let chunk = handle.availableData
            guard !chunk.isEmpty else {
                handle.readabilityHandler = nil
                return
            }
            buffer.append(chunk)
            // Only the startup line and the tail of a crash are ever read; an
            // app left open for weeks must not keep every line it ever logged.
            if buffer.count > 64 * 1024 { buffer = Data(buffer.suffix(32 * 1024)) }
            // Lossy on purpose: the cut above can land inside a UTF-8 sequence.
            let text = String(decoding: buffer, as: UTF8.self)
            DispatchQueue.main.async { self?.serverLogged(text) }
        }
        process.terminationHandler = { [weak self] process in
            DispatchQueue.main.async { self?.serverExited(process) }
        }

        do {
            try process.run()
        } catch {
            pipe.fileHandleForReading.readabilityHandler = nil
            alert("Couldn't start the server", error.localizedDescription)
            return
        }
        serverPipe = pipe
        state = .starting(process)
    }

    private func serverLogged(_ text: String) {
        serverLog = text
        guard case .starting(let process) = state, let port = Self.parsePort(text) else { return }
        state = .running(process, port)
        pollUntilReady(port: port, attempts: 40)
    }

    private func serverExited(_ process: Process) {
        guard process === state.process else { return }
        let log = serverLog
        let status = process.terminationStatus
        teardownServerPipe()
        state = .stopped
        guard !isTerminating else { return }
        if status != 0 {
            alert(
                "Server stopped unexpectedly",
                log.isEmpty ? "Exit code \(status)." : log.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        NSApp.terminate(nil)
    }

    private func pollUntilReady(port: Int, attempts: Int) {
        guard attempts > 0 else {
            alert("Server didn't come up", "Nothing answered on port \(port).")
            NSApp.terminate(nil)
            return
        }
        guard case .running = state,
            let url = URL(string: "http://127.0.0.1:\(port)/")
        else { return }

        var request = URLRequest(url: url)
        request.timeoutInterval = 2
        URLSession.shared.dataTask(with: request) { [weak self] _, response, _ in
            DispatchQueue.main.async {
                guard let self, case .running = self.state else { return }
                if response != nil {
                    self.openDashboard(port: port)
                } else {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                        self.pollUntilReady(port: port, attempts: attempts - 1)
                    }
                }
            }
        }.resume()
    }

    private func teardownServerPipe() {
        serverPipe?.fileHandleForReading.readabilityHandler = nil
        serverPipe = nil
    }

    private func killServer() {
        guard let process = state.process, process.isRunning else {
            state = .stopped
            return
        }
        state = .stopped
        teardownServerPipe()
        process.terminate()
        let deadline = Date().addingTimeInterval(5)
        while process.isRunning && Date() < deadline {
            RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05))
        }
        if process.isRunning { kill(process.processIdentifier, SIGKILL) }
    }

    // MARK: - Dashboard window

    // Runs in the page before its own scripts. The window has no tabs and no
    // browser chrome, so the two things the dashboard asks a browser for are
    // handed to the app instead: a new tab becomes the default browser, and the
    // clipboard is written natively (WebKit only allows that inside a click,
    // and the podcast dialog copies its prompt after one).
    private static let bridgeScript = """
        (() => {
          const native = window.webkit.messageHandlers.readerProcessor;
          window.open = (url) => {
            native.postMessage({ type: "open", url: String(new URL(url, location.href)) });
            return { closed: false, opener: null, close() {}, focus() {} };
          };
          const writeText = (text) => {
            native.postMessage({ type: "copy", text: String(text) });
            return Promise.resolve();
          };
          if (navigator.clipboard) navigator.clipboard.writeText = writeText;
          else Object.defineProperty(navigator, "clipboard", { value: { writeText } });
        })();
        """

    private func openDashboard(port: Int) {
        guard let url = URL(string: "http://localhost:\(port)/") else { return }
        dashboardPort = port
        if let webView {
            webView.load(URLRequest(url: url))
            return
        }

        let configuration = WKWebViewConfiguration()
        configuration.userContentController.add(self, name: "readerProcessor")
        configuration.userContentController.addUserScript(
            WKUserScript(
                source: Self.bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let webView = WKWebView(
            frame: NSRect(x: 0, y: 0, width: 1280, height: 860), configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        if #available(macOS 13.3, *) { webView.isInspectable = true }

        let window = NSWindow(
            contentRect: webView.frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false)
        window.title = "Reader Processor"
        window.minSize = NSSize(width: 380, height: 480)
        window.isReleasedWhenClosed = false
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("Dashboard")

        self.webView = webView
        mainWindow = window
        // The window comes forward once the page is in it (didFinish below);
        // until then the small loading window is what the user sees.
        webView.load(URLRequest(url: url))
    }

    private func showDashboard() {
        guard let mainWindow, !mainWindow.isVisible else { return }
        mainWindow.makeKeyAndOrderFront(nil)
        loadingWindow.orderOut(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    /// The dashboard itself, as opposed to anything it links to.
    private func isDashboard(_ url: URL) -> Bool {
        url.scheme == "http" && url.port == dashboardPort
            && (url.host == "localhost" || url.host == "127.0.0.1")
    }

    private func openInBrowser(_ url: URL) {
        guard url.scheme == "https" || url.scheme == "http" else { return }
        NSWorkspace.shared.open(url)
    }

    @objc private func reloadDashboard() {
        webView?.reload()
    }

    @objc private func zoomIn() { webView.map { $0.pageZoom = min($0.pageZoom + 0.1, 3) } }
    @objc private func zoomOut() { webView.map { $0.pageZoom = max($0.pageZoom - 0.1, 0.5) } }
    @objc private func zoomReset() { webView?.pageZoom = 1 }

    // MARK: - Gmail authentication

    @objc private func reauthenticate() {
        if let running = authProcess, running.isRunning {
            running.terminate()
            authProcess = nil
            refreshMenu()
            return
        }
        guard let tooling = resolveTooling() else { return }
        let process = childProcess(tooling, ["auth"])
        let pipe = Pipe()
        let collected = Collector()
        process.standardOutput = pipe
        process.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { handle in
            let chunk = handle.availableData
            guard !chunk.isEmpty else {
                handle.readabilityHandler = nil
                return
            }
            collected.append(chunk)
        }
        process.terminationHandler = { [weak self] process in
            let status = process.terminationStatus
            let output = collected.text()
            DispatchQueue.main.async {
                guard let self else { return }
                pipe.fileHandleForReading.readabilityHandler = nil
                let cancelled = self.authProcess !== process
                self.authProcess = nil
                self.refreshMenu()
                if !cancelled { self.authFinished(status: status, output: output) }
            }
        }
        do {
            try process.run()
        } catch {
            pipe.fileHandleForReading.readabilityHandler = nil
            alert("Couldn't start authentication", error.localizedDescription)
            return
        }
        authProcess = process
        refreshMenu()
    }

    private func authFinished(status: Int32, output: String) {
        guard status == 0 else {
            alert("Authentication failed", output.isEmpty ? "Exit code \(status)." : output)
            return
        }
        var note = ""
        if let path = Self.parseTokenPath(output) {
            do {
                try FileManager.default.setAttributes(
                    [.posixPermissions: 0o600], ofItemAtPath: path)
            } catch {
                note = "\n\nCouldn't restrict permissions on \(path): \(error.localizedDescription)"
            }
        }
        alert("Gmail connected", "Reader Processor can now access your newsletters.\(note)")
        webView?.reload()
        mainWindow?.makeKeyAndOrderFront(nil)
    }

    // MARK: - Window and menu

    private func buildMenu() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu(title: "Reader Processor")
        appItem.submenu = appMenu

        let about = NSMenuItem(
            title: "About Reader Processor",
            action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
            keyEquivalent: "")
        about.target = NSApp
        appMenu.addItem(about)
        appMenu.addItem(.separator())
        statusLine.isEnabled = false
        appMenu.addItem(statusLine)
        authItem.target = self
        appMenu.addItem(authItem)
        appMenu.addItem(.separator())
        appMenu.addItem(
            withTitle: "Hide Reader Processor", action: #selector(NSApplication.hide(_:)),
            keyEquivalent: "h")
        let hideOthers = appMenu.addItem(
            withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)),
            keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(.separator())
        let quit = NSMenuItem(
            title: "Quit Reader Processor", action: #selector(quit), keyEquivalent: "q")
        quit.target = self
        appMenu.addItem(quit)

        // A web view only gets Cmd-C, Cmd-V and friends through menu items that
        // send these actions down the responder chain.
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(
            withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let editItem = NSMenuItem()
        editItem.submenu = edit
        mainMenu.addItem(editItem)

        let view = NSMenu(title: "View")
        for (title, action, key) in [
            ("Reload", #selector(reloadDashboard), "r"),
            ("Actual Size", #selector(zoomReset), "0"),
            ("Zoom In", #selector(zoomIn), "+"),
            ("Zoom Out", #selector(zoomOut), "-"),
        ] {
            view.addItem(withTitle: title, action: action, keyEquivalent: key).target = self
        }
        let viewItem = NSMenuItem()
        viewItem.submenu = view
        mainMenu.addItem(viewItem)

        let window = NSMenu(title: "Window")
        window.addItem(
            withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)),
            keyEquivalent: "m")
        window.addItem(
            withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        let windowItem = NSMenuItem()
        windowItem.submenu = window
        mainMenu.addItem(windowItem)
        NSApp.windowsMenu = window

        NSApp.mainMenu = mainMenu
    }

    private func buildLoadingWindow() {
        loadingLabel = NSTextField(labelWithString: "Starting Reader Processor...")
        loadingLabel.font = .systemFont(ofSize: 17, weight: .medium)
        loadingLabel.textColor = .secondaryLabelColor
        loadingLabel.alignment = .center
        loadingLabel.frame = NSRect(x: 30, y: 55, width: 360, height: 24)

        let content = NSView(frame: NSRect(x: 0, y: 0, width: 420, height: 140))
        content.addSubview(loadingLabel)
        loadingWindow = NSWindow(
            contentRect: content.bounds,
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false)
        loadingWindow.title = "Reader Processor"
        loadingWindow.contentView = content
        loadingWindow.center()
    }

    private func showLoadingWindow() {
        loadingLabel.stringValue = "Starting Reader Processor..."
        loadingWindow.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func refreshMenu() {
        switch state {
        case .stopped: statusLine.title = "Server: stopped"
        case .starting: statusLine.title = "Server: starting..."
        case .running(_, let port): statusLine.title = "Server: running :\(port)"
        }
        let authenticating = authProcess?.isRunning == true
        authItem.title = authenticating ? "Cancel authentication" : "Re-authenticate Gmail..."
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }

    // MARK: - Helpers

    private final class Collector {
        private let lock = NSLock()
        private var data = Data()

        func append(_ chunk: Data) {
            lock.lock()
            data.append(chunk)
            lock.unlock()
        }

        func text() -> String {
            lock.lock()
            defer { lock.unlock() }
            return String(data: data, encoding: .utf8) ?? ""
        }
    }

    private static func parsePort(_ text: String) -> Int? {
        let pattern = "localhost:([0-9]+)"
        guard let regex = try? NSRegularExpression(pattern: pattern),
            let match = regex.firstMatch(
                in: text, range: NSRange(text.startIndex..., in: text)),
            let range = Range(match.range(at: 1), in: text)
        else { return nil }
        return Int(text[range])
    }

    private static func parseTokenPath(_ text: String) -> String? {
        guard let range = text.range(of: "Token saved to ") else { return nil }
        let rest = text[range.upperBound...]
        let path = rest.prefix(while: { !$0.isNewline }).trimmingCharacters(in: .whitespaces)
        return path.isEmpty ? nil : path
    }

    private func alert(_ title: String, _ detail: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.alertStyle = .warning
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }
}

// MARK: - The page asking for something

extension LauncherApp: WKScriptMessageHandler {
    func userContentController(
        _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
    ) {
        // Only the dashboard's own page gets to reach the clipboard or the
        // browser; a newsletter is previewed in a sandboxed frame without scripts.
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.port == dashboardPort,
            origin.host == "localhost" || origin.host == "127.0.0.1",
            let body = message.body as? [String: Any], let type = body["type"] as? String
        else { return }
        switch type {
        case "copy":
            guard let text = body["text"] as? String else { return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        case "open":
            if let text = body["url"] as? String, let url = URL(string: text) { openInBrowser(url) }
        default:
            break
        }
    }
}

// MARK: - Where the window may go

extension LauncherApp: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        // Only the top of the window is held to the dashboard: the preview
        // frame is filled in by the page and sandboxed.
        guard navigationAction.targetFrame?.isMainFrame ?? true else {
            decisionHandler(.allow)
            return
        }
        if isDashboard(url) || url.scheme == "about" || url.scheme == "blob" {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        if url.scheme == "reader-processor" {
            if url.host == "authenticate", authProcess?.isRunning != true { reauthenticate() }
        } else {
            openInBrowser(url)
        }
    }

    func webView(
        _ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        decisionHandler(navigationResponse.canShowMIMEType ? .allow : .download)
    }

    func webView(
        _ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload
    ) {
        download.delegate = self
    }

    func webView(
        _ webView: WKWebView, navigationResponse: WKNavigationResponse,
        didBecome download: WKDownload
    ) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        showDashboard()
    }

    func webView(
        _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        // A navigation this delegate cancelled ends up here too; only a first
        // load that never arrived leaves the user with no window at all.
        guard mainWindow?.isVisible == false, (error as NSError).code != 102 else { return }
        alert("Couldn't open the dashboard", error.localizedDescription)
        NSApp.terminate(nil)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }
}

extension LauncherApp: WKUIDelegate {
    /// A link that asks for a new window goes to the default browser.
    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url { openInBrowser(url) }
        return nil
    }

    func webView(
        _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void
    ) {
        let panel = NSAlert()
        panel.messageText = message
        panel.runModal()
        completionHandler()
    }

    func webView(
        _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void
    ) {
        let panel = NSAlert()
        panel.messageText = message
        panel.addButton(withTitle: "OK")
        panel.addButton(withTitle: "Cancel")
        completionHandler(panel.runModal() == .alertFirstButtonReturn)
    }
}

// MARK: - Downloads

extension LauncherApp: WKDownloadDelegate {
    /// Into Downloads under the name the page gave it, never over a file that
    /// is already there.
    func download(
        _ download: WKDownload, decideDestinationUsing response: URLResponse,
        suggestedFilename: String, completionHandler: @escaping (URL?) -> Void
    ) {
        let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
        var name = (suggestedFilename as NSString).lastPathComponent
            .replacingOccurrences(of: ":", with: " ")
        if name.isEmpty || name.hasPrefix(".") { name = "Reader Processor download" }
        let stem = (name as NSString).deletingPathExtension
        let ext = (name as NSString).pathExtension
        var destination = folder.appendingPathComponent(name)
        var copy = 1
        while FileManager.default.fileExists(atPath: destination.path) {
            destination = folder.appendingPathComponent(
                ext.isEmpty ? "\(stem) (\(copy))" : "\(stem) (\(copy)).\(ext)")
            copy += 1
        }
        downloads[ObjectIdentifier(download)] = destination
        completionHandler(destination)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        // What makes the Downloads stack in the Dock bounce, as it does for Safari.
        DistributedNotificationCenter.default().post(
            name: Notification.Name("com.apple.DownloadFileFinished"), object: file.path)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: ObjectIdentifier(download))
        alert("Couldn't save the download", error.localizedDescription)
    }
}

let app = NSApplication.shared
let delegate = LauncherApp()
app.delegate = delegate
app.setActivationPolicy(.regular)

// AppKit quits cleanly on Cmd-Q, but a plain `kill` ends the process without
// applicationWillTerminate, and the server it started would live on holding
// the port. Turn those signals into an ordinary quit.
let quitSignals = [SIGTERM, SIGINT].map { number -> DispatchSourceSignal in
    signal(number, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
    source.setEventHandler { NSApp.terminate(nil) }
    source.resume()
    return source
}

app.run()
