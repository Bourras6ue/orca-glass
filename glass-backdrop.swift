import AppKit
import CoreGraphics
import Darwin
import Foundation

struct Command: Decodable, Sendable {
  let cmd: String
  let id: String?
  let cgWindowId: Int?
  let x: Double?
  let y: Double?
  let w: Double?
  let h: Double?
  let visible: Bool?
  let style: String?
  let cornerRadius: Double?
  let appearance: String?
  let fullscreen: Bool?
  let tint: String?
}

final class GlassPanel: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }

  init(contentRect: NSRect) {
    super.init(
      contentRect: contentRect,
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    isFloatingPanel = false
    hidesOnDeactivate = false
    ignoresMouseEvents = true
    isOpaque = false
    backgroundColor = .clear
    hasShadow = true
    level = .normal
    collectionBehavior = [.ignoresCycle, .fullScreenAuxiliary]
    isMovable = false
    isReleasedWhenClosed = false
    animationBehavior = .none
  }
}

final class PanelEntry {
  let id: String
  let panel: GlassPanel
  let backdropView: NSView
  var cgWindowId: Int = 0
  var desiredVisible: Bool = false
  var hiddenGraceUntil: Date? = nil
  var fullscreen: Bool = false
  var targetFrame: NSRect
  var targetCGRect: CGRect = .zero
  var lastKnownGoodSize: CGSize = .zero

  init(id: String, frame: NSRect) {
    self.id = id
    self.targetFrame = frame
    self.panel = GlassPanel(contentRect: frame)
    if #available(macOS 26.0, *) {
      let glass = NSGlassEffectView(frame: NSRect(origin: .zero, size: frame.size))
      glass.autoresizingMask = [.width, .height]
      glass.style = .regular
      glass.cornerRadius = 12
      glass.tintColor = nil
      self.backdropView = glass
    } else {
      let vfx = NSVisualEffectView(frame: NSRect(origin: .zero, size: frame.size))
      vfx.autoresizingMask = [.width, .height]
      vfx.material = .hudWindow
      vfx.blendingMode = .behindWindow
      vfx.state = .active
      vfx.wantsLayer = true
      vfx.layer?.cornerRadius = 12
      vfx.layer?.masksToBounds = true
      self.backdropView = vfx
    }
    self.panel.contentView = self.backdropView
  }
}

func parseColor(_ raw: String?) -> NSColor? {
  guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
        !trimmed.isEmpty,
        trimmed.lowercased() != "null",
        trimmed.lowercased() != "none" else {
    return nil
  }

  if trimmed.hasPrefix("#") {
    let hex = String(trimmed.dropFirst())
    guard let value = UInt64(hex, radix: 16) else { return nil }
    switch hex.count {
    case 3:
      let r = CGFloat((value >> 8) & 0xF) / 15.0
      let g = CGFloat((value >> 4) & 0xF) / 15.0
      let b = CGFloat(value & 0xF) / 15.0
      return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
    case 6:
      let r = CGFloat((value >> 16) & 0xFF) / 255.0
      let g = CGFloat((value >> 8) & 0xFF) / 255.0
      let b = CGFloat(value & 0xFF) / 255.0
      return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
    case 8:
      let r = CGFloat((value >> 24) & 0xFF) / 255.0
      let g = CGFloat((value >> 16) & 0xFF) / 255.0
      let b = CGFloat((value >> 8) & 0xFF) / 255.0
      let a = CGFloat(value & 0xFF) / 255.0
      return NSColor(srgbRed: r, green: g, blue: b, alpha: a)
    default:
      return nil
    }
  }

  let lower = trimmed.lowercased()
  if lower.hasPrefix("rgb(") || lower.hasPrefix("rgba(") {
    guard let open = lower.firstIndex(of: "("),
          let close = lower.lastIndex(of: ")"),
          open < close else {
      return nil
    }
    let inner = lower[lower.index(after: open)..<close]
    let parts = inner.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
    guard parts.count == 3 || parts.count == 4,
          let r = Double(parts[0]),
          let g = Double(parts[1]),
          let b = Double(parts[2]) else {
      return nil
    }
    let a = parts.count == 4 ? (Double(parts[3]) ?? 1.0) : 1.0
    return NSColor(
      srgbRed: max(0, min(1, r / 255.0)),
      green: max(0, min(1, g / 255.0)),
      blue: max(0, min(1, b / 255.0)),
      alpha: max(0, min(1, a))
    )
  }

  return nil
}

