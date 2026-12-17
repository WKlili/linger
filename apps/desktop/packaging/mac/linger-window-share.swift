import AVFoundation
import AppKit
import ApplicationServices
import CoreGraphics
import CoreMedia
import Darwin
import Foundation
import IOKit.ps
import IOKit.pwr_mgt
import QuartzCore
import ScreenCaptureKit

// Multi-window macOS 14+ ScreenCaptureKit capture watcher.
//
// Reads JSON-line commands from stdin:
//   {"watch": 12345, "pid": 420, "app_name": "Notes", "bundle_id": "com.apple.Notes"}
//   {"watch": 12345}
//   {"activity": {"window_id": 12345, "kind": "click", "nx": 0.5, "ny": 0.5, "sx": 900, "sy": 600}}
//   {"paused": true}
//   {"pip_visible": true}
//   {"stop": 12345}
//   {"stop_app": {"pid": 420, "bundle_id": "com.apple.Notes"}}
//   {"stop_all": true}
//
// Emits JSON-line notifications to stdout:
//   {"stopped_by_user": 12345, "pid": 420, "bundle_id": "com.apple.Notes"}
//   {"stopped": 12345, "pid": 420, "bundle_id": "com.apple.Notes"}
//   {"pause_toggled": true, "paused": true, "window_id": 12345, "pid": 420}
//   {"window_activated_by_user": 12345, "pid": 420}
//
// Holding an SCStream per controlled window displays macOS's native multi-window
// ScreenCaptureKit indicator logo, popover previews, and native "Stop Sharing"
// control (delivering SCStreamError.userStopped / -3817) without drawing any
// custom floating border overlay.

private let userStoppedCode = -3817

private let stdoutLock = NSLock()

func emitJSON(_ payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          var line = String(data: data, encoding: .utf8) else {
        return
    }
    line.append("\n")
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    try? FileHandle.standardOutput.write(contentsOf: Data(line.utf8))
}

func activateWatchedPID(_ pid: Int) -> String {
    activateProcessPID(pid)
}

func getAXWindowID(_ element: AXUIElement, _ out: UnsafeMutablePointer<CGWindowID>) -> AXError {
    lingerCGQueryAXGetWindow(element, out)
}

@available(macOS 14.0, *)
private final class WindowStreamDelegate: NSObject, SCStreamDelegate, SCStreamOutput {
    let windowID: UInt32
    let token: UUID
    let onStopped: (UInt32, UUID, Bool) -> Void
    let onSample: ((UInt32, CMSampleBuffer) -> Void)?

    init(
        windowID: UInt32,
        token: UUID,
        onStopped: @escaping (UInt32, UUID, Bool) -> Void,
        onSample: ((UInt32, CMSampleBuffer) -> Void)? = nil
    ) {
        self.windowID = windowID
        self.token = token
        self.onStopped = onStopped
        self.onSample = onSample
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let nsError = error as NSError
        let stoppedByUser = nsError.code == userStoppedCode
        onStopped(windowID, token, stoppedByUser)
    }

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .screen, sampleBuffer.isValid else {
            return
        }
        onSample?(windowID, sampleBuffer)
    }
}

@available(macOS 14.0, *)
private struct ActiveWindow {
    let windowID: UInt32
    let token: UUID
    var pid: Int
    var appName: String
    var bundleID: String
    var stream: SCStream?
    var delegate: WindowStreamDelegate?
}

@available(macOS 14.0, *)
private func makeStreamConfiguration(for window: SCWindow, fps: Int32 = 15) -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.showsCursor = false
    config.shouldBeOpaque = false
    config.ignoreShadowsSingleWindow = true
    config.queueDepth = 5
    config.minimumFrameInterval = CMTime(value: 1, timescale: max(1, fps))

    // Scale proportionally to the window's frame clamped to max 1280px,
    // minimum 320x200, and even pixel dimensions for crisp previews.
    let backingScale: CGFloat = 2.0
    let rawWidth = max(window.frame.width, 1.0) * backingScale
    let rawHeight = max(window.frame.height, 1.0) * backingScale
    let maxSide = max(rawWidth, rawHeight)
    let ratio = maxSide > 1280.0 ? (1280.0 / maxSide) : 1.0
    let clampedWidth = max(320, min(1280, Int((rawWidth * ratio).rounded())))
    let clampedHeight = max(200, min(1280, Int((rawHeight * ratio).rounded())))
    config.width = (clampedWidth / 2) * 2
    config.height = (clampedHeight / 2) * 2
    return config
}

