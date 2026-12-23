import AppKit
import ApplicationServices
import CoreGraphics
import CoreImage
import Foundation
import FreefallClient
import FreefallCore
import ImageIO
import ScreenCaptureKit
import SwiftUI
import UniformTypeIdentifiers

private let protocolVersion = 1
private let maxFrameBytes = 4 * 1024 * 1024
private let activeOverlayIdleSeconds: Double = 3.5

private let excludedAppNames: Set<String> = [
    "1password", "bitwarden", "keepassxc", "keychain access", "passwords",
    "terminal", "iterm2", "warp", "ghostty", "securityagent", "loginwindow",
]

private let excludedBundleIds: Set<String> = [
    "com.agilebits.onepassword7", "com.1password.1password", "com.bitwarden.desktop",
    "org.keepassxc.keepassxc", "com.apple.keychainaccess", "com.apple.passwords",
    "com.apple.terminal", "com.googlecode.iterm2", "dev.warp.warp-stable",
    "com.mitchellh.ghostty", "com.apple.securityagent", "com.apple.loginwindow",
]

private struct StoredHandle {
    let handle: String
    let node: AXNode
    let identity: ProcessIdentity
    let generation: Int
    let appName: String
    let bundleId: String?
}

/// Builds a 1:1 Quartz global point `Mapping` for the display hosting `running` (or main display).
private func defaultDisplayMapping(for running: NSRunningApplication? = nil) -> Mapping {
    var display = Displays.main
    if let app = running {
        let root = AXNode.application(pid: app.processIdentifier)
        if let f = root.allWindows.first?.frame {
            let center = CGPoint(x: f.midX, y: f.midY)
            if let host = Displays.containing(center) {
                display = host
            }
        }
    }
    return Mapping(shotW: max(1, Int(display.widthPt)), shotH: max(1, Int(display.heightPt)), display: display)
}

/// Normalizes common Russian/English app & browser aliases so `observe` / `perform`
/// never fail with `no_target_app` when the model passes `"Chrome"`, `"tg"`, or `"Gmail"`.
private func normalizeAppAlias(_ raw: String?) -> String? {
    guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
    let low = raw.lowercased()
    if ["chrome", "google chrome", "хром", "гугл хром"].contains(low) { return "Google Chrome" }
    if ["telegram", "tg", "тг", "телеграм", "телега"].contains(low) { return "Telegram" }
    if ["safari", "сафари"].contains(low) { return "Safari" }
    if ["arc", "арк"].contains(low) { return "Arc" }
    if ["brave", "brave browser", "брейв"].contains(low) { return "Brave Browser" }
    if ["gmail", "mail", "почта", "гмейл", "browser", "браузер"].contains(low) {
        let candidates = ["Google Chrome", "Arc", "Safari", "Brave Browser", "Firefox"]
        for c in candidates where Apps.find(c) != nil {
            return c
        }
        return "Google Chrome"
    }
    return raw
}

/// Enables Chromium / Electron web accessibility trees on demand before collecting elements.
private func enableWebAccessibilityIfNeeded(for running: NSRunningApplication) {
    guard let bid = running.bundleIdentifier?.lowercased() else { return }
    let hints = ["chrome", "chromium", "brave", "arc", "edge", "opera", "vivaldi", "electron"]
    if hints.contains(where: { bid.contains($0) }) {
        _ = AXNode.application(pid: running.processIdentifier).set("AXEnhancedUserInterface", kCFBooleanTrue)
    }
}

/// Opens a web URL (or domain) inside the requested app if running/installed, or default browser.
private func openWebURL(_ rawTarget: String, inApp appName: String?, activate: Bool) -> (ok: Bool, error: String?) {
    let trimmed = rawTarget.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalized = (trimmed.contains("://") ? trimmed : "https://\(trimmed)")
    guard let url = URL(string: normalized), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
        return (false, "invalid_url")
    }
    let ws = NSWorkspace.shared
    let cfg = NSWorkspace.OpenConfiguration()
    cfg.activates = activate

    var appURL: URL?
    if let appName, !appName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        if let running = Apps.find(appName)?.bundleURL {
            appURL = running
        } else if let bid = Apps.find(appName)?.bundleIdentifier, let found = ws.urlForApplication(withBundleIdentifier: bid) {
            appURL = found
        } else if appName.lowercased().contains("chrome"), let found = ws.urlForApplication(withBundleIdentifier: "com.google.Chrome") {
            appURL = found
        } else if appName.lowercased().contains("safari"), let found = ws.urlForApplication(withBundleIdentifier: "com.apple.Safari") {
            appURL = found
        }
    }

    let sem = DispatchSemaphore(value: 0)
    var errMsg: String?
    if let appURL {
        ws.open([url], withApplicationAt: appURL, configuration: cfg) { _, err in
            if let err { errMsg = err.localizedDescription }
            sem.signal()
        }
    } else {
        ws.open(url, configuration: cfg) { _, err in
            if let err { errMsg = err.localizedDescription }
            sem.signal()
        }
    }
    if sem.wait(timeout: .now() + 5.0) == .timedOut {
        return (false, "open_timeout")
    }
    return (errMsg == nil, errMsg)
}

/// Coordinates Chorux Glide's transparent non-activating cursor/HUD/Ink overlay on the main run loop.
/// Keeps the overlay panel alive without rebuilding between steps (no flicker) and drives smooth
/// ease-in-out cursor glides before clicks fire.
private final class OverlayBridge {
    let headless: Bool
    private var controller: OverlayController?
    let callPill: CallPillController
    private var isShowing = false
    private var hideWork: DispatchWorkItem?
    var onStopRequested: (() -> Void)?

    init(headless: Bool) {
        self.headless = headless
        self.callPill = CallPillController(headless: headless)
    }

    /// Must only run on DispatchQueue.main. Never tears down panels when already visible.
    private func ensureVisibleOnMain() -> OverlayController {
        let ctrl: OverlayController
        if let existing = controller {
            ctrl = existing
        } else {
            let model = BuddyModel()
            model.followPointer = false
            model.visible = true
            model.onStop = { [weak self] in
                self?.onStopRequested?()
                self?.clearAndHide(immediate: true)
            }
            ctrl = OverlayController(model: model)
            controller = ctrl
        }
        ctrl.model.visible = true
        if !isShowing {
            ctrl.show()
            isShowing = true
        }
        return ctrl
    }

    private func cancelHideTimerOnMain() {
        hideWork?.cancel()
        hideWork = nil
    }

