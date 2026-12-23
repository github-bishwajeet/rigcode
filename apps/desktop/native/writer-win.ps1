# Rig's writing help on Windows: finds the text field you're typing in (in any app) through
# UI Automation, reads the text around it, and types what the agent wrote into it. Same JSON lines
# on stdin/stdout as the macOS helper (apps/desktop/native/writer-mac.swift). Rectangles are in
# physical pixels; Rig converts them.
param([int]$RigPid = 0)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Web.Extensions

Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Web.Extensions, WindowsBase -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Automation.Text;
using System.Web.Script.Serialization;

public static class RigWriter {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);

  static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 1 << 24 };
  static readonly object OutLock = new object();
  static int rigPid;
  static AutomationElement field;
  /// The selected text, when the button is for a selection; "" for a whole field.
  static string selected = "";
  static bool selectedInField;
  static string lastSent = "";

  /// The text selected in this element, and where it is on screen.
  static string Selection(AutomationElement el, out System.Windows.Rect rect) {
    rect = System.Windows.Rect.Empty;
    try {
      object p;
      if (!el.TryGetCurrentPattern(TextPattern.Pattern, out p)) return null;
      var sel = ((TextPattern)p).GetSelection();
      if (sel.Length == 0) return null;
      var text = sel[0].GetText(20000);
      if (text == null || text.Trim().Length < 2) return null;
      foreach (var r in sel[0].GetBoundingRectangles())
        rect = rect.IsEmpty ? r : System.Windows.Rect.Union(rect, r);
      return text;
    } catch { return null; }
  }

  static void Emit(Dictionary<string, object> o) {
    lock (OutLock) { Console.Out.WriteLine(Json.Serialize(o)); Console.Out.Flush(); }
  }
  static Dictionary<string, object> Rect(System.Windows.Rect r) {
    return new Dictionary<string, object> {
      {"x", (int)r.X}, {"y", (int)r.Y}, {"w", (int)r.Width}, {"h", (int)r.Height} };
  }

  static bool Editable(AutomationElement el) {
    var c = el.Current;
    if (c.IsPassword || !c.IsEnabled) return false;
    if (c.ControlType == ControlType.Edit) return true;
    if (c.ControlType == ControlType.Document || c.ControlType == ControlType.ComboBox) {
      object p;
      if (el.TryGetCurrentPattern(ValuePattern.Pattern, out p))
        return !((ValuePattern)p).Current.IsReadOnly;
      return el.TryGetCurrentPattern(TextPattern.Pattern, out p) && c.IsKeyboardFocusable;
    }
    return false;
  }

  static void Blur() {
    if (lastSent == "blur") return;
    lastSent = "blur";
    Emit(new Dictionary<string, object> { {"ev", "blur"} });
  }

  static void Poll() {
    AutomationElement el;
    try { el = AutomationElement.FocusedElement; } catch { Blur(); return; }
    if (el == null) { Blur(); return; }
    try {
      var c = el.Current;
      // Rig itself (its button, or its own window): leave the last field as it is.
      if (c.ProcessId == rigPid) return;
      if (c.IsPassword) { Blur(); return; }
      bool isField = Editable(el);
      string app = "";
      try { app = System.Diagnostics.Process.GetProcessById(c.ProcessId).ProcessName; } catch {}
      var msg = new Dictionary<string, object> {
        {"ev", "focus"}, {"app", app}, {"pid", c.ProcessId}, {"editable", isField} };
      System.Windows.Rect selRect;
      var sel = Selection(el, out selRect);
      if (sel != null && (!selRect.IsEmpty || isField)) {
        if (selRect.IsEmpty) selRect = c.BoundingRectangle;
        selected = sel;
        selectedInField = isField;
        msg["kind"] = "selection";
        msg["rect"] = Rect(selRect);
      } else if (isField) {
        var rect = c.BoundingRectangle;
        if (rect.IsEmpty || rect.Width < 8 || rect.Height < 8) { Blur(); return; }
        selected = "";
        selectedInField = false;
        msg["kind"] = "field";
        msg["rect"] = Rect(rect);
      } else { Blur(); return; }
      field = el;
      var key = Json.Serialize(msg);
      if (key != lastSent) { lastSent = key; Emit(msg); }
    } catch { Blur(); }
  }

  static AutomationElement TopWindow(AutomationElement el) {
    var walker = TreeWalker.ControlViewWalker;
    var root = AutomationElement.RootElement;
    var node = el;
    while (true) {
      var parent = walker.GetParent(node);
      if (parent == null || parent == root) return node;
      node = parent;
    }
  }

  static void Context(int id) {
    var el = field;
    if (el == null) { Emit(new Dictionary<string, object> { {"id", id}, {"error", "No text field"} }); return; }
    var before = new List<string>();
    var after = new StringBuilder();
    bool seen = false;
    bool split = selected == "" || selectedInField;
    int visited = 0;
    var deadline = DateTime.UtcNow.AddSeconds(2.5);
    var target = el.GetRuntimeId();
    var walker = TreeWalker.ControlViewWalker;
    string url = "";
    Action<string> add = s => {
      if (string.IsNullOrWhiteSpace(s)) return;
      s = s.Trim();
      if (seen) after.AppendLine(s);
      else if (before.Count == 0 || before[before.Count - 1] != s) before.Add(s);
    };
    Action<AutomationElement, int> walk = null;
    walk = (node, depth) => {
      if (visited > 8000 || depth > 80 || DateTime.UtcNow > deadline) return;
      if (seen && after.Length > 2000) return;
      visited++;
      try {
        // The field splits what's before it from what's after. A selection on a page has no
        // field: the whole window is context.
        if (split && Automation.Compare(node.GetRuntimeId(), target)) { seen = true; return; }
        var c = node.Current;
        var t = c.ControlType;
        if (t == ControlType.Text || t == ControlType.Hyperlink || t == ControlType.Button
            || t == ControlType.Header || t == ControlType.HeaderItem || t == ControlType.ListItem
            || t == ControlType.Image) add(c.Name);
        else if (t == ControlType.Edit || t == ControlType.Document) {
          object p;
          if (node.TryGetCurrentPattern(ValuePattern.Pattern, out p)) {
            var v = ((ValuePattern)p).Current.Value;
            // A browser's address bar.
            if (t == ControlType.Edit && url == "" && v != null && v.StartsWith("http")) url = v;
            else add(v);
          } else add(c.Name);
        }
      } catch { return; }
      AutomationElement child = null;
      try { child = walker.GetFirstChild(node); } catch {}
      while (child != null) {
        walk(child, depth + 1);
        try { child = walker.GetNextSibling(child); } catch { child = null; }
      }
    };
    string title = "";
    try { var win = TopWindow(el); title = win.Current.Name; walk(win, 0); } catch {}
    string value = "";
    try {
      object p;
      if (el.TryGetCurrentPattern(ValuePattern.Pattern, out p)) value = ((ValuePattern)p).Current.Value;
      else if (el.TryGetCurrentPattern(TextPattern.Pattern, out p))
        value = ((TextPattern)p).DocumentRange.GetText(20000);
    } catch {}
    string app = "", label = "";
    try {
      app = System.Diagnostics.Process.GetProcessById(el.Current.ProcessId).ProcessName;
      label = el.Current.Name;
    } catch {}
    var b = string.Join("\n", before);
    var a = after.ToString();
    Emit(new Dictionary<string, object> {
      {"id", id}, {"app", app}, {"window", title}, {"url", url},
      {"value", split ? (value ?? "") : ""}, {"selection", selected}, {"cursor", -1},
      {"placeholder", ""}, {"label", label ?? ""},
      {"before", b.Length > 12000 ? b.Substring(b.Length - 12000) : b},
      {"after", a.Length > 2000 ? a.Substring(0, 2000) : a} });
  }

  const byte VK_CONTROL = 0x11, VK_A = 0x41, VK_V = 0x56;
  const uint KEYUP = 0x2;
  static void Chord(byte k) {
    keybd_event(VK_CONTROL, 0, 0, UIntPtr.Zero);
    keybd_event(k, 0, 0, UIntPtr.Zero);
    keybd_event(k, 0, KEYUP, UIntPtr.Zero);
    keybd_event(VK_CONTROL, 0, KEYUP, UIntPtr.Zero);
  }

  /// Pastes the text into the field (Ctrl+Z undoes it), then puts back what was on the clipboard.
  static void Insert(int id, string text, bool replace) {
    var el = field;
    if (el == null) { Emit(new Dictionary<string, object> { {"id", id}, {"error", "No text field"} }); return; }
    try {
      var win = TopWindow(el);
      SetForegroundWindow(new IntPtr(win.Current.NativeWindowHandle));
      el.SetFocus();
    } catch {}
    var t = new Thread(() => {
      System.Windows.Forms.IDataObject saved = null;
      try { saved = System.Windows.Forms.Clipboard.GetDataObject(); } catch {}
      string savedText = null;
      try { if (System.Windows.Forms.Clipboard.ContainsText()) savedText = System.Windows.Forms.Clipboard.GetText(); } catch {}
      Thread.Sleep(150);
      try { System.Windows.Forms.Clipboard.SetText(text); } catch {
        Emit(new Dictionary<string, object> { {"id", id}, {"error", "Couldn't use the clipboard"} });
        return;
      }
      if (replace) { Chord(VK_A); Thread.Sleep(80); }
      Chord(VK_V);
      Thread.Sleep(600);
      try {
        if (savedText != null) System.Windows.Forms.Clipboard.SetText(savedText);
        else if (saved != null) System.Windows.Forms.Clipboard.SetDataObject(saved, true);
        else System.Windows.Forms.Clipboard.Clear();
      } catch {}
      Emit(new Dictionary<string, object> { {"id", id}, {"ok", true} });
    });
    t.SetApartmentState(ApartmentState.STA);
    t.Start();
    t.Join();
  }

  public static void Run(int pid) {
    rigPid = pid;
    SetProcessDPIAware();
    Emit(new Dictionary<string, object> { {"ev", "trusted"}, {"value", true} });
    var work = new System.Collections.Concurrent.BlockingCollection<Action>();
    var worker = new Thread(() => {
      while (true) {
        Action job;
        if (work.TryTake(out job, 250)) { try { job(); } catch {} }
        else { try { Poll(); } catch {} }
      }
    });
    worker.IsBackground = true;
    worker.SetApartmentState(ApartmentState.MTA);
    worker.Start();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      Dictionary<string, object> msg;
      try { msg = Json.Deserialize<Dictionary<string, object>>(line); } catch { continue; }
      if (msg == null || !msg.ContainsKey("cmd")) continue;
      var cmd = msg["cmd"] as string;
      int id = msg.ContainsKey("id") ? Convert.ToInt32(msg["id"]) : 0;
      if (cmd == "context") work.Add(() => Context(id));
      else if (cmd == "insert") {
        var text = msg.ContainsKey("text") ? msg["text"] as string ?? "" : "";
        var replace = msg.ContainsKey("replace") && msg["replace"] is bool && (bool)msg["replace"];
        work.Add(() => Insert(id, text, replace));
      }
    }
  }
}
"@

[RigWriter]::Run($RigPid)
