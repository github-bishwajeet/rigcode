// Rig's writing help on macOS: finds the text field you're typing in (in any app), reads the
// text around it, and types what the agent wrote into it. Talks to Rig's desktop app as JSON lines
// on stdin/stdout (apps/desktop/src/writer.ts). Needs the Accessibility permission, which macOS
// gives to Rig (the app that starts this helper).
//
// Out: {"ev":"trusted","value":Bool}
//      {"ev":"focus","kind":"field"|"selection","editable":Bool,"rect":{x,y,w,h},"app":String,"pid":Int}
//        (the field, or the selected text; screen points from the top left)
//      {"ev":"blur"}
//      {"id":N, ...}  answers to commands
// In:  {"cmd":"prompt"}                       ask macOS for the permission
//      {"cmd":"context","id":N}               the field and the text around it
//      {"cmd":"insert","id":N,"text":S,"replace":Bool}
import ApplicationServices
import Cocoa

setvbuf(stdout, nil, _IOLBF, 0)

func emit(_ obj: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: obj),
    let line = String(data: data, encoding: .utf8)
  else { return }
  print(line)
}

let rigPid = getppid()
let systemWide = AXUIElementCreateSystemWide()
AXUIElementSetMessagingTimeout(systemWide, 0.5)

func attr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}
func str(_ el: AXUIElement, _ name: String) -> String? {
  guard let v = attr(el, name) else { return nil }
  if CFGetTypeID(v) == CFStringGetTypeID() { return (v as! String) }
  return nil
}
func element(_ el: AXUIElement, _ name: String) -> AXUIElement? {
  guard let v = attr(el, name), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}
func children(_ el: AXUIElement) -> [AXUIElement] {
  guard let v = attr(el, kAXChildrenAttribute), CFGetTypeID(v) == CFArrayGetTypeID() else {
    return []
  }
  return (v as! [AnyObject]).compactMap {
    CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil
  }
}
func frame(_ el: AXUIElement) -> CGRect? {
  guard let p = attr(el, kAXPositionAttribute), let s = attr(el, kAXSizeAttribute) else {
    return nil
  }
  var point = CGPoint.zero
  var size = CGSize.zero
  guard AXValueGetValue(p as! AXValue, .cgPoint, &point),
    AXValueGetValue(s as! AXValue, .cgSize, &size)
  else { return nil }
  return CGRect(origin: point, size: size)
}
func rectJSON(_ r: CGRect) -> [String: Int] {
  ["x": Int(r.origin.x), "y": Int(r.origin.y), "w": Int(r.width), "h": Int(r.height)]
}

let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
func editable(_ el: AXUIElement) -> Bool {
  guard let role = str(el, kAXRoleAttribute) else { return false }
  if str(el, kAXSubroleAttribute) == "AXSecureTextField" { return false }
  if role == "AXSecureTextField" { return false }
  if textRoles.contains(role) { return true }
  // Web pages: contenteditable areas.
  if let v = attr(el, "AXEditableAncestor"), CFGetTypeID(v) == AXUIElementGetTypeID() {
    return true
  }
  return false
}

// Electron and Chromium apps (Slack, Discord, VS Code, Chrome) only show their text to
// Accessibility once asked, and can take a moment after that. Asked again every few seconds
// while their text field can't be found.
var askedApps: [pid_t: Date] = [:]
func wakeAccessibility(_ pid: pid_t, _ app: AXUIElement, force: Bool = false) {
  if !force, askedApps[pid] != nil { return }
  if let last = askedApps[pid], Date().timeIntervalSince(last) < 3 { return }
  askedApps[pid] = Date()
  AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  // Chromium also listens to this one (what screen readers set). Only for apps that are
  // Electron or Chromium, as other apps animate their windows differently with it on.
  if isChromium(pid) {
    AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
  }
}