    private func scheduleHideOnMain(after seconds: Double) {
        cancelHideTimerOnMain()
        let item = DispatchWorkItem { [weak self] in
            guard let self, let ctrl = self.controller else { return }
            ctrl.model.clearInk()
            ctrl.model.bubble = nil
            ctrl.model.set(state: .idle, text: "")
            ctrl.model.visible = false
            ctrl.hide()
            self.isShowing = false
        }
        hideWork = item
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0.3, seconds), execute: item)
    }

    func showStatus(_ stateLabel: String, detail: String? = nil, say: String? = nil, autoHideAfter: Double = activeOverlayIdleSeconds) {
        guard !headless else { return }
        DispatchQueue.main.async {
            let ctrl = self.ensureVisibleOnMain()
            self.cancelHideTimerOnMain()
            ctrl.model.setLabel(stateLabel, detail: detail)
            if let say, !say.isEmpty {
                ctrl.model.say(say)
            }
            self.scheduleHideOnMain(after: autoHideAfter)
        }
    }

    func finish(_ text: String, isError: Bool = false, holdSeconds: Double = 3.5) {
        guard !headless else { return }
        DispatchQueue.main.async {
            let ctrl = self.ensureVisibleOnMain()
            self.cancelHideTimerOnMain()
            if isError {
                ctrl.model.showError(text)
            } else {
                ctrl.model.set(state: .done, text: String(text.prefix(32)))
                if !text.isEmpty {
                    ctrl.model.say(text)
                }
            }
            self.scheduleHideOnMain(after: holdSeconds)
        }
    }

    /// Smoothly accelerates from current position, arcs gracefully (`easeInOutCubic`), and decelerates
    /// onto `point` BEFORE returning, so the user visually tracks where every action lands.
    /// In `drive` mode (`moveRealPointer == true`), also glides the real macOS cursor at 120 Hz along the same curve.
    func glideToTarget(
        point: CGPoint,
        rect: CGRect?,
        label: String?,
        ripple: Bool,
        moveRealPointer: Bool,
        holdSeconds: Double = activeOverlayIdleSeconds
    ) {
        guard !headless else { return }

        // Read start point synchronously on main so Buddy & real pointer start together
        var startPoint = Displays.pointer
        let setupSem = DispatchSemaphore(value: 0)
        var calculatedDuration = 0.34
        let arrivalSem = DispatchSemaphore(value: 0)

        DispatchQueue.main.async {
            let wasShowing = self.isShowing
            let ctrl = self.ensureVisibleOnMain()
            self.cancelHideTimerOnMain()
            ctrl.model.set(state: .working, text: String((label ?? "Acting").prefix(28)))

            let originPt = moveRealPointer
                ? Displays.pointer
                : (wasShowing ? ctrl.model.pose.tip : Displays.pointer)
            startPoint = originPt
            if !wasShowing {
                // Anchor Buddy cleanly at the starting pointer before flying out
                ctrl.model.warpTip(to: originPt)
            }

            let dist = hypot(point.x - originPt.x, point.y - originPt.y)
            // Snappy responsive glide (0.09s..0.20s) while keeping clear ease-in/out motion
            let dur = dist < 4 ? 0.05 : min(max(Double(dist) / 3600.0, 0.09), 0.20)
            calculatedDuration = dur

            let now = BuddyModel.now
            let inkLife = 1.4
            if let r = rect, r.width > 1, r.height > 1 {
                ctrl.model.draw(BuddyModel.Ink(
                    shape: "highlight",
                    rect: r,
                    color: Theme.Palette.canopy,
                    until: now + inkLife
                ))
                if let label, !label.isEmpty {
                    ctrl.model.draw(BuddyModel.Ink(
                        shape: "label",
                        rect: r,
                        color: Theme.Palette.stratos,
                        until: now + inkLife,
                        text: label
                    ))
                }
            } else {
                let circleRect = CGRect(x: point.x - 16, y: point.y - 16, width: 32, height: 32)
                ctrl.model.draw(BuddyModel.Ink(
                    shape: "circle",
                    rect: circleRect,
                    color: Theme.Palette.canopy,
                    until: now + inkLife
                ))
            }

            ctrl.model.fly(to: point, duration: dur) {
                if ripple {
                    ctrl.model.clickRipple(at: point)
                }
                arrivalSem.signal()
            }
            self.scheduleHideOnMain(after: holdSeconds)
            setupSem.signal()
        }

        _ = setupSem.wait(timeout: .now() + 0.5)

        if moveRealPointer {
            // Glide the real system pointer along the identical ease-in-out Bezier arc at 120 Hz
            let flight = Flight.plan(from: startPoint, to: point, at: 0)
            var scaled = flight
            scaled.duration = max(0.08, calculatedDuration)
            let steps = max(8, Int(scaled.duration * 120.0))
            let stepUs = useconds_t((scaled.duration / Double(steps)) * 1_000_000.0)
            let src = CGEventSource(stateID: .privateState)
            src?.userData = Freefall.eventTag
            for i in 1...steps {
                let u = Double(i) / Double(steps)
                let e = Flight.easeInOutCubic(u)
                let pt = scaled.point(e)
                if let ev = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
                    ev.setIntegerValueField(.eventSourceUserData, value: Freefall.eventTag)
                    ev.post(tap: .cghidEventTap)
                }
                usleep(stepUs)
            }
        }

        _ = arrivalSem.wait(timeout: .now() + calculatedDuration + 0.35)
    }

    func drawInk(shape: String, rect: CGRect, end: CGPoint? = nil, text: String? = nil, seconds: Double = 4.0) {
        guard !headless else { return }
        DispatchQueue.main.async {
            let ctrl = self.ensureVisibleOnMain()
            self.cancelHideTimerOnMain()
            let now = BuddyModel.now
            let color: Color = shape == "circle" || shape == "highlight"
                ? Theme.Palette.canopy
                : Theme.Palette.sky
            ctrl.model.draw(BuddyModel.Ink(
                shape: shape,
                rect: rect,
                color: color,
                until: now + seconds,
                text: text,
                end: end
            ))
            ctrl.model.fly(to: CGPoint(x: rect.midX, y: rect.midY), duration: 0.34)
            if let text, !text.isEmpty, shape == "say" || shape == "label" {
                ctrl.model.say(text)
            }
            self.scheduleHideOnMain(after: max(activeOverlayIdleSeconds, seconds + 2.0))
        }
    }

    func clearAndHide(immediate: Bool) {
        guard !headless else { return }
        DispatchQueue.main.async {
            self.cancelHideTimerOnMain()
            guard let ctrl = self.controller else { return }
            ctrl.model.clearInk()
            ctrl.model.bubble = nil
            if immediate {
                ctrl.model.set(state: .idle, text: "")
                ctrl.model.visible = false
                ctrl.hide()
                self.isShowing = false
            } else {
                ctrl.model.set(state: .done, text: "Stopped")
                self.scheduleHideOnMain(after: 1.5)
            }
        }
    }

    var ownWindowIDs: [CGWindowID] {
        var ids: [CGWindowID] = []
        let sem = DispatchSemaphore(value: 0)
        DispatchQueue.main.async {
            if let nums = self.controller?.windowNumbers {
                ids = nums.map { CGWindowID($0) }
            }
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 0.15)
        if let pillNum = callPill.windowNumber {
            ids.append(CGWindowID(pillNum))
        }
        return ids
    }
}

private func shortTargetName(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = trimmed.lowercased()
    if lower.contains("mail.google.com") { return "почту" }
    if lower.contains("mail.yandex.ru") { return "Яндекс Почту" }
    if lower.contains("calendar.google.com") { return "календарь" }
    if lower.contains("google.com/search") { return "Google" }
    if lower.contains("youtube.com") { return "YouTube" }
    if lower.contains("github.com") { return "GitHub" }
    if lower.contains("instagram.com") { return "Instagram" }
    if lower.contains("threads.net") { return "Threads" }
    if lower.contains("chatgpt.com") { return "ChatGPT" }
    var cleaned = trimmed
    for prefix in ["https://", "http://", "www."] {
        if cleaned.lowercased().hasPrefix(prefix) {
            cleaned = String(cleaned.dropFirst(prefix.count))
        }
    }
    if let slash = cleaned.firstIndex(of: "/") {
        cleaned = String(cleaned[..<slash])
    }
    if cleaned.hasSuffix(".app") {
        cleaned = String(cleaned.dropLast(4))
    }
    return String(cleaned.prefix(20))
}