func primaryScreenMaxY() -> CGFloat {
  if let primary = NSScreen.screens.first(where: { $0.frame.origin == .zero }) {
    return primary.frame.maxY
  }
  return NSScreen.screens.first?.frame.maxY ?? 0
}

func isProcessDead(_ pid: pid_t) -> Bool {
  guard pid > 1 else { return false }
  if kill(pid, 0) != 0 && errno == ESRCH {
    return true
  }
  return false
}

func getOnScreenCGWindowBounds(_ cgWindowId: Int, expectedFrame: CGRect? = nil) -> CGRect? {
  guard cgWindowId > 0 else { return nil }
  guard let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]],
        let winInfo = info.first(where: { ($0[kCGWindowNumber as String] as? Int) == cgWindowId }) else {
    return nil
  }
  guard (winInfo[kCGWindowLayer as String] as? Int) == 0 else {
    return nil
  }
  guard let alpha = winInfo[kCGWindowAlpha as String] as? Double, alpha > 0.01 else {
    return nil
  }
  guard let boundsDict = winInfo[kCGWindowBounds as String] as? [String: Any],
        let cgRect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) else {
    return nil
  }
  if cgRect.width < 120 || cgRect.height < 80 {
    return nil
  }
  if let expected = expectedFrame,
     expected.width > 0,
     expected.height > 0,
     (cgRect.width < expected.width * 0.72 || cgRect.height < expected.height * 0.72) {
    return nil
  }
  return cgRect
}

@MainActor
final class BackdropCoordinator: NSObject, NSApplicationDelegate {
  let parentPid: pid_t
  let targetPid: pid_t
  private var entries: [String: PanelEntry] = [:]
  private var watchdogTimer: Timer?
  private var visibilityTimer: Timer?
  private var observers: [NSObjectProtocol] = []