var chromium: [pid_t: Bool] = [:]
func isChromium(_ pid: pid_t) -> Bool {
  if let known = chromium[pid] { return known }
  var yes = false
  if let url = NSRunningApplication(processIdentifier: pid)?.bundleURL {
    let frameworks = url.appendingPathComponent("Contents/Frameworks")
    let names = (try? FileManager.default.contentsOfDirectory(atPath: frameworks.path)) ?? []
    yes = names.contains { $0.hasPrefix("Electron Framework") || $0.hasSuffix("Chromium Framework.framework") || $0 == "Google Chrome Framework.framework" }
      || NSRunningApplication(processIdentifier: pid)?.bundleIdentifier?.hasPrefix("com.google.Chrome") == true
  }
  chromium[pid] = yes
  return yes
}

/// What went wrong last, per app, so the log says it once.
var noted: [pid_t: String] = [:]
func note(_ pid: pid_t, _ what: String) {
  if noted[pid] == what { return }
  noted[pid] = what
  let name = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "?"
  FileHandle.standardError.write("\(name): \(what)\n".data(using: .utf8)!)
}

var trusted = AXIsProcessTrusted()
emit(["ev": "trusted", "value": trusted])

/// The field being typed in (or the element with the selected text), kept after focus moves to
/// Rig's button, so a click can still write.
var field: AXUIElement?
var fieldPid: pid_t = 0
/// The selected text, when the button is for a selection; "" for a whole field.
var selected = ""
var selectedInField = false
var lastSent = ""

func bounds(_ el: AXUIElement, _ name: String, _ param: CFTypeRef) -> CGRect? {
  var out: CFTypeRef?
  guard AXUIElementCopyParameterizedAttributeValue(el, name as CFString, param, &out) == .success,
    let out, CFGetTypeID(out) == AXValueGetTypeID()
  else { return nil }
  var rect = CGRect.zero
  guard AXValueGetValue(out as! AXValue, .cgRect, &rect), rect.width > 1, rect.height > 1 else {
    return nil
  }
  return rect
}

/// Where the mouse is, in the same coordinates (from the top left of the main screen).
func mouseRect() -> CGRect {
  let p = NSEvent.mouseLocation
  let h = NSScreen.screens.first?.frame.height ?? 0
  return CGRect(x: p.x - 1, y: h - p.y - 8, width: 2, height: 16)
}

/// The element itself, or the web page it's in: pages keep their selection on the page.
func selectionHolders(_ el: AXUIElement) -> [AXUIElement] {
  var out = [el]
  var node = el
  for _ in 0..<12 {
    guard let parent = element(node, kAXParentAttribute) else { break }
    if str(parent, kAXRoleAttribute) == "AXWebArea" {
      out.append(parent)
      break
    }
    node = parent
  }
  return out
}

/// The text selected in this element (or its page), and where it is on screen.
func selection(_ focused: AXUIElement) -> (text: String, rect: CGRect?)? {
  for el in selectionHolders(focused) {
    if let found = selectionIn(el) { return found }
  }
  return nil
}

func selectionIn(_ el: AXUIElement) -> (text: String, rect: CGRect?)? {
  let blank = { (t: String) in t.trimmingCharacters(in: .whitespacesAndNewlines).count < 2 }
  if let t = str(el, kAXSelectedTextAttribute), !blank(t) {
    var rect: CGRect?
    if let v = attr(el, kAXSelectedTextRangeAttribute) {
      var r = CFRange()
      if AXValueGetValue(v as! AXValue, .cfRange, &r), let param = AXValueCreate(.cfRange, &r) {
        rect = bounds(el, kAXBoundsForRangeParameterizedAttribute, param)
      }
    }
    return (t, rect)
  }
  // Web pages (Safari, Chrome and Electron apps) describe a selection with text markers.
  if let m = attr(el, "AXSelectedTextMarkerRange") {
    var out: CFTypeRef?
    if AXUIElementCopyParameterizedAttributeValue(
      el, "AXStringForTextMarkerRange" as CFString, m, &out) == .success,
      let out, CFGetTypeID(out) == CFStringGetTypeID(), !blank(out as! String)
    {
      return (out as! String, bounds(el, "AXBoundsForTextMarkerRange", m))
    }
  }
  return nil
}