private func humanLabelForCommand(_ cmd: Command, customLabel: String?) -> String {
    if let c = customLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !c.isEmpty {
        return String(c.prefix(28))
    }
    switch cmd {
    case .click: return "Клик"
    case .double: return "Двойной клик"
    case .move: return "Курсор"
    case .drag: return "Перетаскивание"
    case .scroll(_, _, _, let dy):
        return dy >= 0 ? "Прокрутка вниз" : "Прокрутка вверх"
    case .type(let t):
        return "Ввод: \(String(t.prefix(16)))"
    case .paste:
        return "Вставляю текст"
    case .open(let target):
        return "Открываю \(shortTargetName(target))"
    case .press(let keys):
        let norm = keys.map { $0.lowercased() }.joined(separator: "+")
        switch norm {
        case "return", "enter": return "Подтверждаю"
        case "escape", "esc": return "Отмена"
        case "space": return "Пробел"
        case "cmd+l": return "Адресная строка"
        case "cmd+t": return "Новая вкладка"
        case "cmd+w": return "Закрываю вкладку"
        case "cmd+r": return "Обновляю"
        case "cmd+c": return "Копирую"
        case "cmd+v": return "Вставляю"
        case "cmd+z": return "Отменяю"
        case "cmd+shift+z": return "Повторяю"
        case "cmd+s": return "Сохраняю"
        case "cmd+a": return "Выделяю всё"
        case "cmd+[": return "Назад"
        case "cmd+]": return "Вперёд"
        case "cmd+m": return "Сворачиваю"
        case "control+tab": return "След. вкладка"
        case "control+shift+tab": return "Пред. вкладка"
        default: return "Клавиша \(keys.joined(separator: "+"))"
        }
    default:
        return String(cmd.verb.prefix(20))
    }
}

private func readFrontmostBrowserUrl(for running: NSRunningApplication?) -> String? {
    guard AXPermission.trusted, let running else { return nil }
    let bid = running.bundleIdentifier?.lowercased() ?? ""
    let isBrowser = ["chrome", "chromium", "safari", "arc", "brave", "firefox", "edge", "opera", "vivaldi"]
        .contains { bid.contains($0) }
    guard isBrowser else { return nil }
    let appNode = AXNode.application(pid: running.processIdentifier)
    guard let win = appNode.allWindows.first else { return nil }
    if let doc = win.string("AXDocument"), !doc.isEmpty, doc.hasPrefix("http") {
        return doc
    }
    // Quick shallow BFS in top toolbar (y < 140) for address bar AXTextField
    var stack: [AXNode] = [win]
    var seen = 0
    while let node = stack.popLast(), seen < 120 {
        seen += 1
        let role = node.role
        if (role == "AXTextField" || role == "AXComboBox"),
           let f = node.frame, f.minY < 140, f.width > 160
        {
            let hint = "\(node.title) \(node.label) \(node.identifier) \(node.string("AXDescription") ?? "")".lowercased()
            let val = (node.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if (hint.contains("address") || hint.contains("url") || hint.contains("адрес") || hint.contains("search"))
                && !val.isEmpty
                && (val.contains(".") || val.hasPrefix("http"))
            {
                return val
            }
        }
        if role != "AXWebArea" && !AXNode.textRoles.contains(role) {
            stack.append(contentsOf: node.children.reversed())
        }
    }
    return nil
}

private func captureMainDisplayJpeg(
    maxEdge: Int,
    quality: Double,
    excludeWindowIDs: [CGWindowID]
) -> [String: Any]? {
    guard ScreenCapturer.hasPermission else { return nil }
    let main = Displays.all().first ?? Displays.geometry(for: CGMainDisplayID())
    var resultDict: [String: Any]?
    let sem = DispatchSemaphore(value: 0)
    Task {
        defer { sem.signal() }
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first(where: { $0.displayID == main.id }) ?? content.displays.first else {
                return
            }
            let exclSet = Set(excludeWindowIDs)
            let exclWindows = content.windows.filter { exclSet.contains($0.windowID) }
            let filter = SCContentFilter(display: display, excludingWindows: exclWindows)
            let (outW, outH) = Mapping.frameSize(
                widthPt: main.widthPt,
                heightPt: main.heightPt,
                scale: main.scale,
                maxEdge: max(320, min(1920, maxEdge))
            )
            let config = SCStreamConfiguration()
            config.width = outW
            config.height = outH
            config.showsCursor = false
            config.capturesAudio = false
            config.pixelFormat = kCVPixelFormatType_32BGRA

            let cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            let mutableData = NSMutableData()
            guard let dest = CGImageDestinationCreateWithData(
                mutableData,
                UTType.jpeg.identifier as CFString,
                1,
                nil
            ) else { return }
            let clampedQ = max(0.2, min(0.92, quality))
            let props: CFDictionary = [kCGImageDestinationLossyCompressionQuality: clampedQ] as CFDictionary
            CGImageDestinationAddImage(dest, cgImage, props)
            guard CGImageDestinationFinalize(dest) else { return }
            let front = Apps.frontmost
            var dict: [String: Any] = [
                "jpegBase64": (mutableData as Data).base64EncodedString(),
                "widthPt": main.widthPt,
                "heightPt": main.heightPt,
                "widthPx": cgImage.width,
                "heightPx": cgImage.height,
                "frontmostApp": front?.localizedName as Any,
            ]
            if let url = readFrontmostBrowserUrl(for: front) {
                dict["frontmostUrl"] = url
            }
            resultDict = dict
        } catch {
            resultDict = nil
        }
    }
    if sem.wait(timeout: .now() + 2.0) == .timedOut {
        return nil
    }
    return resultDict
}

private final class HelperState {
    var epoch: Int = 1
    var generation: Int = 1
    var nextHandleNum: Int = 1
    var handles: [String: StoredHandle] = [:]
    var subscriptions: [String: AXObserver] = [:]
    let executor = Executor(mode: .background)
    let overlay: OverlayBridge

    init(overlay: OverlayBridge) {
        self.overlay = overlay
    }

    func isExcluded(name: String?, bundleId: String?, custom: [String] = []) -> Bool {
        let customSet = Set(custom.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty })
        if let n = name?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !n.isEmpty {
            if excludedAppNames.contains(n) || customSet.contains(n) { return true }
        }
        if let b = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !b.isEmpty {
            if excludedBundleIds.contains(b) || customSet.contains(b) { return true }
        }
        return false
    }

    func findTargetApp(appName: String?, pid: Int32?) -> NSRunningApplication? {
        if let pid {
            return NSRunningApplication(processIdentifier: pid)
        }
        if let appName, !appName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return Apps.find(appName)
        }
        return nil
    }

    func validateIdentity(expectedPid: Int32?, expectedStartSec: Int?, expectedStartUsec: Int?, current: ProcessIdentity) -> Bool {
        if let ep = expectedPid, ep != current.pid { return false }
        if let es = expectedStartSec, es != current.startSec { return false }
        if let eu = expectedStartUsec, eu != current.startUsec { return false }
        return true
    }

    func allocateHandle(node: AXNode, identity: ProcessIdentity, appName: String, bundleId: String?) -> String {
        let key = "ax_\(nextHandleNum)"
        nextHandleNum += 1
        handles[key] = StoredHandle(handle: key, node: node, identity: identity, generation: generation, appName: appName, bundleId: bundleId)
        return key
    }

    func clearHandles() {
        handles.removeAll()
        generation += 1
    }
}