@available(macOS 14.0, *)
private final class WindowShareManager: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.heylinger.window-share")
    private let sampleQueue = DispatchQueue(label: "com.heylinger.window-share.samples", qos: .utility)
    private var streamsByWindowID: [UInt32: ActiveWindow] = [:]
    private let pipController: FloatingPIPController?
    private var currentFPS: Int32

    init(pipEnabled: Bool = false) {
        self.currentFPS = pipEnabled ? 30 : 15
        if pipEnabled {
            let controller = FloatingPIPController()
            self.pipController = controller
            controller.onFrameRateChanged = { [weak self] fps in
                self?.updateFrameRate(fps)
            }
            controller.onStopRequested = { [weak self] wid, pid, bundleID in
                self?.stopByUser(windowID: wid, fallbackPID: pid, fallbackBundleID: bundleID)
            }
        } else {
            self.pipController = nil
        }
    }

    func handleActivity(windowID: UInt32, nx: Double, ny: Double, sx: Double?, sy: Double?) {
        let screenPoint: CGPoint?
        if let sx, let sy, sx.isFinite, sy.isFinite {
            screenPoint = CGPoint(x: sx, y: sy)
        } else {
            screenPoint = nil
        }
        pipController?.handleActivity(windowID: windowID, nx: CGFloat(nx), ny: CGFloat(ny), screenPoint: screenPoint)
    }

    func setPaused(_ paused: Bool) {
        pipController?.setExternalPaused(paused)
    }

    func setPiPVisible(_ visible: Bool) {
        pipController?.setVisible(visible)
    }

    private func updateFrameRate(_ fps: Int32) {
        queue.async { [weak self] in
            guard let self, self.currentFPS != fps else { return }
            self.currentFPS = fps
            let entries = Array(self.streamsByWindowID.values)
            for entry in entries {
                guard let stream = entry.stream else { continue }
                let wid = entry.windowID
                Task {
                    guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false),
                          let window = content.windows.first(where: { $0.windowID == wid }) else {
                        return
                    }
                    let cfg = makeStreamConfiguration(for: window, fps: fps)
                    try? await stream.updateConfiguration(cfg)
                }
            }
        }
    }

    private func stopByUser(windowID: UInt32, fallbackPID: Int, fallbackBundleID: String) {
        queue.async { [weak self] in
            guard let self else { return }
            let removed = self.streamsByWindowID.removeValue(forKey: windowID)
            let pid = removed?.pid ?? fallbackPID
            let bundleID = removed?.bundleID ?? fallbackBundleID
            if let removed {
                self.teardown(entries: [removed], wait: false)
            }
            emitJSON([
                "stopped_by_user": windowID,
                "pid": pid,
                "bundle_id": bundleID,
            ])
            self.pipController?.removeWindow(windowID: windowID, token: removed?.token)
        }
    }

    func watch(windowID: UInt32, pid: Int, appName: String, bundleID: String) {
        guard windowID != 0 else { return }
        queue.async { [weak self] in
            guard let self else { return }
            if var existing = self.streamsByWindowID[windowID] {
                if pid > 0 { existing.pid = pid }
                if !appName.isEmpty { existing.appName = appName }
                if !bundleID.isEmpty { existing.bundleID = bundleID }
                self.streamsByWindowID[windowID] = existing
                return
            }

            let token = UUID()
            let entry = ActiveWindow(
                windowID: windowID,
                token: token,
                pid: pid,
                appName: appName,
                bundleID: bundleID,
                stream: nil,
                delegate: nil
            )
            self.streamsByWindowID[windowID] = entry

            Task { [weak self] in
                guard let self else { return }
                do {
                    let content = try await SCShareableContent.excludingDesktopWindows(
                        false,
                        onScreenWindowsOnly: false
                    )
                    guard let window = content.windows.first(where: { $0.windowID == windowID }) else {
                        self.clearIfMatching(windowID: windowID, token: token)
                        return
                    }
                    let filter = SCContentFilter(desktopIndependentWindow: window)
                    let fps = self.queue.sync { self.currentFPS }
                    let config = makeStreamConfiguration(for: window, fps: fps)
                    let delegate = WindowStreamDelegate(
                        windowID: windowID,
                        token: token,
                        onStopped: { [weak self] id, tok, byUser in
                            self?.handleStopped(windowID: id, token: tok, byUser: byUser)
                        },
                        onSample: self.pipController != nil ? { [weak self] id, buffer in
                            self?.pipController?.enqueueSampleBuffer(windowID: id, sampleBuffer: buffer)
                        } : nil
                    )
                    let stream = SCStream(filter: filter, configuration: config, delegate: delegate)
                    try stream.addStreamOutput(delegate, type: .screen, sampleHandlerQueue: self.sampleQueue)

                    let startedMeta: WatchedWindowMeta? = self.queue.sync {
                        guard var current = self.streamsByWindowID[windowID], current.token == token else {
                            return nil
                        }
                        if current.pid == 0, let owningApp = window.owningApplication {
                            current.pid = Int(owningApp.processID)
                        }
                        if current.bundleID.isEmpty, let owningApp = window.owningApplication {
                            current.bundleID = owningApp.bundleIdentifier
                        }
                        if current.appName.isEmpty, let owningApp = window.owningApplication {
                            current.appName = owningApp.applicationName
                        }
                        current.stream = stream
                        current.delegate = delegate
                        self.streamsByWindowID[windowID] = current
                        let aspect = window.frame.height > 1 ? (window.frame.width / window.frame.height) : (16.0 / 10.0)
                        return WatchedWindowMeta(
                            windowID: windowID,
                            token: token,
                            pid: current.pid,
                            appName: current.appName,
                            bundleID: current.bundleID,
                            aspectRatio: aspect
                        )
                    }
                    guard let startedMeta else {
                        return
                    }
                    try await stream.startCapture()
                    let stillActive: Bool = self.queue.sync {
                        let active = self.streamsByWindowID[windowID]?.token == token
                        if active {
                            self.pipController?.upsertWindow(startedMeta)
                        }
                        return active
                    }
                    if !stillActive {
                        try? await stream.stopCapture()
                    }
                } catch {
                    self.clearIfMatching(windowID: windowID, token: token)
                }
            }
        }
    }

    func stop(windowID: UInt32) {
        guard windowID != 0 else { return }
        queue.async { [weak self] in
            guard let self, let removed = self.streamsByWindowID.removeValue(forKey: windowID) else {
                return
            }
            self.teardown(entries: [removed], wait: false)
            self.pipController?.removeWindow(windowID: windowID, token: removed.token)
        }
    }

    func stopApp(pid: Int, bundleID: String) {
        let normalizedBundle = bundleID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard pid > 0 || !normalizedBundle.isEmpty else { return }
        queue.async { [weak self] in
            guard let self else { return }
            var removed: [ActiveWindow] = []
            for (id, entry) in self.streamsByWindowID {
                let pidMatches = pid > 0 && entry.pid == pid
                let bundleMatches = !normalizedBundle.isEmpty && entry.bundleID.lowercased() == normalizedBundle
                if pidMatches || bundleMatches {
                    removed.append(entry)
                    self.streamsByWindowID.removeValue(forKey: id)
                }
            }
            if !removed.isEmpty {
                self.teardown(entries: removed, wait: false)
                for entry in removed {
                    self.pipController?.removeWindow(windowID: entry.windowID, token: entry.token)
                }
            }
        }
    }

    func stopAll(wait: Bool) {
        let removed: [ActiveWindow] = queue.sync {
            let entries = Array(streamsByWindowID.values)
            streamsByWindowID.removeAll()
            pipController?.removeAll(tokens: entries.map(\.token))
            return entries
        }
        guard !removed.isEmpty else { return }
        teardown(entries: removed, wait: wait)
    }

    private func teardown(entries: [ActiveWindow], wait: Bool) {
        let streams = entries.compactMap(\.stream)
        guard !streams.isEmpty else { return }
        if wait {
            let group = DispatchGroup()
            for stream in streams {
                group.enter()
                Task {
                    try? await stream.stopCapture()
                    group.leave()
                }
            }
            _ = group.wait(timeout: .now() + .seconds(2))
        } else {
            for stream in streams {
                Task {
                    try? await stream.stopCapture()
                }
            }
        }
    }

    private func clearIfMatching(windowID: UInt32, token: UUID) {
        queue.async { [weak self] in
            guard let self,
                  let current = self.streamsByWindowID[windowID],
                  current.token == token else {
                return
            }
            self.streamsByWindowID.removeValue(forKey: windowID)
            emitJSON([
                "stopped": windowID,
                "pid": current.pid,
                "bundle_id": current.bundleID,
            ])
            self.pipController?.removeWindow(windowID: windowID, token: token)
        }
    }

    private func handleStopped(windowID: UInt32, token: UUID, byUser: Bool) {
        queue.async { [weak self] in
            guard let self,
                  let current = self.streamsByWindowID[windowID],
                  current.token == token else {
                return
            }
            let pid = current.pid
            let bundleID = current.bundleID
            self.streamsByWindowID.removeValue(forKey: windowID)
            emitJSON([
                byUser ? "stopped_by_user" : "stopped": windowID,
                "pid": pid,
                "bundle_id": bundleID,
            ])
            self.pipController?.removeWindow(windowID: windowID, token: token)
        }
    }
}