/// The app whose window is in front: the window server's list, top first (normal windows only,
/// so Rig's floating button doesn't count). Else Accessibility's answer.
func frontPid() -> pid_t? {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    as? [[String: Any]] ?? []
  for w in list where (w[kCGWindowLayer as String] as? Int) == 0 {
    if let pid = w[kCGWindowOwnerPID as String] as? Int { return pid_t(pid) }
  }
  guard let app = element(systemWide, kAXFocusedApplicationAttribute) else { return nil }
  var pid: pid_t = 0
  AXUIElementGetPid(app, &pid)
  return pid
}

func poll() {
  let now = AXIsProcessTrusted()
  if now != trusted {
    trusted = now
    emit(["ev": "trusted", "value": now])
  }
  guard trusted else { return }
  // The app in front, from the window server (Accessibility's own answer can time out while an
  // Electron app builds its tree).
  guard let pid = frontPid() else { return blur() }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 1.0)
  // Rig itself (its button, or its own window): leave the last field as it is.
  if pid == rigPid { return }
  wakeAccessibility(pid, app)
  var focusedRef: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &focusedRef)
  guard err == .success, let focusedRef, CFGetTypeID(focusedRef) == AXUIElementGetTypeID() else {
    note(pid, "no focused element (\(err.rawValue))")
    wakeAccessibility(pid, app, force: true)
    return blur()
  }
  let el = focusedRef as! AXUIElement
  let role = str(el, kAXRoleAttribute) ?? ""
  noted[pid] = nil
  if role == "AXSecureTextField" || str(el, kAXSubroleAttribute) == "AXSecureTextField" {
    return blur()
  }
  let isField = editable(el)
  let name = NSRunningApplication(processIdentifier: pid)?.localizedName ?? ""
  var msg: [String: Any] = ["ev": "focus", "app": name, "pid": Int(pid), "editable": isField]
  // Where the app doesn't say where the selection is, it ends where the mouse let go.
  if let sel = selection(el), let rect = sel.rect ?? (isField ? frame(el) : mouseRect()) {
    selected = sel.text
    selectedInField = isField
    msg["kind"] = "selection"
    msg["rect"] = rectJSON(rect)
  } else if isField, let rect = frame(el), rect.width > 8, rect.height > 8 {
    selected = ""
    selectedInField = false
    msg["kind"] = "field"
    msg["rect"] = rectJSON(rect)
  } else {
    return blur()
  }
  field = el
  fieldPid = pid
  let key = "\(msg)"
  if key != lastSent {
    lastSent = key
    emit(msg)
  }
}
func blur() {
  if lastSent != "blur" {
    lastSent = "blur"
    emit(["ev": "blur"])
  }
}

// ---------- Reading the text around the field ----------

/// Where the text cursor is in the field (characters from the start), or -1.
func cursorIn(_ el: AXUIElement) -> Int {
  guard let v = attr(el, kAXSelectedTextRangeAttribute), CFGetTypeID(v) == AXValueGetTypeID()
  else { return -1 }
  var r = CFRange()
  return AXValueGetValue(v as! AXValue, .cfRange, &r) ? r.location : -1
}