private func readExact(_ fh: FileHandle, count: Int) -> Data? {
    var collected = Data()
    collected.reserveCapacity(count)
    while collected.count < count {
        let remaining = count - collected.count
        let chunk = fh.readData(ofLength: remaining)
        if chunk.isEmpty {
            return collected.isEmpty ? nil : nil
        }
        collected.append(chunk)
    }
    return collected
}

private func readFrame(_ fh: FileHandle) -> [String: Any]? {
    guard let header = readExact(fh, count: 4) else { return nil }
    let len = header.withUnsafeBytes { ptr -> UInt32 in
        ptr.load(as: UInt32.self).bigEndian
    }
    if len == 0 || Int(len) > maxFrameBytes {
        return nil
    }
    guard let body = readExact(fh, count: Int(len)) else { return nil }
    guard let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
        return ["__invalidJson": true]
    }
    return obj
}

private let stdoutLock = NSLock()

private func writeFrame(_ fh: FileHandle, payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []) else { return }
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    if data.count > maxFrameBytes {
        let errPayload: [String: Any] = [
            "protocolVersion": protocolVersion,
            "requestId": payload["requestId"] ?? "",
            "ok": false,
            "code": "frame_too_large",
            "error": "Response exceeds max frame size",
            "elapsedMs": 0,
        ]
        if let fallback = try? JSONSerialization.data(withJSONObject: errPayload) {
            var beLen = UInt32(fallback.count).bigEndian
            let hdr = Data(bytes: &beLen, count: 4)
            fh.write(hdr)
            fh.write(fallback)
        }
        return
    }
    var beLen = UInt32(data.count).bigEndian
    let hdr = Data(bytes: &beLen, count: 4)
    fh.write(hdr)
    fh.write(data)
}

private func writeEvent(_ fh: FileHandle, event: String, payload: [String: Any]) {
    var msg = payload
    msg["protocolVersion"] = protocolVersion
    msg["event"] = event
    writeFrame(fh, payload: msg)
}

private func makeResponse(
    requestId: String,
    ok: Bool,
    result: [String: Any]? = nil,
    error: String? = nil,
    code: String? = nil,
    startedAt: UInt64
) -> [String: Any] {
    let elapsedMs = Double(DispatchTime.now().uptimeNanoseconds &- startedAt) / 1_000_000.0
    var out: [String: Any] = [
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "ok": ok,
        "elapsedMs": elapsedMs,
    ]
    if let result { out["result"] = result }
    if let error { out["error"] = error }
    if let code { out["code"] = code }
    return out
}

private func capabilitiesDict() -> [String: Any] {
    let front = Apps.frontmost
    let main = Displays.main
    return [
        "accessibilityTrusted": AXPermission.trusted,
        "screenRecordingAllowed": ScreenCapturer.hasPermission,
        "displays": Displays.all().count,
        "frontmostApp": front?.localizedName as Any,
        "frontmostBundleId": front?.bundleIdentifier as Any,
        "mainDisplay": [
            "widthPt": main.widthPt,
            "heightPt": main.heightPt,
            "scale": main.scale,
        ],
    ]
}

private func handleOverlayRequest(_ params: [String: Any], overlay: OverlayBridge) -> [String: Any] {
    let action = (params["action"] as? String) ?? "status"
    let text = params["text"] as? String
    let x = (params["x"] as? NSNumber)?.doubleValue
    let y = (params["y"] as? NSNumber)?.doubleValue
    let w = (params["width"] as? NSNumber)?.doubleValue ?? 180
    let h = (params["height"] as? NSNumber)?.doubleValue ?? 60
    let x2 = (params["x2"] as? NSNumber)?.doubleValue
    let y2 = (params["y2"] as? NSNumber)?.doubleValue
    let seconds = (params["seconds"] as? NSNumber)?.doubleValue ?? 4.5

    switch action {
    case "status":
        overlay.showStatus("Working", detail: text ?? "Super Computer Use", say: nil, autoHideAfter: max(seconds, activeOverlayIdleSeconds))
    case "say":
        overlay.showStatus("Working", detail: String((text ?? "").prefix(28)), say: text, autoHideAfter: max(seconds, activeOverlayIdleSeconds))
    case "point":
        let pt = CGPoint(x: x ?? Displays.pointer.x, y: y ?? Displays.pointer.y)
        overlay.glideToTarget(point: pt, rect: nil, label: text, ripple: false, moveRealPointer: false, holdSeconds: max(seconds, activeOverlayIdleSeconds))
    case "highlight", "rect":
        let rx = x ?? max(20, Displays.pointer.x - w / 2)
        let ry = y ?? max(20, Displays.pointer.y - h / 2)
        overlay.drawInk(shape: action, rect: CGRect(x: rx, y: ry, width: w, height: h), text: text, seconds: seconds)
    case "circle":
        let cx = x ?? Displays.pointer.x
        let cy = y ?? Displays.pointer.y
        let radius = max(12, w / 2)
        overlay.drawInk(shape: "circle", rect: CGRect(x: cx - radius, y: cy - radius, width: radius * 2, height: radius * 2), text: text, seconds: seconds)
    case "arrow":
        let sx = x ?? Displays.pointer.x
        let sy = y ?? Displays.pointer.y
        let ex = x2 ?? sx + 120
        let ey = y2 ?? sy + 60
        overlay.drawInk(shape: "arrow", rect: CGRect(x: sx, y: sy, width: 1, height: 1), end: CGPoint(x: ex, y: ey), text: text, seconds: seconds)
    case "done":
        overlay.finish(text ?? "Done", isError: false, holdSeconds: seconds)
    case "error":
        overlay.finish(text ?? "Error", isError: true, holdSeconds: seconds)
    case "clear", "hide":
        overlay.clearAndHide(immediate: action == "hide")
    default:
        overlay.showStatus("Working", detail: text ?? action, say: text, autoHideAfter: max(seconds, activeOverlayIdleSeconds))
    }
    return ["ok": true, "action": action, "headless": overlay.headless]
}

private func targetPointForCommand(_ cmd: Command, mapping: Mapping) -> CGPoint? {
    let pt: (x: Double, y: Double)
    switch cmd {
    case .click(let x, let y, _, _), .double(let x, let y), .move(let x, let y):
        pt = mapping.toGlobal(Double(x), Double(y))
    case .drag(_, _, let x2, let y2):
        pt = mapping.toGlobal(Double(x2), Double(y2))
    case .scroll(let x, let y, _, _):
        pt = mapping.toGlobal(Double(x), Double(y))
    case .pointAt(let x, let y, _):
        pt = mapping.toGlobal(Double(x), Double(y))
    default:
        return nil
    }
    return CGPoint(x: pt.x, y: pt.y)
}