  init(parentPid: pid_t, targetPid: pid_t) {
    self.parentPid = parentPid
    self.targetPid = targetPid
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.prohibited)
    installWorkspaceObservers()
    installWatchdog()
    installVisibilityTimer()
    startStdinReader()
  }

  func applicationWillTerminate(_ notification: Notification) {
    watchdogTimer?.invalidate()
    watchdogTimer = nil
    visibilityTimer?.invalidate()
    visibilityTimer = nil
    let wsCenter = NSWorkspace.shared.notificationCenter
    for obs in observers {
      wsCenter.removeObserver(obs)
    }
    observers.removeAll()
    for entry in entries.values {
      entry.panel.orderOut(nil)
      entry.panel.close()
    }
    entries.removeAll()
  }

  private func installWorkspaceObservers() {
    let wsCenter = NSWorkspace.shared.notificationCenter
    let activateObs = wsCenter.addObserver(
      forName: NSWorkspace.didActivateApplicationNotification,
      object: nil,
      queue: .main
    ) { [weak self] note in
      let activatedApp = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
      let activatedPid = activatedApp?.processIdentifier
      MainActor.assumeIsolated {
        guard let self else { return }
        if activatedPid == self.targetPid || self.targetPid <= 0 {
          for entry in self.entries.values {
            entry.hiddenGraceUntil = nil
          }
          self.reorderAllVisible()
        }
      }
    }
    observers.append(activateObs)

    let hideObs = wsCenter.addObserver(
      forName: NSWorkspace.didHideApplicationNotification,
      object: nil,
      queue: .main
    ) { [weak self] note in
      let hiddenApp = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
      let hiddenPid = hiddenApp?.processIdentifier
      MainActor.assumeIsolated {
        guard let self else { return }
        if hiddenPid == self.targetPid || self.targetPid <= 0 {
          let graceUntil = Date().addingTimeInterval(0.75)
          for entry in self.entries.values {
            entry.desiredVisible = false
            entry.hiddenGraceUntil = graceUntil
            entry.panel.orderOut(nil)
          }
        }
      }
    }
    observers.append(hideObs)

    let unhideObs = wsCenter.addObserver(
      forName: NSWorkspace.didUnhideApplicationNotification,
      object: nil,
      queue: .main
    ) { [weak self] note in
      let unhiddenApp = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
      let unhiddenPid = unhiddenApp?.processIdentifier
      MainActor.assumeIsolated {
        guard let self else { return }
        if unhiddenPid == self.targetPid || self.targetPid <= 0 {
          for entry in self.entries.values {
            entry.hiddenGraceUntil = nil
          }
          self.reorderAllVisible()
        }
      }
    }
    observers.append(unhideObs)

    let spaceObs = wsCenter.addObserver(
      forName: NSWorkspace.activeSpaceDidChangeNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.reorderAllVisible()
      }
    }
    observers.append(spaceObs)
  }

  private func installWatchdog() {
    watchdogTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self else { return }
        if isProcessDead(self.targetPid) || (self.parentPid > 0 && isProcessDead(self.parentPid)) {
          NSApp.terminate(nil)
        }
      }
    }
  }

  private func installVisibilityTimer() {
    visibilityTimer = Timer.scheduledTimer(withTimeInterval: 0.15, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self else { return }
        for entry in self.entries.values {
          self.reconcileVisibility(entry)
        }
      }
    }
  }

  private func startStdinReader() {
    let coordinator = self
    let thread = Thread {
      let handle = FileHandle.standardInput
      var buffer = Data()
      let decoder = JSONDecoder()

      while true {
        let chunk = handle.availableData
        if chunk.isEmpty {
          break
        }
        buffer.append(chunk)
        while let newlineIdx = buffer.firstIndex(of: 0x0A) {
          let lineData = buffer.subdata(in: buffer.startIndex..<newlineIdx)
          buffer.removeSubrange(buffer.startIndex...newlineIdx)
          if lineData.isEmpty { continue }
          do {
            let cmd = try decoder.decode(Command.self, from: lineData)
            DispatchQueue.main.async {
              coordinator.handle(cmd)
            }
          } catch {
            // Ignore malformed JSON line so one bad command does not break the stream.
          }
        }
      }

      DispatchQueue.main.async {
        NSApp.terminate(nil)
      }
    }
    thread.name = "orca-glass-backdrop.stdin"
    thread.start()
  }

  func handle(_ cmd: Command) {
    switch cmd.cmd {
    case "sync":
      handleSync(cmd)
    case "order":
      handleOrder(cmd)
    case "remove":
      handleRemove(cmd)
    case "quit":
      NSApp.terminate(nil)
    default:
      break
    }
  }

  private func handleSync(_ cmd: Command) {
    guard let id = cmd.id, !id.isEmpty else { return }

    let w = max(1.0, cmd.w ?? 800.0)
    let h = max(1.0, cmd.h ?? 600.0)
    let x = cmd.x ?? 0.0
    let y = cmd.y ?? 0.0
    let nsY = Double(primaryScreenMaxY()) - (y + h)
    let rect = NSRect(x: x, y: nsY, width: w, height: h)

    let entry: PanelEntry
    if let existing = entries[id] {
      entry = existing
    } else {
      entry = PanelEntry(id: id, frame: rect)
      entries[id] = entry
    }

    if let cgId = cmd.cgWindowId, cgId > 0 {
      entry.cgWindowId = cgId
    }

    let isFullscreen = cmd.fullscreen ?? entry.fullscreen
    entry.fullscreen = isFullscreen
    let cornerRadius = isFullscreen ? 0.0 : max(0.0, cmd.cornerRadius ?? 12.0)

    if #available(macOS 26.0, *), let glass = entry.backdropView as? NSGlassEffectView {
      glass.style = (cmd.style == "clear") ? .clear : .regular
      glass.cornerRadius = CGFloat(cornerRadius)
      glass.tintColor = parseColor(cmd.tint)
    } else if let vfx = entry.backdropView as? NSVisualEffectView {
      vfx.layer?.cornerRadius = CGFloat(cornerRadius)
      vfx.layer?.masksToBounds = cornerRadius > 0
    }

    switch cmd.appearance {
    case "dark":
      entry.panel.appearance = NSAppearance(named: .darkAqua)
    case "light":
      entry.panel.appearance = NSAppearance(named: .aqua)
    default:
      entry.panel.appearance = nil
    }

    let wantShadow = !isFullscreen
    if entry.panel.hasShadow != wantShadow {
      entry.panel.hasShadow = wantShadow
      entry.panel.invalidateShadow()
    }

    let visible = cmd.visible ?? true
    if !visible {
      entry.desiredVisible = false
      entry.hiddenGraceUntil = Date().addingTimeInterval(0.75)
      entry.panel.orderOut(nil)
    } else {
      entry.desiredVisible = true
      entry.hiddenGraceUntil = nil
      entry.targetFrame = rect
      entry.targetCGRect = CGRect(x: x, y: y, width: w, height: h)
      entry.lastKnownGoodSize = CGSize(width: w, height: h)
      reconcileVisibility(entry)
    }
  }

  private func handleOrder(_ cmd: Command) {
    guard let id = cmd.id, let entry = entries[id] else { return }
    if let cgId = cmd.cgWindowId, cgId > 0 {
      entry.cgWindowId = cgId
    }
    reconcileVisibility(entry)
  }

  private func handleRemove(_ cmd: Command) {
    guard let id = cmd.id, let entry = entries.removeValue(forKey: id) else { return }
    entry.panel.orderOut(nil)
    entry.panel.close()
  }

  private func reconcileVisibility(_ entry: PanelEntry) {
    guard entry.cgWindowId > 0 else {
      if entry.panel.isVisible {
        entry.panel.orderOut(nil)
      }
      return
    }

    if !entry.desiredVisible, let grace = entry.hiddenGraceUntil, Date() < grace {
      if entry.panel.isVisible {
        entry.panel.orderOut(nil)
      }
      return
    }

    guard let liveRect = getOnScreenCGWindowBounds(entry.cgWindowId, expectedFrame: entry.targetCGRect) else {
      if entry.panel.isVisible {
        entry.panel.orderOut(nil)
      }
      return
    }

    if !entry.desiredVisible {
      entry.desiredVisible = true
      entry.hiddenGraceUntil = nil
    }

    let nsY = Double(primaryScreenMaxY()) - Double(liveRect.origin.y + liveRect.size.height)
    let nsRect = NSRect(
      x: Double(liveRect.origin.x),
      y: nsY,
      width: Double(liveRect.size.width),
      height: Double(liveRect.size.height)
    )
    entry.targetFrame = nsRect
    entry.targetCGRect = liveRect
    entry.lastKnownGoodSize = liveRect.size

    if !entry.panel.frame.equalTo(nsRect) || !entry.panel.isVisible {
      entry.panel.setFrame(nsRect, display: true)
    }
    entry.panel.order(.below, relativeTo: entry.cgWindowId)
  }

  private func reorderAllVisible() {
    for entry in entries.values {
      reconcileVisibility(entry)
    }
  }
}