// BEGIN LINGER_MAC_CG_QUERY
private let macCGQueryReadyProtocol = "linger-cg-query-v1"

private func emitMacCGQueryJSON(_ payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          var line = String(data: data, encoding: .utf8) else {
        return
    }
    line.append("\n")
    try? FileHandle.standardOutput.write(contentsOf: Data(line.utf8))
}

private func sanitizeFiniteDouble(_ value: Double, fallback: Double = 0.0) -> Double {
    value.isFinite ? value : fallback
}

@_silgen_name("_AXUIElementGetWindow")
private func lingerCGQueryAXGetWindow(_ element: AXUIElement, _ windowID: UnsafeMutablePointer<CGWindowID>) -> AXError

private struct MacAXWindowMeta {
    let title: String
    let subrole: String
}

private func queryAXWindowMetaByID(pid: Int, targetWIDs: Set<CGWindowID>) -> [CGWindowID: MacAXWindowMeta] {
    guard pid > 0, pid <= Int(Int32.max), !targetWIDs.isEmpty, AXIsProcessTrusted() else {
        return [:]
    }
    let totalBudgetNs: UInt64 = 250_000_000
    let deadlineNs = DispatchTime.now().uptimeNanoseconds &+ totalBudgetNs
    func remainingTimeoutSeconds() -> Float? {
        let now = DispatchTime.now().uptimeNanoseconds
        if now >= deadlineNs {
            return nil
        }
        let remSec = Float(Double(deadlineNs - now) / 1_000_000_000.0)
        return remSec > 0 ? min(0.25, remSec) : nil
    }
    guard let appTimeout = remainingTimeoutSeconds() else {
        return [:]
    }
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, appTimeout)
    var rawWindows: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &rawWindows) == .success,
          let axWindows = rawWindows as? [AXUIElement] else {
        return [:]
    }
    var out: [CGWindowID: MacAXWindowMeta] = [:]
    for axWin in axWindows {
        guard let widTimeout = remainingTimeoutSeconds() else {
            break
        }
        AXUIElementSetMessagingTimeout(axWin, widTimeout)
        var wid: CGWindowID = 0
        guard lingerCGQueryAXGetWindow(axWin, &wid) == .success, wid > 0, targetWIDs.contains(wid) else {
            continue
        }
        guard let titleTimeout = remainingTimeoutSeconds() else {
            break
        }
        AXUIElementSetMessagingTimeout(axWin, titleTimeout)
        var rawTitle: CFTypeRef?
        _ = AXUIElementCopyAttributeValue(axWin, kAXTitleAttribute as CFString, &rawTitle)
        let axTitle = ((rawTitle as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var resolvedTitle = axTitle
        var subrole = ""
        if resolvedTitle.isEmpty {
            guard let descTimeout = remainingTimeoutSeconds() else {
                break
            }
            AXUIElementSetMessagingTimeout(axWin, descTimeout)
            var rawDesc: CFTypeRef?
            _ = AXUIElementCopyAttributeValue(axWin, kAXDescriptionAttribute as CFString, &rawDesc)
            resolvedTitle = ((rawDesc as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if resolvedTitle.isEmpty {
            guard let subroleTimeout = remainingTimeoutSeconds() else {
                break
            }
            AXUIElementSetMessagingTimeout(axWin, subroleTimeout)
            var rawSubrole: CFTypeRef?
            _ = AXUIElementCopyAttributeValue(axWin, kAXSubroleAttribute as CFString, &rawSubrole)
            subrole = ((rawSubrole as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        out[wid] = MacAXWindowMeta(title: resolvedTitle, subrole: subrole)
        if out.count >= targetWIDs.count {
            break
        }
    }
    return out
}

private func fallbackAXPanelTitle(_ meta: MacAXWindowMeta?) -> String {
    guard let meta else {
        return ""
    }
    if !meta.title.isEmpty {
        return meta.title
    }
    switch meta.subrole {
    case "AXFloatingWindow", "AXSystemFloatingWindow", "AXDialog", "AXSystemDialog":
        return meta.subrole
    default:
        return ""
    }
}

private func queryWindowDisplayInfo(pid: Int, windowID: Int64) -> [String: Any] {
    guard pid > 0, windowID > 0, windowID <= Int64(UInt32.max) else {
        return ["found": false]
    }
    let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowID)) as? [[String: Any]] ?? []
    guard let w = list.first else {
        return ["found": false]
    }
    guard let ownerPID = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue,
          ownerPID == pid else {
        return ["found": false]
    }
    let bounds = w[kCGWindowBounds as String] as? [String: Any]
    let alpha = sanitizeFiniteDouble((w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0, fallback: 1.0)
    let width = sanitizeFiniteDouble((bounds?["Width"] as? NSNumber)?.doubleValue ?? 0.0)
    let height = sanitizeFiniteDouble((bounds?["Height"] as? NSNumber)?.doubleValue ?? 0.0)
    // Treat omitted kCGWindowIsOnscreen as off-screen to match windowDisplayScript.
    let onScreen = (w[kCGWindowIsOnscreen as String] as? Bool) == true
    let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
    return [
        "found": true,
        "on_screen": onScreen,
        "layer": layer,
        "alpha": alpha,
        "width": width,
        "height": height,
    ]
}

private func queryModalPanels(pid: Int, layers: [Int], allowAXFallback: Bool = false) -> [[String: Any]] {
    guard pid > 0, !layers.isEmpty else {
        return []
    }
    let layerSet = Set(layers)
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    var pendingIndices: [(index: Int, wid: CGWindowID)] = []
    var out: [[String: Any]] = []
    for w in list {
        guard let ownerPID = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue,
              ownerPID == pid,
              let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue,
              layerSet.contains(layer) else {
            continue
        }
        if (w[kCGWindowIsOnscreen as String] as? Bool) == false {
            continue
        }
        let alpha = sanitizeFiniteDouble((w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0, fallback: 1.0)
        if alpha <= 0.01 {
            continue
        }
        let bounds = w[kCGWindowBounds as String] as? [String: Any]
        let width = sanitizeFiniteDouble((bounds?["Width"] as? NSNumber)?.doubleValue ?? 0.0)
        let height = sanitizeFiniteDouble((bounds?["Height"] as? NSNumber)?.doubleValue ?? 0.0)
        if width <= 40.0 || height <= 40.0 {
            continue
        }
        guard let windowNumber = w[kCGWindowNumber as String] as? NSNumber else {
            continue
        }
        let title = (w[kCGWindowName as String] as? String) ?? ""
        let idx = out.count
        if allowAXFallback && title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            pendingIndices.append((index: idx, wid: windowNumber.uint32Value))
        }
        out.append([
            "window_id": windowNumber,
            "title": title,
            "layer": layer,
            "width": width,
            "height": height,
            "alpha": alpha,
        ])
    }
    if allowAXFallback && !pendingIndices.isEmpty {
        let targetWIDs = Set(pendingIndices.map(\.wid))
        let axByWID = queryAXWindowMetaByID(pid: pid, targetWIDs: targetWIDs)
        for pending in pendingIndices {
            let resolved = fallbackAXPanelTitle(axByWID[pending.wid])
            if !resolved.isEmpty {
                out[pending.index]["title"] = resolved
            }
        }
    }
    return out
}

private func queryAllFloatingPanels(layer: Int) -> [[String: Any]] {
    let selfPID = Int(ProcessInfo.processInfo.processIdentifier)
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    var out: [[String: Any]] = []
    for w in list {
        guard let winLayer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue,
              winLayer == layer else {
            continue
        }
        if (w[kCGWindowIsOnscreen as String] as? Bool) == false {
            continue
        }
        let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
        if pid <= 0 || pid == selfPID {
            continue
        }
        let title = (w[kCGWindowName as String] as? String) ?? ""
        if title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            continue
        }
        let alpha = sanitizeFiniteDouble((w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0, fallback: 1.0)
        if alpha <= 0.01 {
            continue
        }
        let bounds = w[kCGWindowBounds as String] as? [String: Any]
        let width = sanitizeFiniteDouble((bounds?["Width"] as? NSNumber)?.doubleValue ?? 0.0)
        let height = sanitizeFiniteDouble((bounds?["Height"] as? NSNumber)?.doubleValue ?? 0.0)
        if width <= 40.0 || height <= 40.0 {
            continue
        }
        guard let windowNumber = w[kCGWindowNumber as String] as? NSNumber else {
            continue
        }
        let appName = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let lowerApp = appName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch lowerApp {
        case "cua-driver", "linger-window-share", "lingerwindowshare", "linger window share", "window server", "windowserver", "screencapturekit":
            continue
        default:
            break
        }
        if let running = NSRunningApplication(processIdentifier: pid_t(pid)),
           running.bundleIdentifier?.lowercased() == "com.heylinger.window-share" {
            continue
        }
        out.append([
            "window_id": windowNumber,
            "pid": pid,
            "app_name": appName,
            "title": title,
            "layer": winLayer,
            "width": width,
            "height": height,
            "alpha": alpha,
        ])
    }
    return out
}

private func dictStringForPlatformKey(_ dict: [String: Any], key: String) -> String? {
    if let value = dict[key + "-macos"] as? String {
        return value
    }
    return dict[key] as? String
}

private func nsDictStringForPlatformKey(_ dict: NSDictionary, key: String) -> String? {
    if let value = dict[key + "-macos"] as? String {
        return value
    }
    return dict[key] as? String
}

private func bundleInfoString(
    _ bundle: Bundle,
    fullPath: String,
    key: String,
    preferredLanguages: [String]
) -> String? {
    let localizations = bundle.localizations
    if !localizations.isEmpty {
        let preferred = Bundle.preferredLocalizations(from: localizations, forPreferences: preferredLanguages)
        let loctable = bundle.url(forResource: "InfoPlist", withExtension: "loctable")
            .flatMap { NSDictionary(contentsOf: $0) }
        for loc in preferred {
            if let table = loctable?[loc] as? [String: Any],
               let value = dictStringForPlatformKey(table, key: key) {
                return value
            }
            if let stringsURL = bundle.url(
                forResource: "InfoPlist",
                withExtension: "strings",
                subdirectory: nil,
                localization: loc
            ),
               let dict = NSDictionary(contentsOf: stringsURL),
               let value = nsDictStringForPlatformKey(dict, key: key) {
                return value
            }
        }
    }
    if let dict = bundle.localizedInfoDictionary,
       let value = dictStringForPlatformKey(dict, key: key) {
        return value
    }
    if let dict = bundle.infoDictionary,
       let value = dictStringForPlatformKey(dict, key: key) {
        return value
    }
    let plistPath = (fullPath as NSString).appendingPathComponent("Contents/Info.plist")
    if let raw = NSDictionary(contentsOfFile: plistPath),
       let value = nsDictStringForPlatformKey(raw, key: key) {
        return value
    }
    return nil
}

private func queryAppPathByName(_ rawName: String, customDirs: [String]? = nil) -> String {
    let want = rawName.lowercased()
    guard !want.isEmpty else {
        return ""
    }
    let fm = FileManager.default
    let home = NSHomeDirectory()
    let preferredLanguages = Locale.preferredLanguages
    let dirs = customDirs ?? [
        "/Applications",
        home + "/Applications",
        "/System/Applications",
        "/Applications/Utilities",
        "/System/Applications/Utilities",
    ]
    for dir in dirs {
        let items = (try? fm.contentsOfDirectory(atPath: dir)) ?? []
        for item in items where item.hasSuffix(".app") {
            let fullPath = dir + "/" + item
            guard let bundle = Bundle(path: fullPath) else {
                continue
            }
            for key in ["CFBundleDisplayName", "CFBundleName"] {
                if let value = bundleInfoString(
                    bundle,
                    fullPath: fullPath,
                    key: key,
                    preferredLanguages: preferredLanguages
                ),
                   value.lowercased() == want {
                    return fullPath
                }
            }
        }
    }
    return ""
}

private func activateProcessPID(_ pid: Int) -> String {
    guard pid > 0, pid <= Int(Int32.max),
          let app = NSRunningApplication(processIdentifier: pid_t(pid)) else {
        return ""
    }
    let ignoreOtherApps = NSApplication.ActivationOptions(rawValue: 1 << 1)
    _ = app.activate(options: ignoreOtherApps)
    return "ok"
}

private func isAXTrustedForWindows(probePID: Int) -> Bool {
    guard AXIsProcessTrusted() else {
        return false
    }
    guard probePID > 0, probePID <= Int(Int32.max) else {
        return true
    }
    let app = AXUIElementCreateApplication(pid_t(probePID))
    AXUIElementSetMessagingTimeout(app, 0.25)
    var rawWindows: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &rawWindows) == .success,
          let axWindows = rawWindows as? [AXUIElement] else {
        return false
    }
    for axWin in axWindows {
        AXUIElementSetMessagingTimeout(axWin, 0.25)
        var wid: CGWindowID = 0
        if lingerCGQueryAXGetWindow(axWin, &wid) == .success, wid > 0 {
            return true
        }
    }
    return false
}

private func enableElectronAccessibility(pid: Int) -> [String: Any] {
    guard pid > 0, pid <= Int(Int32.max), AXIsProcessTrusted() else {
        return ["applied": false, "reason": "not_trusted_or_invalid_pid"]
    }
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, 0.25)
    let manualErr = AXUIElementSetAttributeValue(
        app,
        "AXManualAccessibility" as CFString,
        kCFBooleanTrue
    )
    let enhancedErr = AXUIElementSetAttributeValue(
        app,
        "AXEnhancedUserInterface" as CFString,
        kCFBooleanTrue
    )
    return [
        "applied": manualErr == .success || enhancedErr == .success,
        "manual_err": Int(manualErr.rawValue),
        "enhanced_err": Int(enhancedErr.rawValue),
    ]
}

private func axCopyStringAttr(_ element: AXUIElement, _ attr: CFString) -> (value: String, error: AXError) {
    var raw: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, attr, &raw)
    if err != .success {
        return ("", err)
    }
    if let str = raw as? String {
        return (str, .success)
    }
    return ("", .failure)
}

private func axStringAttr(_ element: AXUIElement, _ attr: CFString) -> String {
    axCopyStringAttr(element, attr).value
}

private func backgroundAXTypeText(pid: Int, windowID: Int64, text: String, replaceAll: Bool) -> [String: Any] {
    guard pid > 0, pid <= Int(Int32.max), AXIsProcessTrusted() else {
        return ["status": "ineligible", "reason": "not_trusted_or_invalid_pid"]
    }
    if windowID > Int64(UInt32.max) {
        return ["status": "ineligible", "reason": "invalid_window_id"]
    }
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, 0.25)
    var rawFocused: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &rawFocused) == .success,
          let rawRef = rawFocused,
          CFGetTypeID(rawRef) == AXUIElementGetTypeID() else {
        return ["status": "ineligible", "reason": "no_focused_element"]
    }
    let focused = unsafeBitCast(rawRef, to: AXUIElement.self)
    AXUIElementSetMessagingTimeout(focused, 0.25)

    // Lock 1: Never target password/secure fields or any web-content area (fail-closed on any unreadable role/subrole/ancestor).
    let (role, roleErr) = axCopyStringAttr(focused, kAXRoleAttribute as CFString)
    guard roleErr == .success, !role.isEmpty else {
        return ["status": "ineligible", "reason": "role_unreadable"]
    }
    let (subrole, subroleErr) = axCopyStringAttr(focused, kAXSubroleAttribute as CFString)
    guard subroleErr == .success || subroleErr == .attributeUnsupported || subroleErr == .noValue else {
        return ["status": "ineligible", "reason": "subrole_unreadable", "role": role]
    }
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" || subrole == "AXPasswordField" || role == "AXWebArea" {
        return ["status": "ineligible", "reason": "secure_or_web_area", "role": role]
    }
    var ancestor = focused
    var reachedNativeRoot = false
    var matchedRequestedWindow = windowID <= 0
    for _ in 0..<64 {
        var rawParent: CFTypeRef?
        let parentErr = AXUIElementCopyAttributeValue(ancestor, kAXParentAttribute as CFString, &rawParent)
        if parentErr == .noValue || parentErr == .attributeUnsupported {
            break
        }
        guard parentErr == .success,
              let parentRef = rawParent,
              CFGetTypeID(parentRef) == AXUIElementGetTypeID() else {
            return ["status": "ineligible", "reason": "ancestor_unreadable", "role": role]
        }
        let parent = unsafeBitCast(parentRef, to: AXUIElement.self)
        AXUIElementSetMessagingTimeout(parent, 0.15)
        let (parentRole, parentRoleErr) = axCopyStringAttr(parent, kAXRoleAttribute as CFString)
        guard parentRoleErr == .success, !parentRole.isEmpty else {
            return ["status": "ineligible", "reason": "ancestor_role_unreadable", "role": role]
        }
        let (parentSubrole, parentSubroleErr) = axCopyStringAttr(parent, kAXSubroleAttribute as CFString)
        guard parentSubroleErr == .success || parentSubroleErr == .attributeUnsupported || parentSubroleErr == .noValue else {
            return ["status": "ineligible", "reason": "ancestor_subrole_unreadable", "role": role]
        }
        if parentRole == "AXWebArea" || parentRole == "AXSecureTextField" || parentSubrole == "AXSecureTextField" || parentSubrole == "AXPasswordField" {
            return ["status": "ineligible", "reason": "secure_or_web_area", "role": parentRole]
        }
        if parentRole == "AXWindow" {
            if windowID > 0 {
                var wid: CGWindowID = 0
                if lingerCGQueryAXGetWindow(parent, &wid) != .success || wid != CGWindowID(windowID) {
                    return ["status": "ineligible", "reason": "window_mismatch", "role": role]
                }
                matchedRequestedWindow = true
            }
            reachedNativeRoot = true
            break
        }
        if parentRole == "AXApplication" {
            reachedNativeRoot = true
            break
        }
        ancestor = parent
    }
    guard reachedNativeRoot else {
        return ["status": "ineligible", "reason": "ancestor_root_unreached", "role": role]
    }
    guard matchedRequestedWindow else {
        return ["status": "ineligible", "reason": "window_mismatch", "role": role]
    }

    // Lock 3: Whole-value write semantics on native editable text controls only (fail-closed if existing value cannot be confirmed empty).
    let allowedRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
    guard allowedRoles.contains(role) else {
        return ["status": "ineligible", "reason": "unsupported_role", "role": role]
    }
    var settable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(focused, kAXValueAttribute as CFString, &settable) == .success,
          settable.boolValue else {
        return ["status": "ineligible", "reason": "value_not_settable", "role": role]
    }
    if !replaceAll {
        let (existing, existingErr) = axCopyStringAttr(focused, kAXValueAttribute as CFString)
        let confirmedEmpty = (existingErr == .success && existing.isEmpty) || existingErr == .noValue
        if !confirmedEmpty {
            return ["status": "ineligible", "reason": "non_empty_or_unreadable_field", "role": role]
        }
    }

    // Lock 4: Write AXValue once and verify readback; caller must never replay HID on mismatch or ambiguous error.
    let setErr = AXUIElementSetAttributeValue(focused, kAXValueAttribute as CFString, text as CFString)
    if setErr != .success {
        switch setErr {
        case .attributeUnsupported, .actionUnsupported, .illegalArgument, .invalidUIElement, .notImplemented, .apiDisabled, .parameterizedAttributeUnsupported:
            return ["status": "write_not_applied", "ax_error": Int(setErr.rawValue), "role": role]
        default:
            return ["status": "write_unknown", "ax_error": Int(setErr.rawValue), "role": role]
        }
    }
    let (readback, readbackErr) = axCopyStringAttr(focused, kAXValueAttribute as CFString)
    if readbackErr == .success && readback == text {
        return ["status": "verified", "role": role]
    }
    return ["status": "readback_mismatch", "written": true, "role": role]
}