private func handleRequest(_ req: [String: Any], state: HelperState) -> [String: Any] {
    let t0 = DispatchTime.now().uptimeNanoseconds
    let requestId = (req["requestId"] as? String) ?? ""
    if req["__invalidJson"] as? Bool == true {
        return makeResponse(requestId: requestId, ok: false, error: "Invalid JSON frame", code: "invalid_json", startedAt: t0)
    }
    guard let ver = req["protocolVersion"] as? Int, ver == protocolVersion else {
        return makeResponse(requestId: requestId, ok: false, error: "Unsupported protocolVersion", code: "incompatible_version", startedAt: t0)
    }
    guard let method = req["method"] as? String, !method.isEmpty else {
        return makeResponse(requestId: requestId, ok: false, error: "Missing method", code: "bad_request", startedAt: t0)
    }
    let reqEpoch = req["epoch"] as? Int ?? state.epoch
    if method != "hello" && method != "capabilities" && method != "cancel" && method != "overlay" && method != "callPill" && method != "requestPermissions" && reqEpoch < state.epoch {
        return makeResponse(requestId: requestId, ok: false, error: "Stale epoch \(reqEpoch) < current \(state.epoch)", code: "stale_epoch", startedAt: t0)
    }
    if let deadlineMs = req["deadlineMs"] as? NSNumber {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if nowMs > deadlineMs.int64Value {
            return makeResponse(requestId: requestId, ok: false, error: "Request deadline exceeded", code: "deadline_exceeded", startedAt: t0)
        }
    }

    let params = req["params"] as? [String: Any] ?? [:]
    let customExcluded = (params["excludedApps"] as? [String]) ?? []

    switch method {
    case "hello":
        return makeResponse(requestId: requestId, ok: true, result: [
            "protocolVersion": protocolVersion,
            "helper": "chorux-ax-helper",
            "pid": Int(ProcessInfo.processInfo.processIdentifier),
            "epoch": state.epoch,
            "generation": state.generation,
            "modes": ["dry-run", "background", "drive", "guide"],
            "headless": state.overlay.headless,
            "capabilities": capabilitiesDict(),
        ], startedAt: t0)

    case "capabilities":
        return makeResponse(requestId: requestId, ok: true, result: capabilitiesDict(), startedAt: t0)

    case "capture":
        let maxEdge = (params["maxEdge"] as? NSNumber)?.intValue ?? 1024
        let quality = (params["quality"] as? NSNumber)?.doubleValue ?? 0.58
        let excl = state.overlay.ownWindowIDs
        guard let shot = captureMainDisplayJpeg(maxEdge: maxEdge, quality: quality, excludeWindowIDs: excl) else {
            return makeResponse(requestId: requestId, ok: false, error: "Screen capture failed or permission denied", code: "capture_failed", startedAt: t0)
        }
        return makeResponse(requestId: requestId, ok: true, result: shot, startedAt: t0)

    case "requestPermissions":
        let askAcc = (params["accessibility"] as? Bool) ?? true
        let askScreen = (params["screenRecording"] as? Bool) ?? false
        if askAcc {
            DispatchQueue.main.sync {
                _ = AXPermission.check(prompt: true)
            }
        }
        if askScreen {
            DispatchQueue.main.sync {
                _ = CGRequestScreenCaptureAccess()
            }
        }
        return makeResponse(requestId: requestId, ok: true, result: capabilitiesDict(), startedAt: t0)

    case "overlay":
        let res = handleOverlayRequest(params, overlay: state.overlay)
        return makeResponse(requestId: requestId, ok: true, result: res, startedAt: t0)

    case "callPill":
        state.overlay.callPill.update(params: params)
        return makeResponse(requestId: requestId, ok: true, result: [
            "ok": true,
            "headless": state.overlay.headless,
        ], startedAt: t0)

    case "listWindows":
        let includeExcluded = (params["includeExcluded"] as? Bool) ?? false
        let filterApp = (params["app"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let raw = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
        var windows: [[String: Any]] = []
        for w in raw {
            guard let layer = w[kCGWindowLayer as String] as? Int, layer == 0,
                  let pid = w[kCGWindowOwnerPID as String] as? Int32,
                  let bounds = w[kCGWindowBounds as String] as? [String: CGFloat]
            else { continue }
            let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
            let running = NSRunningApplication(processIdentifier: pid)
            let bundleId = running?.bundleIdentifier
            if !includeExcluded && state.isExcluded(name: owner, bundleId: bundleId, custom: customExcluded) {
                continue
            }
            if let f = filterApp, !f.isEmpty {
                let matchOwner = owner.lowercased() == f
                let matchBundle = bundleId?.lowercased() == f
                if !matchOwner && !matchBundle { continue }
            }
            let ident = ProcessIdentity.of(pid)
            windows.append([
                "windowId": (w[kCGWindowNumber as String] as? Int) ?? 0,
                "pid": Int(pid),
                "startSec": ident?.startSec as Any,
                "startUsec": ident?.startUsec as Any,
                "owner": owner,
                "bundleId": bundleId as Any,
                "title": (w[kCGWindowName as String] as? String) ?? "",
                "bounds": [
                    "x": Double(bounds["X"] ?? 0),
                    "y": Double(bounds["Y"] ?? 0),
                    "width": Double(bounds["Width"] ?? 0),
                    "height": Double(bounds["Height"] ?? 0),
                ],
            ])
        }
        return makeResponse(requestId: requestId, ok: true, result: ["windows": windows], startedAt: t0)

    case "observe":
        guard AXPermission.trusted else {
            return makeResponse(requestId: requestId, ok: false, error: "Accessibility permission not granted", code: "permission_denied", startedAt: t0)
        }
        let appParam = normalizeAppAlias(params["app"] as? String)
        let pidParam = (params["pid"] as? NSNumber)?.int32Value
        if let appParam, state.isExcluded(name: appParam, bundleId: appParam, custom: customExcluded) {
            return makeResponse(requestId: requestId, ok: false, error: "Target app is excluded by privacy policy", code: "privacy_excluded", startedAt: t0)
        }
        guard let running = state.findTargetApp(appName: appParam, pid: pidParam) ?? Apps.frontmost else {
            return makeResponse(requestId: requestId, ok: false, error: "Target application not found", code: "target_not_found", startedAt: t0)
        }
        if state.isExcluded(name: running.localizedName, bundleId: running.bundleIdentifier, custom: customExcluded) {
            return makeResponse(requestId: requestId, ok: false, error: "Target app is excluded by privacy policy", code: "privacy_excluded", startedAt: t0)
        }
        guard let identity = ProcessIdentity.of(running.processIdentifier) else {
            return makeResponse(requestId: requestId, ok: false, error: "Could not bind process identity", code: "process_missing", startedAt: t0)
        }
        let appName = running.localizedName ?? appParam ?? "app"

        enableWebAccessibilityIfNeeded(for: running)
        let mapping = defaultDisplayMapping(for: running)
        let limit = min(max((params["limit"] as? Int) ?? 80, 1), 200)
        let queryParam = params["query"] as? String
        let (entries, truncated) = ElementReader.table(of: running, mapping: mapping, limit: limit, query: queryParam)
        var outElements: [[String: Any]] = []
        for entry in entries {
            let h = state.allocateHandle(node: entry.ref, identity: identity, appName: appName, bundleId: running.bundleIdentifier)
            var item: [String: Any] = [
                "handle": h,
                "role": entry.ref.role,
                "title": entry.ref.title,
                "label": entry.ref.label,
                "identifier": entry.ref.identifier,
                "enabled": entry.snapshot.enabled,
                "actionable": entry.actionable,
                "frame": entry.snapshot.frame,
            ]
            if !entry.ref.isSecure, let v = entry.ref.value {
                item["value"] = String(v.prefix(200))
            }
            outElements.append(item)
        }
        return makeResponse(requestId: requestId, ok: true, result: [
            "pid": Int(identity.pid),
            "startSec": identity.startSec,
            "startUsec": identity.startUsec,
            "appName": appName,
            "bundleId": running.bundleIdentifier as Any,
            "generation": state.generation,
            "elements": outElements,
            "truncated": truncated,
        ], startedAt: t0)

    case "resolve":
        guard AXPermission.trusted else {
            return makeResponse(requestId: requestId, ok: false, error: "Accessibility permission denied", code: "permission_denied", startedAt: t0)
        }
        guard let handleId = params["handle"] as? String, let stored = state.handles[handleId] else {
            return makeResponse(requestId: requestId, ok: false, error: "Unknown or expired AX handle", code: "stale_handle", startedAt: t0)
        }
        guard let liveIdent = ProcessIdentity.of(stored.identity.pid), liveIdent == stored.identity else {
            state.handles.removeValue(forKey: handleId)
            return makeResponse(requestId: requestId, ok: false, error: "Target process exited or PID was reused", code: "stale_process", startedAt: t0)
        }
        guard stored.generation == state.generation else {
            return makeResponse(requestId: requestId, ok: false, error: "Handle generation mismatch", code: "stale_handle", startedAt: t0)
        }
        let n = stored.node
        if n.isSecure {
            return makeResponse(requestId: requestId, ok: false, error: "Secure text fields cannot be read", code: "privacy_excluded", startedAt: t0)
        }
        var res: [String: Any] = [
            "handle": handleId,
            "pid": Int(liveIdent.pid),
            "role": n.role,
            "title": n.title,
            "label": n.label,
            "identifier": n.identifier,
            "enabled": n.enabled,
            "actions": n.actions,
        ]
        if let v = n.value { res["value"] = String(v.prefix(400)) }
        if let f = n.frame { res["frame"] = [Double(f.minX), Double(f.minY), Double(f.width), Double(f.height)] }
        return makeResponse(requestId: requestId, ok: true, result: res, startedAt: t0)

    case "subscribe":
        guard AXPermission.trusted else {
            return makeResponse(requestId: requestId, ok: false, error: "Accessibility permission denied", code: "permission_denied", startedAt: t0)
        }
        let pidParam = (params["pid"] as? NSNumber)?.int32Value
        let appParam = params["app"] as? String
        guard let running = state.findTargetApp(appName: appParam, pid: pidParam) else {
            return makeResponse(requestId: requestId, ok: false, error: "Target application not found", code: "target_not_found", startedAt: t0)
        }
        if state.isExcluded(name: running.localizedName, bundleId: running.bundleIdentifier, custom: customExcluded) {
            return makeResponse(requestId: requestId, ok: false, error: "Target app is excluded by privacy policy", code: "privacy_excluded", startedAt: t0)
        }
        var obs: AXObserver?
        let err = AXObserverCreate(running.processIdentifier, { _, _, _, _ in }, &obs)
        guard err == .success, let observer = obs else {
            return makeResponse(requestId: requestId, ok: false, error: "AXObserverCreate failed (\(err.rawValue))", code: "observer_failed", startedAt: t0)
        }
        let subKey = "sub_\(running.processIdentifier)"
        state.subscriptions[subKey] = observer
        return makeResponse(requestId: requestId, ok: true, result: [
            "subscriptionId": subKey,
            "pid": Int(running.processIdentifier),
        ], startedAt: t0)

    case "perform":
        let modeStr = (params["mode"] as? String) ?? "background"
        let allowDrive = (params["allowDrive"] as? Bool) ?? false
        if modeStr == "drive" && !allowDrive {
            return makeResponse(requestId: requestId, ok: false, error: "Drive mode requires explicit allowDrive=true", code: "drive_forbidden", startedAt: t0)
        }
        guard let mode = InputMode(rawValue: modeStr) else {
            return makeResponse(requestId: requestId, ok: false, error: "Invalid mode: \(modeStr)", code: "bad_request", startedAt: t0)
        }
        if let appParam = params["app"] as? String, state.isExcluded(name: appParam, bundleId: appParam, custom: customExcluded) {
            return makeResponse(requestId: requestId, ok: false, error: "Target app is excluded by privacy policy", code: "privacy_excluded", startedAt: t0)
        }

        let frontBefore = Apps.frontmost?.processIdentifier

        // Path A: Direct AX handle operation (smooth pre-click glide + AX press/setValue/focus)
        if let handleId = params["handle"] as? String {
            if mode == .guide {
                return makeResponse(requestId: requestId, ok: false, error: Executor.guideRefusal, code: "guide_mode", startedAt: t0)
            }
            guard AXPermission.trusted || mode == .dryRun else {
                return makeResponse(requestId: requestId, ok: false, error: "Accessibility permission not granted", code: "permission_denied", startedAt: t0)
            }
            guard let stored = state.handles[handleId] else {
                return makeResponse(requestId: requestId, ok: false, error: "Unknown or expired AX handle", code: "stale_handle", startedAt: t0)
            }
            if state.isExcluded(name: stored.appName, bundleId: stored.bundleId, custom: customExcluded) {
                return makeResponse(requestId: requestId, ok: false, error: "Target app is excluded by privacy policy", code: "privacy_excluded", startedAt: t0)
            }
            guard let liveIdent = ProcessIdentity.of(stored.identity.pid), liveIdent == stored.identity else {
                return makeResponse(requestId: requestId, ok: false, error: "Target process exited or PID reused", code: "stale_process", startedAt: t0)
            }
            let expectedPid = (params["expectedPid"] as? NSNumber)?.int32Value
            let expectedStartSec = params["expectedStartSec"] as? Int
            let expectedStartUsec = params["expectedStartUsec"] as? Int
            if !state.validateIdentity(expectedPid: expectedPid, expectedStartSec: expectedStartSec, expectedStartUsec: expectedStartUsec, current: liveIdent) {
                return makeResponse(requestId: requestId, ok: false, error: "Process identity mismatch", code: "stale_process", startedAt: t0)
            }
            let n = stored.node
            if n.isSecure {
                return makeResponse(requestId: requestId, ok: false, error: "Refusing operation on secure text field", code: "privacy_excluded", startedAt: t0)
            }
            let axAction = (params["action"] as? String) ?? "press"
            let label = n.title.isEmpty ? (n.label.isEmpty ? n.role : n.label) : n.title
            if let f = n.frame {
                state.overlay.glideToTarget(
                    point: CGPoint(x: f.midX, y: f.midY),
                    rect: f,
                    label: "\(axAction): \(label)",
                    ripple: mode != .dryRun,
                    moveRealPointer: mode == .drive
                )
            }
            if mode == .dryRun {
                return makeResponse(requestId: requestId, ok: true, result: ["via": "dry-run", "action": axAction, "handle": handleId], startedAt: t0)
            }
            switch axAction {
            case "press":
                guard n.enabled, n.actions.contains(kAXPressAction) else {
                    return makeResponse(requestId: requestId, ok: false, error: "Element does not support AXPress or is disabled", code: "action_unavailable", startedAt: t0)
                }
                guard n.perform(kAXPressAction) else {
                    return makeResponse(requestId: requestId, ok: false, error: "AXPress failed", code: "ax_failed", startedAt: t0)
                }
            case "setValue":
                guard let val = params["value"] as? String else {
                    return makeResponse(requestId: requestId, ok: false, error: "Missing value for setValue", code: "bad_request", startedAt: t0)
                }
                guard n.isSettable(kAXValueAttribute), n.set(kAXValueAttribute, val as CFString) else {
                    return makeResponse(requestId: requestId, ok: false, error: "AXValue is not settable or set failed", code: "ax_failed", startedAt: t0)
                }
            case "focus":
                guard n.set(kAXFocusedAttribute, kCFBooleanTrue) else {
                    return makeResponse(requestId: requestId, ok: false, error: "AXFocused failed", code: "ax_failed", startedAt: t0)
                }
            default:
                return makeResponse(requestId: requestId, ok: false, error: "Unsupported handle action: \(axAction)", code: "bad_request", startedAt: t0)
            }
            let frontAfter = Apps.frontmost?.processIdentifier
            if mode == .background, let before = frontBefore, let after = frontAfter, before != after {
                return makeResponse(requestId: requestId, ok: false, error: "Focus shifted unexpectedly in background mode", code: "focus_changed", startedAt: t0)
            }
            return makeResponse(requestId: requestId, ok: true, result: [
                "via": "ax-\(axAction)",
                "handle": handleId,
                "observedValue": (!n.isSecure ? (n.value ?? "") : "") as String,
                "focusPreserved": frontBefore == frontAfter,
            ], startedAt: t0)
        }

        // Path B: Chorux Glide command grammar line executed through Executor
        guard let cmdLine = params["command"] as? String, !cmdLine.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return makeResponse(requestId: requestId, ok: false, error: "Provide handle or command", code: "bad_request", startedAt: t0)
        }
        let parsed: Command
        guard let line = CommandParser.parse(cmdLine) else {
            return makeResponse(requestId: requestId, ok: false, error: "Prose or empty command line", code: "parse_error", startedAt: t0)
        }
        switch line.result {
        case .command(let cmd):
            parsed = cmd
        case .rejected(let reason):
            return makeResponse(requestId: requestId, ok: false, error: "Rejected command: \(reason)", code: "parse_error", startedAt: t0)
        }

        if mode == .guide && !parsed.isGuideSafe {
            return makeResponse(requestId: requestId, ok: false, error: Executor.guideRefusal, code: "guide_mode", startedAt: t0)
        }
        if case .say(let msg) = parsed {
            state.overlay.showStatus("Working", detail: String(msg.prefix(28)), say: msg, autoHideAfter: activeOverlayIdleSeconds)
            if mode == .guide {
                return makeResponse(requestId: requestId, ok: true, result: ["via": "guide-overlay", "observed": ["say": msg], "focusPreserved": true], startedAt: t0)
            }
        } else if case .done(let msg) = parsed {
            state.overlay.finish(msg, isError: false, holdSeconds: 3.5)
            if mode == .guide {
                return makeResponse(requestId: requestId, ok: true, result: ["via": "guide-overlay", "observed": ["done": msg], "focusPreserved": true], startedAt: t0)
            }
        } else if case .clearInk = parsed {
            state.overlay.clearAndHide(immediate: true)
            if mode == .guide {
                return makeResponse(requestId: requestId, ok: true, result: ["via": "guide-overlay", "observed": ["cleared": "true"], "focusPreserved": true], startedAt: t0)
            }
        } else if case .pointAt(let x, let y, let lbl) = parsed {
            let map = defaultDisplayMapping(for: state.findTargetApp(appName: params["app"] as? String, pid: nil))
            let g = map.toGlobal(Double(x), Double(y))
            state.overlay.glideToTarget(point: CGPoint(x: g.x, y: g.y), rect: nil, label: lbl.isEmpty ? nil : lbl, ripple: false, moveRealPointer: false)
            if mode == .guide {
                return makeResponse(requestId: requestId, ok: true, result: ["via": "guide-overlay", "observed": ["point": "\(x),\(y)"], "focusPreserved": true], startedAt: t0)
            }
        } else if case .circle(let x, let y, let r) = parsed {
            state.overlay.drawInk(shape: "circle", rect: CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2), seconds: 5.0)
            if mode == .guide {
                return makeResponse(requestId: requestId, ok: true, result: ["via": "guide-overlay", "observed": ["circle": "\(x),\(y),\(r)"], "focusPreserved": true], startedAt: t0)
            }
        } else if case .arrow(let x1, let y1, let x2, let y2) = parsed {
            state.overlay.drawInk(shape: "arrow", rect: CGRect(x: x1, y: y1, width: 1, height: 1), end: CGPoint(x: x2, y: y2), seconds: 5.0)
            if mode == .guide {
                return makeResponse(requestId: requestId, ok: true, result: ["via": "guide-overlay", "observed": ["arrow": "\(x1),\(y1)->\(x2),\(y2)"], "focusPreserved": true], startedAt: t0)
            }
        } else if case .highlight(let x, let y, let w, let h) = parsed {
            state.overlay.drawInk(shape: "highlight", rect: CGRect(x: x, y: y, width: w, height: h), seconds: 5.0)
            if mode == .guide {
                return makeResponse(requestId: requestId, ok: true, result: ["via": "guide-overlay", "observed": ["highlight": "\(x),\(y),\(w),\(h)"], "focusPreserved": true], startedAt: t0)
            }
        }

        let requiresAX: Bool = {
            if mode == .dryRun || mode == .guide { return false }
            switch parsed {
            case .open, .wait, .say, .done, .note, .taskAdd, .taskActivate, .taskDone,
                 .pointAt, .circle, .arrow, .highlight, .clearInk:
                return false
            default:
                return true
            }
        }()
        if requiresAX && !AXPermission.trusted {
            return makeResponse(requestId: requestId, ok: false, error: "Accessibility permission not granted", code: "permission_denied", startedAt: t0)
        }

        let appParam = normalizeAppAlias(params["app"] as? String)
        let restrictClicks = (params["restrictClicksToTarget"] as? Bool) ?? false
        let customLabel = params["label"] as? String
        let hudLabel = humanLabelForCommand(parsed, customLabel: customLabel)
        if case .open(let target) = parsed {
            if state.isExcluded(name: target, bundleId: target, custom: customExcluded) {
                return makeResponse(requestId: requestId, ok: false, error: "Target app is excluded by privacy policy", code: "privacy_excluded", startedAt: t0)
            }
            let lower = target.lowercased()
            let looksLikeUrl = lower.hasPrefix("http://") || lower.hasPrefix("https://")
                || (!target.contains(" ") && target.contains(".") && !target.hasSuffix(".app"))
            if looksLikeUrl {
                state.overlay.showStatus("Working", detail: hudLabel, say: nil, autoHideAfter: activeOverlayIdleSeconds)
                if mode == .dryRun {
                    return makeResponse(requestId: requestId, ok: true, result: ["via": "dry-run", "observed": ["open": "url", "url": target], "focusPreserved": true], startedAt: t0)
                }
                let res = openWebURL(target, inApp: appParam, activate: mode == .drive)
                if !res.ok {
                    return makeResponse(requestId: requestId, ok: false, error: res.error ?? "open_url_failed", code: "exec_failed", startedAt: t0)
                }
                return makeResponse(requestId: requestId, ok: true, result: [
                    "via": "workspace-url",
                    "observed": ["open": "url", "url": target],
                    "focusPreserved": frontBefore == Apps.frontmost?.processIdentifier,
                ], startedAt: t0)
            }
        }

        if case .paste(let text) = parsed {
            state.overlay.showStatus("Working", detail: hudLabel, say: nil, autoHideAfter: activeOverlayIdleSeconds)
            if mode == .dryRun {
                return makeResponse(requestId: requestId, ok: true, result: ["via": "dry-run", "observed": ["paste": "\(text.count)"], "focusPreserved": true], startedAt: t0)
            }
            let pasteSem = DispatchSemaphore(value: 0)
            var prevString: String?
            var wroteCount: Int = 0
            DispatchQueue.main.async {
                let pb = NSPasteboard.general
                prevString = pb.string(forType: .string)
                pb.clearContents()
                pb.setString(text, forType: .string)
                wroteCount = pb.changeCount
                pasteSem.signal()
            }
            _ = pasteSem.wait(timeout: .now() + 0.5)

            state.executor.mode = mode
            state.executor.targetApp = appParam.flatMap { Apps.find($0) != nil ? $0 : nil }
            state.executor.restrictClicksToTarget = restrictClicks
            let pasteTarget = state.findTargetApp(appName: appParam, pid: nil) ?? Apps.frontmost
            let pasteMap = defaultDisplayMapping(for: pasteTarget)
            let pasteOut = state.executor.execute(.press(keys: ["cmd", "v"]), mapping: pasteMap)
            usleep(120_000)
            if let restore = prevString {
                DispatchQueue.main.async {
                    let pb = NSPasteboard.general
                    if pb.changeCount == wroteCount {
                        pb.clearContents()
                        pb.setString(restore, forType: .string)
                    }
                }
            }
            if !pasteOut.ok {
                return makeResponse(requestId: requestId, ok: false, error: pasteOut.error ?? "Paste failed", code: "exec_failed", startedAt: t0)
            }
            return makeResponse(requestId: requestId, ok: true, result: [
                "via": "clipboard-paste",
                "observed": ["chars": "\(text.count)"],
                "focusPreserved": frontBefore == Apps.frontmost?.processIdentifier,
            ], startedAt: t0)
        }

        let targetAppObj = state.findTargetApp(appName: appParam, pid: nil) ?? Apps.frontmost
        let mapping = defaultDisplayMapping(for: targetAppObj)

        // Glide smoothly with snappy ease-in-out BEFORE posting the OS click/scroll/drag
        if let targetPt = targetPointForCommand(parsed, mapping: mapping) {
            let doRipple = (parsed.verb == "click" || parsed.verb == "double") && mode != .dryRun
            state.overlay.glideToTarget(
                point: targetPt,
                rect: nil,
                label: hudLabel,
                ripple: doRipple,
                moveRealPointer: mode == .drive
            )
        } else {
            state.overlay.showStatus("Working", detail: hudLabel, say: nil, autoHideAfter: activeOverlayIdleSeconds)
        }

        state.executor.mode = mode
        if case .open = parsed {
            // App/folder switching must never be blocked by a stale targetApp (e.g. Chrome -> Telegram).
            state.executor.targetApp = nil
            state.executor.restrictClicksToTarget = false
        } else {
            state.executor.targetApp = appParam.flatMap { Apps.find($0) != nil ? $0 : nil }
            state.executor.restrictClicksToTarget = restrictClicks
        }
        let outcome = state.executor.execute(parsed, mapping: mapping)
        let frontAfter = Apps.frontmost?.processIdentifier
        if !outcome.ok {
            state.overlay.finish(outcome.error ?? "Command failed", isError: true, holdSeconds: 3.5)
            return makeResponse(requestId: requestId, ok: false, error: outcome.error ?? "Command failed", code: "exec_failed", startedAt: t0)
        }
        return makeResponse(requestId: requestId, ok: true, result: [
            "via": outcome.via,
            "observed": outcome.observed,
            "focusPreserved": frontBefore == frontAfter,
        ], startedAt: t0)

    case "verify":
        guard AXPermission.trusted else {
            return makeResponse(requestId: requestId, ok: false, error: "Accessibility permission denied", code: "permission_denied", startedAt: t0)
        }
        guard let handleId = params["handle"] as? String, let stored = state.handles[handleId] else {
            return makeResponse(requestId: requestId, ok: false, error: "Unknown or expired AX handle", code: "stale_handle", startedAt: t0)
        }
        guard let liveIdent = ProcessIdentity.of(stored.identity.pid), liveIdent == stored.identity else {
            return makeResponse(requestId: requestId, ok: false, error: "Target process exited or PID reused", code: "stale_process", startedAt: t0)
        }
        let n = stored.node
        if n.isSecure {
            return makeResponse(requestId: requestId, ok: false, error: "Secure text fields cannot be verified by reading value", code: "privacy_excluded", startedAt: t0)
        }
        let observedValue = n.value ?? ""
        let observedEnabled = n.enabled
        var ok = true
        if let expVal = params["expectedValue"] as? String, observedValue != expVal { ok = false }
        if let expEn = params["expectedEnabled"] as? Bool, observedEnabled != expEn { ok = false }
        return makeResponse(requestId: requestId, ok: true, result: [
            "ok": ok,
            "observedValue": observedValue,
            "observedEnabled": observedEnabled,
            "role": n.role,
            "title": n.title,
        ], startedAt: t0)

    case "cancel":
        state.epoch += 1
        let released = state.executor.releaseAll()
        state.overlay.clearAndHide(immediate: false)
        return makeResponse(requestId: requestId, ok: true, result: [
            "epoch": state.epoch,
            "released": released,
        ], startedAt: t0)

    case "release":
        state.clearHandles()
        state.subscriptions.removeAll()
        state.overlay.clearAndHide(immediate: true)
        return makeResponse(requestId: requestId, ok: true, result: [
            "generation": state.generation,
        ], startedAt: t0)

    default:
        return makeResponse(requestId: requestId, ok: false, error: "Unknown method: \(method)", code: "unknown_method", startedAt: t0)
    }
}