func context(_ id: Int) {
  guard let el = field else { return emit(["id": id, "error": "No text field"]) }
  let window = element(el, kAXWindowAttribute) ?? element(el, kAXTopLevelUIElementAttribute)
  var before: [String] = []
  var after: [String] = []
  var seenField = false
  let splitAtField = selected.isEmpty || selectedInField
  var url: String?
  var visited = 0
  let deadline = Date().addingTimeInterval(2.0)
  func add(_ s: String?) {
    guard let s = s?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return }
    if seenField {
      after.append(s)
    } else if before.last != s {
      before.append(s)
    }
  }
  func walk(_ node: AXUIElement, _ depth: Int) {
    if visited > 8000 || depth > 80 || Date() > deadline { return }
    if seenField && after.joined().count > 2000 { return }
    visited += 1
    // The field splits what's before it from what's after. A selection on a page has no field:
    // the whole window is context.
    if splitAtField && CFEqual(node, el) {
      seenField = true
      return
    }
    let role = str(node, kAXRoleAttribute) ?? ""
    if role == "AXWebArea", url == nil, let u = attr(node, kAXURLAttribute),
      CFGetTypeID(u) == CFURLGetTypeID()
    {
      url = (u as! URL).absoluteString
    }
    switch role {
    case "AXStaticText", "AXTextArea", "AXTextField":
      add(str(node, kAXValueAttribute))
    case "AXHeading", "AXButton", "AXLink":
      add(str(node, kAXTitleAttribute) ?? str(node, kAXDescriptionAttribute))
    case "AXImage":
      add(str(node, kAXDescriptionAttribute))
    default:
      break
    }
    // A link or button's words are in its children too.
    for child in children(node) { walk(child, depth + 1) }
  }
  if let window { walk(window, 0) }
  let beforeText = before.joined(separator: "\n")
  let afterText = after.joined(separator: "\n")
  let pid = fieldPid
  emit([
    "id": id,
    "app": NSRunningApplication(processIdentifier: pid)?.localizedName ?? "",
    "window": window.flatMap { str($0, kAXTitleAttribute) } ?? "",
    "url": url ?? "",
    "value": splitAtField ? (str(el, kAXValueAttribute) ?? "") : "",
    "cursor": cursorIn(el),
    "selection": selected,
    "placeholder": str(el, kAXPlaceholderValueAttribute) ?? "",
    "label": str(el, kAXDescriptionAttribute) ?? str(el, kAXTitleAttribute) ?? "",
    "before": String(beforeText.suffix(12000)),
    "after": String(afterText.prefix(2000)),
  ])
}

// ---------- Typing it in ----------

func key(_ code: CGKeyCode, _ flags: CGEventFlags) {
  let src = CGEventSource(stateID: .combinedSessionState)
  let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true)
  let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false)
  down?.flags = flags
  up?.flags = flags
  down?.post(tap: .cghidEventTap)
  up?.post(tap: .cghidEventTap)
}

/// Pastes the text into the field (apps take a paste like typing, and ⌘Z undoes it), then puts
/// back what was on the clipboard.
func insert(_ id: Int, _ text: String, _ replace: Bool) {
  guard let el = field else { return emit(["id": id, "error": "No text field"]) }
  NSRunningApplication(processIdentifier: fieldPid)?.activate()
  AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  let pb = NSPasteboard.general
  let saved: [NSPasteboardItem] = (pb.pasteboardItems ?? []).map { item in
    let copy = NSPasteboardItem()
    for t in item.types { if let d = item.data(forType: t) { copy.setData(d, forType: t) } }
    return copy
  }
  DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
    pb.clearContents()
    pb.setString(text, forType: .string)
    if replace { key(0, .maskCommand) }  // ⌘A
    DispatchQueue.main.asyncAfter(deadline: .now() + (replace ? 0.08 : 0)) {
      key(9, .maskCommand)  // ⌘V
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
        pb.clearContents()
        if !saved.isEmpty { pb.writeObjects(saved) }
        emit(["id": id, "ok": true])
      }
    }
  }
}

// ---------- Commands ----------

DispatchQueue.global().async {
  while let line = readLine() {
    guard let data = line.data(using: .utf8),
      let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let cmd = msg["cmd"] as? String
    else { continue }
    let id = msg["id"] as? Int ?? 0
    DispatchQueue.main.async {
      switch cmd {
      case "prompt":
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        trusted = AXIsProcessTrustedWithOptions(opts)
        emit(["ev": "trusted", "value": trusted])
      case "context": context(id)
      case "insert":
        insert(id, msg["text"] as? String ?? "", msg["replace"] as? Bool ?? false)
      default: break
      }
    }
  }
  // Rig went away.
  exit(0)
}

Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in poll() }
NSApplication.shared.setActivationPolicy(.prohibited)
RunLoop.main.run()