private func axElementFrame(_ element: AXUIElement) -> CGRect? {
    var rawPos: CFTypeRef?
    var rawSize: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &rawPos) == .success,
          AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &rawSize) == .success,
          let posRef = rawPos, let sizeRef = rawSize,
          CFGetTypeID(posRef) == AXValueGetTypeID(),
          CFGetTypeID(sizeRef) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(posRef, to: AXValue.self), .cgPoint, &pt),
          AXValueGetValue(unsafeBitCast(sizeRef, to: AXValue.self), .cgSize, &sz),
          sz.width > 0, sz.height > 0 else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

private func backgroundAXPress(
    pid: Int,
    windowID: Int64,
    role: String,
    identifier: String,
    label: String,
    hasPoint: Bool,
    screenX: Double,
    screenY: Double
) -> [String: Any] {
    guard pid > 0, pid <= Int(Int32.max),
          windowID > 0, windowID <= Int64(UInt32.max),
          !role.isEmpty,
          (!identifier.isEmpty || !label.isEmpty),
          AXIsProcessTrusted() else {
        return ["status": "ineligible", "reason": "invalid_or_untrusted"]
    }
    let totalBudgetNs: UInt64 = 250_000_000
    let deadlineNs = DispatchTime.now().uptimeNanoseconds &+ totalBudgetNs
    func remainingSec() -> Float? {
        let now = DispatchTime.now().uptimeNanoseconds
        if now >= deadlineNs { return nil }
        let rem = Float(Double(deadlineNs - now) / 1_000_000_000.0)
        return rem > 0 ? min(0.20, rem) : nil
    }
    guard let appT = remainingSec() else {
        return ["status": "ineligible", "reason": "budget_exceeded"]
    }
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, appT)
    var rawWindows: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &rawWindows) == .success,
          let axWindows = rawWindows as? [AXUIElement] else {
        return ["status": "ineligible", "reason": "no_windows"]
    }
    var targetWindow: AXUIElement?
    let wantWID = CGWindowID(windowID)
    for axWin in axWindows {
        guard let t = remainingSec() else { break }
        AXUIElementSetMessagingTimeout(axWin, t)
        var wid: CGWindowID = 0
        if lingerCGQueryAXGetWindow(axWin, &wid) == .success, wid == wantWID {
            targetWindow = axWin
            break
        }
    }
    guard let rootWin = targetWindow else {
        return ["status": "ineligible", "reason": "window_not_found"]
    }

    // Walk native AX descendants of targetWindow, skipping AXWebArea and AXMenuBar.
    var queue: [AXUIElement] = [rootWin]
    var head = 0
    var visited = 0
    let maxNodes = 512
    var truncated = false
    var matches: [AXUIElement] = []
    while head < queue.count && visited < maxNodes {
        guard let t = remainingSec() else {
            return ["status": "ineligible", "reason": "walk_timeout"]
        }
        let el = queue[head]
        head += 1
        visited += 1
        AXUIElementSetMessagingTimeout(el, t)
        let elRole = axStringAttr(el, kAXRoleAttribute as CFString)
        if elRole == "AXWebArea" || elRole == "AXMenuBar" {
            continue
        }
        if elRole == role {
            let subrole = axStringAttr(el, kAXSubroleAttribute as CFString)
            if subrole == "AXCloseButton" || subrole == "AXMinimizeButton" || subrole == "AXZoomButton" || subrole == "AXFullScreenButton" {
                continue
            }
            var matched = false
            if !identifier.isEmpty {
                let elID = axStringAttr(el, kAXIdentifierAttribute as CFString)
                matched = (elID == identifier)
            } else {
                let title = axStringAttr(el, kAXTitleAttribute as CFString)
                let desc = axStringAttr(el, kAXDescriptionAttribute as CFString)
                matched = (title == label || desc == label)
            }
            if matched {
                matches.append(el)
            }
        }
        var rawKids: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &rawKids) == .success,
           let kids = rawKids as? [AXUIElement] {
            for kid in kids {
                if queue.count < maxNodes {
                    queue.append(kid)
                } else {
                    truncated = true
                }
            }
        }
    }
    if head < queue.count {
        truncated = true
    }
    if matches.isEmpty {
        return ["status": "ineligible", "reason": truncated ? "tree_truncated" : "not_found"]
    }
    // Always verify label when both identifier and label are provided (including single-match)
    // so a stale or truncated snapshot never presses an unrelated button sharing an identifier.
    if !identifier.isEmpty && !label.isEmpty {
        matches = matches.filter { el in
            axStringAttr(el, kAXTitleAttribute as CFString) == label ||
                axStringAttr(el, kAXDescriptionAttribute as CFString) == label
        }
        if matches.isEmpty {
            return ["status": "ineligible", "reason": "label_mismatch"]
        }
    }
    // Always verify frame geometry whenever a snapshot screen point is present,
    // including single-match, so truncated or mutated trees cannot click the wrong control.
    var frameVerified = false
    if hasPoint {
        let pt = CGPoint(x: screenX, y: screenY)
        matches = matches.filter { el in
            guard let frame = axElementFrame(el) else { return false }
            return frame.insetBy(dx: -4, dy: -4).contains(pt)
        }
        if matches.isEmpty {
            return ["status": "ineligible", "reason": "point_mismatch"]
        }
        frameVerified = true
    }
    if truncated && !frameVerified {
        return ["status": "ineligible", "reason": "tree_truncated"]
    }
    guard matches.count == 1, let target = matches.first else {
        return ["status": "ineligible", "reason": "ambiguous_match", "count": matches.count]
    }
    var rawEnabled: CFTypeRef?
    if AXUIElementCopyAttributeValue(target, kAXEnabledAttribute as CFString, &rawEnabled) == .success,
       let enabled = rawEnabled as? Bool, !enabled {
        return ["status": "ineligible", "reason": "disabled"]
    }
    var rawActions: CFArray?
    guard AXUIElementCopyActionNames(target, &rawActions) == .success,
          let actions = rawActions as? [String],
          actions.contains(kAXPressAction as String) else {
        return ["status": "ineligible", "reason": "no_press_action"]
    }
    AXUIElementSetMessagingTimeout(target, 0.5)
    let pressErr = AXUIElementPerformAction(target, kAXPressAction as CFString)
    if pressErr == .success {
        return ["status": "pressed", "role": role]
    }
    switch pressErr {
    case .actionUnsupported, .attributeUnsupported, .illegalArgument, .invalidUIElement, .notImplemented, .apiDisabled, .parameterizedAttributeUnsupported:
        return ["status": "press_not_applied", "ax_error": Int(pressErr.rawValue), "role": role]
    default:
        return ["status": "press_unknown", "ax_error": Int(pressErr.rawValue), "role": role]
    }
}