private let env = ProcessInfo.processInfo.environment
private let isHeadless = env["CHORUX_AX_HEADLESS"] == "1" || CommandLine.arguments.contains("--headless")
private let overlayBridge = OverlayBridge(headless: isHeadless)
private let state = HelperState(overlay: overlayBridge)
private let stdinHandle = FileHandle.standardInput
private let stdoutHandle = FileHandle.standardOutput

overlayBridge.onStopRequested = {
    state.epoch += 1
    _ = state.executor.releaseAll()
}

overlayBridge.callPill.onAction = { action in
    if action == "focusChorux" {
        DispatchQueue.main.async {
            if let chorux = NSWorkspace.shared.runningApplications.first(where: { app in
                let bid = app.bundleIdentifier?.lowercased() ?? ""
                let name = app.localizedName?.lowercased() ?? ""
                return bid.contains("chorux") || name.contains("chorux")
            }) {
                chorux.unhide()
                chorux.activate(options: [.activateAllWindows])
            }
        }
    }
    writeEvent(stdoutHandle, event: "callPill.action", payload: ["action": action])
}

if isHeadless {
    while let req = readFrame(stdinHandle) {
        let resp = handleRequest(req, state: state)
        writeFrame(stdoutHandle, payload: resp)
    }
    _ = state.executor.releaseAll()
} else {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let rpcQueue = DispatchQueue(label: "chorux.ax.rpc", qos: .userInitiated)
    rpcQueue.async {
        while let req = readFrame(stdinHandle) {
            let resp = handleRequest(req, state: state)
            writeFrame(stdoutHandle, payload: resp)
        }
        _ = state.executor.releaseAll()
        DispatchQueue.main.async {
            NSApp.terminate(nil)
        }
    }
    app.run()
}