struct CliOptions {
  var parentPid: pid_t = getppid()
  var targetPid: pid_t = getppid()
}

func parseCliOptions(_ args: [String]) -> CliOptions {
  var opts = CliOptions()
  var hasTarget = false
  var idx = 1
  while idx < args.count {
    let arg = args[idx]
    if arg == "--parent-pid", idx + 1 < args.count {
      if let v = Int32(args[idx + 1]) { opts.parentPid = v }
      idx += 2
    } else if arg.hasPrefix("--parent-pid=") {
      if let v = Int32(String(arg.dropFirst("--parent-pid=".count))) { opts.parentPid = v }
      idx += 1
    } else if arg == "--target-pid", idx + 1 < args.count {
      if let v = Int32(args[idx + 1]) {
        opts.targetPid = v
        hasTarget = true
      }
      idx += 2
    } else if arg.hasPrefix("--target-pid=") {
      if let v = Int32(String(arg.dropFirst("--target-pid=".count))) {
        opts.targetPid = v
        hasTarget = true
      }
      idx += 1
    } else {
      idx += 1
    }
  }
  if !hasTarget {
    opts.targetPid = opts.parentPid
  }
  return opts
}

let cliOpts = parseCliOptions(CommandLine.arguments)
MainActor.assumeIsolated {
  let app = NSApplication.shared
  let coordinator = BackdropCoordinator(parentPid: cliOpts.parentPid, targetPid: cliOpts.targetPid)
  app.delegate = coordinator
  app.run()
}