private func runMacCGQueryDaemon() {
    emitMacCGQueryJSON(["ready": macCGQueryReadyProtocol])
    while let line = readLine(strippingNewline: true) {
        autoreleasepool {
            guard let data = line.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let reqID = object["id"] as? NSNumber else {
                return
            }
            let op = (object["op"] as? String) ?? ""
            switch op {
            case "window_display_info":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                let wid = (object["window_id"] as? NSNumber)?.int64Value ?? 0
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": queryWindowDisplayInfo(pid: pid, windowID: wid),
                ])
            case "modal_panels":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                let layers = (object["layers"] as? [NSNumber])?.map(\.intValue) ?? [8, 3]
                let allowAX = (object["allow_ax_fallback"] as? Bool) == true
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": queryModalPanels(pid: pid, layers: layers, allowAXFallback: allowAX),
                ])
            case "all_floating_panels":
                let layer = (object["layer"] as? NSNumber)?.intValue ?? 3
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": queryAllFloatingPanels(layer: layer),
                ])
            case "app_path_by_name":
                let name = (object["name"] as? String) ?? ""
                let customDirs = object["dirs"] as? [String]
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": queryAppPathByName(name, customDirs: customDirs),
                ])
            case "activate_pid":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": activateProcessPID(pid),
                ])
            case "ax_trusted":
                let probePID = (object["pid"] as? NSNumber)?.intValue ?? 0
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": isAXTrustedForWindows(probePID: probePID),
                ])
            case "enable_electron_ax":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": enableElectronAccessibility(pid: pid),
                ])
            case "background_ax_type":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                let wid = (object["window_id"] as? NSNumber)?.int64Value ?? 0
                let text = (object["text"] as? String) ?? ""
                let replaceAll = (object["replace_all"] as? Bool) == true
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": backgroundAXTypeText(pid: pid, windowID: wid, text: text, replaceAll: replaceAll),
                ])
            case "background_ax_press":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                let wid = (object["window_id"] as? NSNumber)?.int64Value ?? 0
                let role = (object["role"] as? String) ?? ""
                let identifier = (object["identifier"] as? String) ?? ""
                let label = (object["label"] as? String) ?? ""
                let hasPoint = (object["has_point"] as? Bool) == true
                let screenX = sanitizeFiniteDouble((object["screen_x"] as? NSNumber)?.doubleValue ?? 0.0)
                let screenY = sanitizeFiniteDouble((object["screen_y"] as? NSNumber)?.doubleValue ?? 0.0)
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": backgroundAXPress(
                        pid: pid,
                        windowID: wid,
                        role: role,
                        identifier: identifier,
                        label: label,
                        hasPoint: hasPoint,
                        screenX: screenX,
                        screenY: screenY
                    ),
                ])
            default:
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": false,
                    "error": "unsupported_op",
                ])
            }
        }
    }
}
// END LINGER_MAC_CG_QUERY

// powerd uses the same clamshell flag in docked mode. Clearing it there can
// put a working external display to sleep as soon as Linger quits.
private func runningDocked() -> Bool {
    guard let sources = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
          IOPSGetProvidingPowerSourceType(sources)?.takeUnretainedValue() as String? == kIOPSACPowerValue
    else { return false }
    var count: UInt32 = 0
    guard CGGetOnlineDisplayList(0, nil, &count) == .success else { return false }
    var displays = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetOnlineDisplayList(count, &displays, &count) == .success else { return false }
    return displays.prefix(Int(count)).contains { CGDisplayIsBuiltin($0) == 0 }
}

// This mode runs without NSApplication or a capture session. The pipe belongs
// to Electron, so even a crashed parent releases its claim by closing stdin.
private func holdClosedLid(restoreOnly: Bool) -> Int32 {
    let path = FileManager.default.temporaryDirectory.appendingPathComponent("com.heylinger.closed-lid.lock").path
    if restoreOnly && access(path, F_OK) != 0 && errno == ENOENT { return EX_OK }
    let root = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    guard root != 0 else { return EX_UNAVAILABLE }
    defer { IOObjectRelease(root) }
    guard let lid = IORegistryEntryCreateCFProperty(root, kAppleClamshellStateKey as CFString, nil, 0)
    else { return EX_OK } // A Mac without a lid needs only the idle assertion.

    _ = lid.takeRetainedValue()
    let connection = IOPMFindPowerManagement(kIOMainPortDefault)
    guard connection != 0 else { return EX_UNAVAILABLE }
    defer { IOServiceClose(connection) }
    func setHold(_ enabled: Bool) -> Bool {
        var input: UInt64 = enabled ? 1 : 0
        let status = IOConnectCallScalarMethod(connection, UInt32(kPMSetClamshellSleepState),
                                                &input, 1, nil, nil)
        if status != KERN_SUCCESS { fputs("clamshell request failed (\(status))\n", stderr) }
        return status == KERN_SUCCESS
    }
    return runLidHold(path: path, restoreOnly: restoreOnly, docked: runningDocked, setHold: setHold)
}

// The shared flag outlives a killed helper. A nonempty lock file identifies
// an outstanding Linger claim. Never clear it under another live holder.
private func runLidHold(path: String, restoreOnly: Bool, docked: () -> Bool, setHold: (Bool) -> Bool) -> Int32 {
    let lock = open(path, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
    guard lock >= 0 else { return EX_OSERR }
    defer { close(lock) }
    var info = stat()
    guard fstat(lock, &info) == 0, info.st_uid == getuid(), info.st_nlink == 1,
          info.st_mode & S_IFMT == S_IFREG else { return EX_OSERR }

    // Serialize first claims and releases. Only a live holder can then block recovery.
    func withChangeLock(_ operation: () -> Int32) -> Int32 {
        let gate = open(path + ".change", O_CREAT | O_RDWR | O_NOFOLLOW | O_EXLOCK, 0o600)
        guard gate >= 0 else { return EX_OSERR }
        defer { close(gate) }
        return operation()
    }

    func release() -> Int32 {
        guard flock(lock, LOCK_EX | LOCK_NB) == 0 else {
            return errno == EWOULDBLOCK ? EX_OK : EX_OSERR
        }
        defer { _ = flock(lock, LOCK_UN) }
        guard fstat(lock, &info) == 0 else { return EX_OSERR }
        if info.st_size == 0 { return EX_OK }
        if !docked() && !setHold(false) { return EX_IOERR }
        return ftruncate(lock, 0) == 0 ? EX_OK : EX_OSERR
    }
    if restoreOnly { return withChangeLock(release) }

    // Closing stdin from a signal handler lets the next signal close a reused lock fd.
    enum Stop { static var writer: Int32 = -1 }
    var wake = [Int32](repeating: -1, count: 2)
    guard Darwin.pipe(&wake) == 0 else { return EX_OSERR }
    defer { close(wake[1]); close(wake[0]) }
    guard fcntl(wake[1], F_SETFL, O_NONBLOCK) == 0 else { return EX_OSERR }
    Stop.writer = wake[1]
    let signals = [SIGTERM, SIGINT, SIGHUP]
    for sig in signals {
        signal(sig) { _ in
            let saved = errno
            var byte: UInt8 = 1
            _ = Darwin.write(Stop.writer, &byte, 1)
            errno = saved
        }
    }
    defer { for sig in signals { signal(sig, SIG_IGN) } }
    var inputs = [STDIN_FILENO, wake[0]].map { pollfd(fd: $0, events: Int16(POLLIN), revents: 0) }
    func waitForInput(_ timeout: Int32) -> Int32 {
        var count: Int32
        repeat { count = poll(&inputs, 2, timeout) } while count < 0 && errno == EINTR
        return count
    }
    var acquired = false
    let status = withChangeLock {
        // A cancellation while waiting for the gate must still recover an older claim.
        let initial = waitForInput(0)
        guard initial >= 0 else { return EX_OSERR }
        if initial > 0 { return release() }
        guard flock(lock, LOCK_SH) == 0, fstat(lock, &info) == 0 else { return EX_OSERR }
        // Mark before IOKit so a crash is recoverable. Never erase an older claim.
        let fresh = info.st_size == 0
        if fresh && ftruncate(lock, 1) != 0 { return EX_OSERR }
        guard setHold(true) else {
            if fresh && ftruncate(lock, 0) != 0 { return EX_OSERR }
            return EX_UNAVAILABLE
        }
        acquired = true
        return EX_OK
    }
    guard acquired else { return status }
    signal(SIGPIPE, SIG_IGN)
    var result = EX_OK
    // Reassert immediately on power-source changes and wake. Keep the timer
    // for display transitions and delayed powerd updates without an event.
    var refresh = [UInt8](repeating: 0, count: 64)
    var acknowledged = false
    while true {
        let event = waitForInput(acknowledged ? 1000 : 0)
        if event < 0 { result = EX_OSERR; break }
        if inputs[1].revents != 0 { break }
        if event > 0 {
            let count = read(STDIN_FILENO, &refresh, refresh.count)
            if count < 0 && errno == EINTR { continue }
            if count < 0 { result = EX_IOERR; break }
            if count == 0 { break }
        }
        if !acknowledged {
            // A signal or EOF during IOKit acquisition must not report an active hold.
            try? FileHandle.standardOutput.write(contentsOf: Data([1]))
            acknowledged = true
            continue
        }
        if !setHold(true) {
            result = EX_UNAVAILABLE
            break
        }
    }
    guard flock(lock, LOCK_UN) == 0 else { return EX_OSERR }
    let released = withChangeLock(release)
    return released == EX_OK ? result : released
}

@main
enum LingerWindowShareMain {
    static func main() {
        if let mode = CommandLine.arguments.dropFirst().first, mode == "--keep-online" || mode == "--restore-power" {
            exit(holdClosedLid(restoreOnly: mode == "--restore-power"))
        }
        if CommandLine.arguments.dropFirst().contains("--query-daemon") {
            signal(SIGPIPE, SIG_IGN)
            _ = CGMainDisplayID()
            runMacCGQueryDaemon()
            exit(0)
        }

        if #available(macOS 14.0, *) {
            signal(SIGPIPE, SIG_IGN)
            // Initialize the CoreGraphics / AppKit WindowServer connection on the main
            // thread before ScreenCaptureKit touches CGS (prevents CGS_REQUIRE_INIT
            // SIGABRT) while keeping the helper hidden from the Dock and Cmd+Tab.
            _ = CGMainDisplayID()
            let app = NSApplication.shared
            app.setActivationPolicy(.accessory)

            let pipEnabled = CommandLine.arguments.dropFirst().contains("--pip")
            let manager = WindowShareManager(pipEnabled: pipEnabled)
            DispatchQueue.global(qos: .userInitiated).async {
                while let line = readLine(strippingNewline: true) {
                    guard let data = line.data(using: .utf8),
                          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                        continue
                    }
                    if let raw = object["watch"] as? NSNumber {
                        let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                        let appName = (object["app_name"] as? String) ?? ""
                        let bundleID = (object["bundle_id"] as? String) ?? ""
                        manager.watch(
                            windowID: raw.uint32Value,
                            pid: pid,
                            appName: appName,
                            bundleID: bundleID
                        )
                    } else if let activity = object["activity"] as? [String: Any],
                              let rawWID = activity["window_id"] as? NSNumber {
                        let nx = (activity["nx"] as? NSNumber)?.doubleValue ?? 0.5
                        let ny = (activity["ny"] as? NSNumber)?.doubleValue ?? 0.5
                        let sx = (activity["sx"] as? NSNumber)?.doubleValue
                        let sy = (activity["sy"] as? NSNumber)?.doubleValue
                        manager.handleActivity(windowID: rawWID.uint32Value, nx: nx, ny: ny, sx: sx, sy: sy)
                    } else if let paused = object["paused"] as? Bool {
                        manager.setPaused(paused)
                    } else if let visible = object["pip_visible"] as? Bool {
                        manager.setPiPVisible(visible)
                    } else if let raw = object["stop"] as? NSNumber {
                        manager.stop(windowID: raw.uint32Value)
                    } else if let stopApp = object["stop_app"] as? [String: Any] {
                        let pid = (stopApp["pid"] as? NSNumber)?.intValue ?? 0
                        let bundleID = (stopApp["bundle_id"] as? String) ?? ""
                        manager.stopApp(pid: pid, bundleID: bundleID)
                    } else if (object["stop_all"] as? Bool) == true {
                        manager.stopAll(wait: false)
                    }
                }
                manager.stopAll(wait: true)
                DispatchQueue.main.async {
                    app.terminate(nil)
                }
            }
            app.run()
        } else {
            exit(0)
        }
    }
}
