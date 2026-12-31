param(
  [string]$OutDir = (Join-Path $env:RUNNER_TEMP 'dictation-proof'),
  [string]$InsertModePreferenceFile = 'dictation-insert-text',
  [string]$ReusedInstallerRunId = '',
  [string]$ProofOnly = ''
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$env:NO_COLOR = '1'

$script:reusedInstallerBanner = ''
if (-not [string]::IsNullOrWhiteSpace($ReusedInstallerRunId)) {
  $script:reusedInstallerBanner = "REUSED INSTALLER from run $ReusedInstallerRunId, not a full run"
  Write-Host $script:reusedInstallerBanner
}

$script:proofOnlySet = @{}
if (-not [string]::IsNullOrWhiteSpace($ProofOnly)) {
  foreach ($tok in ($ProofOnly -split ',')) {
    $k = $tok.Trim().ToLowerInvariant()
    if (-not [string]::IsNullOrEmpty($k)) { $script:proofOnlySet[$k] = $true }
  }
}

function Test-PassEnabled([string]$PassKey) {
  if ($script:proofOnlySet.Count -eq 0) { return $true }
  $k = $PassKey.ToLowerInvariant()
  if ($script:proofOnlySet.ContainsKey($k)) { return $true }
  if ($k -eq 'setup' -and ($script:proofOnlySet.ContainsKey('settings') -or $script:proofOnlySet.ContainsKey('pass3'))) {
    return $true
  }
  return $false
}

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$shotsDir = Join-Path $OutDir 'screenshots'
New-Item -ItemType Directory -Path $shotsDir -Force | Out-Null

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase

Add-Type @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class WinProofNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT {
    public int X;
    public int Y;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion U;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  public const uint INPUT_MOUSE = 0;
  public const uint INPUT_KEYBOARD = 1;
  public const uint KEYEVENTF_KEYUP = 0x0002;
  public const uint MOUSEEVENTF_MOVE = 0x0001;
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
  public const uint MOUSEEVENTF_WHEEL = 0x0800;
  public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
  public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

  public const int SM_XVIRTUALSCREEN = 76;
  public const int SM_YVIRTUALSCREEN = 77;
  public const int SM_CXVIRTUALSCREEN = 78;
  public const int SM_CYVIRTUALSCREEN = 79;

  public const int SW_MAXIMIZE = 3;
  public const int SW_MINIMIZE = 6;
  public const int SW_RESTORE = 9;
  public const uint GA_ROOT = 2;
  public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_SHOWWINDOW = 0x0040;
  public const uint WM_SETTEXT = 0x000C;
  public const uint WM_GETTEXT = 0x000D;
  public const uint WM_GETTEXTLENGTH = 0x000E;
  public const uint EM_GETSEL = 0x00B0;
  public const uint EM_SETSEL = 0x00B1;

  public const uint CF_DIB = 8;
  public const uint GMEM_MOVEABLE = 0x0002;

  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT Point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr childAfter, string className, string windowTitle);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, StringBuilder lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll", SetLastError = true)] public static extern bool OpenClipboard(IntPtr hWndNewOwner);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool CloseClipboard();
  [DllImport("user32.dll", SetLastError = true)] public static extern bool EmptyClipboard();
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr GetClipboardData(uint uFormat);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern uint RegisterClipboardFormatW(string lpszFormat);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GlobalLock(IntPtr hMem);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GlobalUnlock(IntPtr hMem);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern UIntPtr GlobalSize(IntPtr hMem);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GlobalFree(IntPtr hMem);

  public static bool SetClipboardCfDib(byte[] dibBytes) {
    if (dibBytes == null || dibBytes.Length == 0) return false;
    if (!OpenClipboard(IntPtr.Zero)) return false;
    try {
      if (!EmptyClipboard()) return false;
      IntPtr hMem = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)dibBytes.Length);
      if (hMem == IntPtr.Zero) return false;
      IntPtr ptr = GlobalLock(hMem);
      if (ptr == IntPtr.Zero) {
        GlobalFree(hMem);
        return false;
      }
      try {
        Marshal.Copy(dibBytes, 0, ptr, dibBytes.Length);
      } finally {
        GlobalUnlock(hMem);
      }
      if (SetClipboardData(CF_DIB, hMem) == IntPtr.Zero) {
        GlobalFree(hMem);
        return false;
      }
      return true;
    } finally {
      CloseClipboard();
    }
  }

  public static byte[] GetClipboardCfDib() {
    if (!OpenClipboard(IntPtr.Zero)) return null;
    try {
      IntPtr hMem = GetClipboardData(CF_DIB);
      if (hMem == IntPtr.Zero) return null;
      ulong size = GlobalSize(hMem).ToUInt64();
      if (size == 0 || size > 64 * 1024 * 1024) return null;
      IntPtr ptr = GlobalLock(hMem);
      if (ptr == IntPtr.Zero) return null;
      try {
        byte[] buf = new byte[(int)size];
        Marshal.Copy(ptr, buf, 0, buf.Length);
        return buf;
      } finally {
        GlobalUnlock(hMem);
      }
    } finally {
      CloseClipboard();
    }
  }

  public static int GetClipboardDwordFormat(string formatName) {
    uint fmt = RegisterClipboardFormatW(formatName);
    if (fmt == 0) return -1;
    if (!OpenClipboard(IntPtr.Zero)) return -1;
    try {
      IntPtr hMem = GetClipboardData(fmt);
      if (hMem == IntPtr.Zero) return -1;
      ulong size = GlobalSize(hMem).ToUInt64();
      if (size < 4) return -1;
      IntPtr ptr = GlobalLock(hMem);
      if (ptr == IntPtr.Zero) return -1;
      try {
        return Marshal.ReadInt32(ptr);
      } finally {
        GlobalUnlock(hMem);
      }
    } finally {
      CloseClipboard();
    }
  }

  public static string GetTitle(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return "";
    var sb = new StringBuilder(512);
    GetWindowText(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }

  public static string GetClassNameStr(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return "";
    var sb = new StringBuilder(256);
    GetClassName(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }

  public static uint GetPid(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return 0;
    uint pid;
    GetWindowThreadProcessId(hWnd, out pid);
    return pid;
  }

  public static IntPtr GetRootWindowAtPoint(int x, int y) {
    POINT pt = new POINT { X = x, Y = y };
    IntPtr hit = WindowFromPoint(pt);
    if (hit == IntPtr.Zero) return IntPtr.Zero;
    IntPtr root = GetAncestor(hit, GA_ROOT);
    return root != IntPtr.Zero ? root : hit;
  }

  public static bool ForceForegroundWindow(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return false;
    if (IsIconic(hWnd)) {
      ShowWindow(hWnd, SW_RESTORE);
    }
    SetForegroundWindow(hWnd);
    if (GetForegroundWindow() == hWnd) return true;

    IntPtr fg = GetForegroundWindow();
    uint curTid = GetCurrentThreadId();
    uint dummyPid;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummyPid) : 0;
    uint targetTid = GetWindowThreadProcessId(hWnd, out dummyPid);
    bool attachedFg = false;
    bool attachedTarget = false;
    try {
      if (fgTid != 0 && fgTid != curTid) {
        attachedFg = AttachThreadInput(curTid, fgTid, true);
      }
      if (targetTid != 0 && targetTid != curTid && targetTid != fgTid) {
        attachedTarget = AttachThreadInput(curTid, targetTid, true);
      }
      if (IsIconic(hWnd)) {
        ShowWindow(hWnd, SW_RESTORE);
      }
      SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
      SetWindowPos(hWnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    } finally {
      if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
      if (attachedFg) AttachThreadInput(curTid, fgTid, false);
    }
    return GetForegroundWindow() == hWnd;
  }

  public static RECT GetClientScreenRect(IntPtr hWnd) {
    RECT cr;
    GetClientRect(hWnd, out cr);
    POINT tl = new POINT { X = cr.Left, Y = cr.Top };
    POINT br = new POINT { X = cr.Right, Y = cr.Bottom };
    ClientToScreen(hWnd, ref tl);
    ClientToScreen(hWnd, ref br);
    return new RECT { Left = tl.X, Top = tl.Y, Right = br.X, Bottom = br.Y };
  }

  public static IntPtr[] VisibleWindowsForPid(uint targetPid) {
    var list = new List<IntPtr>();
    EnumWindows((hwnd, _) => {
      if (!IsWindowVisible(hwnd)) return true;
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      if (pid == targetPid) list.Add(hwnd);
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }

  public static void MoveMouseAbsolute(int x, int y) {
    int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
    int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
    int nx = (int)Math.Round(((x - vx) * 65535.0) / Math.Max(1, vw - 1));
    int ny = (int)Math.Round(((y - vy) * 65535.0) / Math.Max(1, vh - 1));
    var inputs = new INPUT[1];
    inputs[0].type = INPUT_MOUSE;
    inputs[0].U.mi.dx = nx;
    inputs[0].U.mi.dy = ny;
    inputs[0].U.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void ClickLeft() {
    var inputs = new INPUT[2];
    inputs[0].type = INPUT_MOUSE;
    inputs[0].U.mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
    inputs[1].type = INPUT_MOUSE;
    inputs[1].U.mi.dwFlags = MOUSEEVENTF_LEFTUP;
    SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void ScrollMouseWheel(int x, int y, int delta) {
    MoveMouseAbsolute(x, y);
    Thread.Sleep(40);
    var inputs = new INPUT[1];
    inputs[0].type = INPUT_MOUSE;
    inputs[0].U.mi.mouseData = unchecked((uint)delta);
    inputs[0].U.mi.dwFlags = MOUSEEVENTF_WHEEL;
    SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void PressEscape() {
    const ushort VK_ESCAPE = 0x1B;
    var inputs = new INPUT[2];
    inputs[0].type = INPUT_KEYBOARD; inputs[0].U.ki.wVk = VK_ESCAPE;
    inputs[1].type = INPUT_KEYBOARD; inputs[1].U.ki.wVk = VK_ESCAPE; inputs[1].U.ki.dwFlags = KEYEVENTF_KEYUP;
    SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void PressCtrlAltSpace() {
    const ushort VK_CONTROL = 0x11;
    const ushort VK_MENU = 0x12;
    const ushort VK_SPACE = 0x20;
    var down = new INPUT[3];
    down[0].type = INPUT_KEYBOARD; down[0].U.ki.wVk = VK_CONTROL;
    down[1].type = INPUT_KEYBOARD; down[1].U.ki.wVk = VK_MENU;
    down[2].type = INPUT_KEYBOARD; down[2].U.ki.wVk = VK_SPACE;
    SendInput(3, down, Marshal.SizeOf(typeof(INPUT)));
    Thread.Sleep(50);
    var up = new INPUT[3];
    up[0].type = INPUT_KEYBOARD; up[0].U.ki.wVk = VK_SPACE; up[0].U.ki.dwFlags = KEYEVENTF_KEYUP;
    up[1].type = INPUT_KEYBOARD; up[1].U.ki.wVk = VK_MENU; up[1].U.ki.dwFlags = KEYEVENTF_KEYUP;
    up[2].type = INPUT_KEYBOARD; up[2].U.ki.wVk = VK_CONTROL; up[2].U.ki.dwFlags = KEYEVENTF_KEYUP;
    SendInput(3, up, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void PressCtrlV() {
    const ushort VK_CONTROL = 0x11;
    const ushort VK_V = 0x56;
    var down = new INPUT[2];
    down[0].type = INPUT_KEYBOARD; down[0].U.ki.wVk = VK_CONTROL;
    down[1].type = INPUT_KEYBOARD; down[1].U.ki.wVk = VK_V;
    SendInput(2, down, Marshal.SizeOf(typeof(INPUT)));
    Thread.Sleep(40);
    var up = new INPUT[2];
    up[0].type = INPUT_KEYBOARD; up[0].U.ki.wVk = VK_V; up[0].U.ki.dwFlags = KEYEVENTF_KEYUP;
    up[1].type = INPUT_KEYBOARD; up[1].U.ki.wVk = VK_CONTROL; up[1].U.ki.dwFlags = KEYEVENTF_KEYUP;
    SendInput(2, up, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void PressCtrlShiftV() {
    const ushort VK_CONTROL = 0x11;
    const ushort VK_SHIFT = 0x10;
    const ushort VK_V = 0x56;
    var down = new INPUT[3];
    down[0].type = INPUT_KEYBOARD; down[0].U.ki.wVk = VK_CONTROL;
    down[1].type = INPUT_KEYBOARD; down[1].U.ki.wVk = VK_SHIFT;
    down[2].type = INPUT_KEYBOARD; down[2].U.ki.wVk = VK_V;
    SendInput(3, down, Marshal.SizeOf(typeof(INPUT)));
    Thread.Sleep(50);
    var up = new INPUT[3];
    up[0].type = INPUT_KEYBOARD; up[0].U.ki.wVk = VK_V; up[0].U.ki.dwFlags = KEYEVENTF_KEYUP;
    up[1].type = INPUT_KEYBOARD; up[1].U.ki.wVk = VK_SHIFT; up[1].U.ki.dwFlags = KEYEVENTF_KEYUP;
    up[2].type = INPUT_KEYBOARD; up[2].U.ki.wVk = VK_CONTROL; up[2].U.ki.dwFlags = KEYEVENTF_KEYUP;
    SendInput(3, up, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void PressVirtualKey(ushort vk) {
    var inputs = new INPUT[2];
    inputs[0].type = INPUT_KEYBOARD; inputs[0].U.ki.wVk = vk;
    inputs[1].type = INPUT_KEYBOARD; inputs[1].U.ki.wVk = vk; inputs[1].U.ki.dwFlags = KEYEVENTF_KEYUP;
    SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void PressWinN() {
    const ushort VK_LWIN = 0x5B;
    const ushort VK_N = 0x4E;
    var down = new INPUT[2];
    down[0].type = INPUT_KEYBOARD; down[0].U.ki.wVk = VK_LWIN;
    down[1].type = INPUT_KEYBOARD; down[1].U.ki.wVk = VK_N;
    SendInput(2, down, Marshal.SizeOf(typeof(INPUT)));
    Thread.Sleep(60);
    var up = new INPUT[2];
    up[0].type = INPUT_KEYBOARD; up[0].U.ki.wVk = VK_N; up[0].U.ki.dwFlags = KEYEVENTF_KEYUP;
    up[1].type = INPUT_KEYBOARD; up[1].U.ki.wVk = VK_LWIN; up[1].U.ki.dwFlags = KEYEVENTF_KEYUP;
    SendInput(2, up, Marshal.SizeOf(typeof(INPUT)));
  }

  public static string ReadClassicEditText(IntPtr notepadHwnd) {
    IntPtr edit = FindWindowEx(notepadHwnd, IntPtr.Zero, "Edit", null);
    if (edit == IntPtr.Zero) {
      edit = FindWindowEx(notepadHwnd, IntPtr.Zero, "RichEditD2DPT", null);
    }
    if (edit == IntPtr.Zero) return null;
    int len = SendMessage(edit, WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero).ToInt32();
    var sb = new StringBuilder(len + 2);
    SendMessage(edit, WM_GETTEXT, (IntPtr)(len + 1), sb);
    return sb.ToString();
  }

  public static bool SetClassicEditText(IntPtr notepadHwnd, string text) {
    IntPtr edit = FindWindowEx(notepadHwnd, IntPtr.Zero, "Edit", null);
    if (edit == IntPtr.Zero) return false;
    SendMessage(edit, WM_SETTEXT, IntPtr.Zero, new StringBuilder(text));
    SendMessage(edit, EM_SETSEL, IntPtr.Zero, IntPtr.Zero);
    return true;
  }

  public static int GetEditCaretIndex(IntPtr notepadHwnd) {
    IntPtr edit = FindWindowEx(notepadHwnd, IntPtr.Zero, "Edit", null);
    if (edit == IntPtr.Zero) return -1;
    int sel = SendMessage(edit, EM_GETSEL, IntPtr.Zero, IntPtr.Zero).ToInt32();
    return sel & 0xFFFF;
  }
}

public sealed class FocusWatcher {
  private readonly IntPtr expectedHwnd;
  private readonly string logPath;
  private readonly object gate = new object();
  private readonly List<string> violations = new List<string>();
  private volatile bool running;
  private volatile string step = "init";
  private Thread worker;

  public FocusWatcher(IntPtr expectedHwnd, string logPath) {
    this.expectedHwnd = expectedHwnd;
    this.logPath = logPath;
  }

  public void SetStep(string nextStep) {
    this.step = nextStep ?? "";
  }

  public void Start() {
    if (running) return;
    running = true;
    worker = new Thread(Loop) { IsBackground = true, Name = "focus-watcher" };
    worker.Start();
  }

  private void Loop() {
    IntPtr lastHwnd = new IntPtr(-1);
    while (running) {
      IntPtr fg = WinProofNative.GetForegroundWindow();
      long ts = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
      string currentStep = this.step;
      if (fg != lastHwnd) {
        lastHwnd = fg;
        uint pid = WinProofNative.GetPid(fg);
        string title = WinProofNative.GetTitle(fg);
        string line = string.Format(
          "ts_ms={0} step={1} expected_hwnd={2} actual_hwnd={3} pid={4} title=\"{5}\"",
          ts, currentStep, expectedHwnd, fg, pid, title
        );
        try { File.AppendAllText(logPath, line + Environment.NewLine); } catch { }
      }
      if (fg != expectedHwnd) {
        uint pid = WinProofNative.GetPid(fg);
        string title = WinProofNative.GetTitle(fg);
        string entry = string.Format(
          "ts_ms={0} step={1} expected_hwnd={2} actual_hwnd={3} pid={4} title=\"{5}\"",
          ts, currentStep, expectedHwnd, fg, pid, title
        );
        lock (gate) {
          if (violations.Count < 100) violations.Add(entry);
        }
      }
      Thread.Sleep(5);
    }
  }

  public string[] StopAndCollect() {
    running = false;
    if (worker != null) {
      worker.Join(2000);
      worker = null;
    }
    lock (gate) {
      return violations.ToArray();
    }
  }
}

public sealed class StallEvent {
  public long BeginMs { get; set; }
  public long EndMs { get; set; }
  public long GapMs { get; set; }
  public string Step { get; set; }
}

public sealed class StallWatcher {
  private readonly string logPath;
  private readonly object gate = new object();
  private readonly List<StallEvent> events = new List<StallEvent>();
  private volatile bool running;
  private volatile string step = "init";
  private Thread worker;

  public StallWatcher(string logPath) {
    this.logPath = logPath;
  }

  public void SetStep(string nextStep) {
    this.step = nextStep ?? "";
  }

  public void Start() {
    if (running) return;
    running = true;
    worker = new Thread(Loop) { IsBackground = true, Name = "stall-watcher" };
    worker.Start();
  }

  private void Loop() {
    var sw = Stopwatch.StartNew();
    long lastTicks = sw.ElapsedTicks;
    double ticksToMs = 1000.0 / Stopwatch.Frequency;
    while (running) {
      Thread.Sleep(5);
      long nowTicks = sw.ElapsedTicks;
      long endUtcMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
      double elapsedMs = (nowTicks - lastTicks) * ticksToMs;
      lastTicks = nowTicks;
      long gapMs = (long)Math.Round(elapsedMs);
      if (gapMs > 50) {
        long beginUtcMs = endUtcMs - gapMs;
        string curStep = this.step;
        var ev = new StallEvent {
          BeginMs = beginUtcMs,
          EndMs = endUtcMs,
          GapMs = gapMs,
          Step = curStep
        };
        lock (gate) {
          events.Add(ev);
        }
        string line = string.Format(
          "begin_ms={0} end_ms={1} gap_ms={2} step={3}",
          beginUtcMs, endUtcMs, gapMs, curStep
        );
        try { File.AppendAllText(logPath, line + Environment.NewLine); } catch { }
      }
    }
  }

  public StallEvent[] GetSnapshot() {
    lock (gate) {
      return events.ToArray();
    }
  }

  public StallEvent[] StopAndCollect() {
    running = false;
    if (worker != null) {
      worker.Join(2000);
      worker = null;
    }
    lock (gate) {
      return events.ToArray();
    }
  }
}
'@

$script:stepResults = [System.Collections.Generic.List[object]]::new()
$script:shotIndex = 0
$script:focusLogPath = Join-Path $OutDir 'focus.log'
$script:stallsLogPath = Join-Path $OutDir 'stalls.log'
# Fixed before the run: minimum measured stall gap (strictly > 200 ms) required to allow a single repeat.
$script:STALL_REPEAT_MIN_GAP_MS = 200
$script:LATE_HOLD_MIN_MS = 300
$script:stallRepeatUsed = $false
$script:stallWatcher = [StallWatcher]::new($script:stallsLogPath)
$script:stallWatcher.SetStep('init')
$script:stallWatcher.Start()
$script:stallEvents = @()
# In the user's own data folder, beside the app's other files.
$script:proofLogDir = Join-Path $env:LOCALAPPDATA 'dictation-proof'
New-Item -ItemType Directory -Path $script:proofLogDir -Force | Out-Null
$script:proofLogPath = Join-Path $script:proofLogDir 'dictation-proof.log'
$script:desktopLogPath = Join-Path $env:APPDATA 'legal.stella.desktop\logs\desktop.log'
$script:watcher = $null
$script:appProc = $null
$script:notepadProc = $null
$script:collapsedBarWidth = 0.0
$script:proofBaseText = 'Sample dictation text for verification.'
$script:lastClickError = ''
$script:lastSettingsOpenError = ''
$script:setupFinishedOk = $false

function Capture-VirtualScreenBitmap {
  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = [System.Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bounds.Size)
  } finally {
    $g.Dispose()
  }
  return [pscustomobject]@{
    Bitmap = $bmp
    OriginX = $bounds.Left
    OriginY = $bounds.Top
  }
}

function Compare-ScreenRegionChanged([object]$BeforeCap, [object]$AfterCap, [WinProofNative+RECT]$Rect) {
  $bmpA = $BeforeCap.Bitmap
  $bmpB = $AfterCap.Bitmap
  $x0 = [Math]::Max(0, $Rect.Left - $BeforeCap.OriginX)
  $y0 = [Math]::Max(0, $Rect.Top - $BeforeCap.OriginY)
  $x1 = [Math]::Min($bmpA.Width, $Rect.Right - $BeforeCap.OriginX)
  $y1 = [Math]::Min($bmpA.Height, $Rect.Bottom - $BeforeCap.OriginY)
  if ($x1 -le $x0 -or $y1 -le $y0) {
    return [pscustomobject]@{ Total = 0; Changed = 0 }
  }
  $total = 0
  $changed = 0
  for ($y = $y0; $y -lt $y1; $y += 2) {
    for ($x = $x0; $x -lt $x1; $x += 2) {
      $total++
      if ($bmpA.GetPixel($x, $y).ToArgb() -ne $bmpB.GetPixel($x, $y).ToArgb()) {
        $changed++
      }
    }
  }
  return [pscustomobject]@{ Total = $total; Changed = $changed }
}

function Save-Screenshot([string]$Label) {
  $script:shotIndex++
  $safe = ($Label -replace '[^a-zA-Z0-9_-]+', '-').Trim('-').ToLowerInvariant()
  $path = Join-Path $shotsDir ("{0:D2}-{1}.png" -f $script:shotIndex, $safe)
  try {
    $cap = Capture-VirtualScreenBitmap
    try {
      $cap.Bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    } finally {
      $cap.Bitmap.Dispose()
    }
  } catch {
    Write-Host "  (screenshot failed for $Label : $($_.Exception.Message))"
  }
}

function Record-Step(
  [string]$Name,
  [ValidateSet('PASS', 'PASS after a measured stall', 'FAIL', 'NOT DRIVEN', 'NOT RUN')][string]$Status,
  [string]$Reason
) {
  $script:stepResults.Add([pscustomobject]@{
    Name = $Name
    Status = $Status
    Reason = $Reason
  })
  Write-Host ("{0,-10} {1} -- {2}" -f $Status, $Name, $Reason)
  Save-Screenshot "$Name-$Status"
}

function Set-FocusStep([string]$StepLabel) {
  if ($null -ne $script:watcher) { $script:watcher.SetStep($StepLabel) }
  if ($null -ne $script:stallWatcher) { $script:stallWatcher.SetStep($StepLabel) }
}

function Start-FocusWatch([IntPtr]$ExpectedHwnd, [string]$InitialStep) {
  Stop-FocusWatch | Out-Null
  $script:watcher = [FocusWatcher]::new($ExpectedHwnd, $script:focusLogPath)
  $script:watcher.SetStep($InitialStep)
  $script:watcher.Start()
  if ($null -ne $script:stallWatcher) { $script:stallWatcher.SetStep($InitialStep) }
}

function Stop-FocusWatch {
  if ($null -eq $script:watcher) { return @() }
  $v = @($script:watcher.StopAndCollect())
  $script:watcher = $null
  return $v
}

function Get-FileLinesSafe([string]$Path) {
  if (-not (Test-Path $Path)) { return @() }
  $lines = @(Get-Content -Path $Path -ErrorAction SilentlyContinue)
  return $lines
}

function Get-ProofLogLines {
  return Get-FileLinesSafe $script:proofLogPath
}

function Get-DesktopLogLines {
  return Get-FileLinesSafe $script:desktopLogPath
}

function Find-DesktopLogMatchSince([int]$StartLine, [string[]]$RequiredSubstrings) {
  $lines = @(Get-DesktopLogLines)
  for ($i = $StartLine; $i -lt $lines.Count; $i++) {
    $line = $lines[$i]
    $allMatch = $true
    foreach ($sub in $RequiredSubstrings) {
      if (-not $line.Contains($sub)) { $allMatch = $false; break }
    }
    if ($allMatch) { return $line }
  }
  return $null
}

function Get-LatestOpenStreamCount {
  $lines = @(Get-ProofLogLines)
  for ($i = $lines.Count - 1; $i -ge 0; $i--) {
    if ($lines[$i] -match 'open_streams=(\d+)') {
      return [int]$Matches[1]
    }
  }
  return -1
}

function Get-TranscribedSince([int]$StartLine) {
  $lines = @(Get-ProofLogLines)
  $parts = [System.Collections.Generic.List[string]]::new()
  for ($i = $StartLine; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match 'worker_transcribe samples=\d+ text=(.+)$') {
      $parts.Add($Matches[1])
    }
  }
  return ($parts -join ' ')
}

function Get-LatestPreviewRegionsSince([int]$StartLine) {
  $lines = @(Get-ProofLogLines)
  for ($i = $lines.Count - 1; $i -ge $StartLine; $i--) {
    if ($lines[$i] -match 'preview_regions origin=([^ ]+) regions=(.*)$') {
      return [pscustomobject]@{
        Origin = $Matches[1]
        Regions = $Matches[2]
        LineIndex = $i
      }
    }
  }
  return $null
}

function Wait-Until([int]$TimeoutMs, [string]$StepLabel, [scriptblock]$Predicate) {
  Set-FocusStep $StepLabel
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
    if (& $Predicate) { return $true }
    Start-Sleep -Milliseconds 50
  }
  return (& $Predicate)
}

function Wait-AppStartedAndMinimized([int]$DesktopLogStart) {
  $started = Wait-Until 60000 'startup' {
    $hasProof = (Test-Path $script:proofLogPath) -and ((Get-Content $script:proofLogPath -Raw -ErrorAction SilentlyContinue) -match 'proof_enabled')
    $hasDesktop = $null -ne (Find-DesktopLogMatchSince $DesktopLogStart @('stella desktop started'))
    $hasProof -and $hasDesktop
  }
  if (-not $started) {
    $exitInfo = if ($script:appProc.HasExited) { "exited=True exit_code=$($script:appProc.ExitCode)" } else { 'exited=False' }
    return [pscustomobject]@{
      Ok = $false
      Reason = "App did not log both proof_enabled and 'stella desktop started' within 60s ($exitInfo)"
    }
  }
  $mainHwnd = [IntPtr]::Zero
  $visible = Wait-Until 15000 'startup-window' {
    $wins = @([WinProofNative]::VisibleWindowsForPid([uint32]$script:appProc.Id))
    foreach ($w in $wins) {
      $r = [WinProofNative+RECT]::new()
      if ([WinProofNative]::GetWindowRect($w, [ref]$r)) {
        $wWidth = $r.Right - $r.Left
        $wHeight = $r.Bottom - $r.Top
        $title = [WinProofNative]::GetTitle($w)
        if ($title -eq 'stella desktop' -or ($wWidth -ge 300 -and $wHeight -ge 250)) {
          $script:foundMainHwnd = $w
          return $true
        }
      }
    }
    return $false
  }
  if (-not $visible) {
    return [pscustomobject]@{ Ok = $false; Reason = 'Main window did not become visible within 15s after startup' }
  }
  $mainHwnd = $script:foundMainHwnd
  [void][WinProofNative]::ShowWindow($mainHwnd, [WinProofNative]::SW_MINIMIZE)
  $minimized = Wait-Until 5000 'startup-minimize' {
    [WinProofNative]::IsIconic($mainHwnd) -or (-not [WinProofNative]::IsWindowVisible($mainHwnd))
  }
  Start-Sleep -Milliseconds 300
  if (-not $minimized) {
    return [pscustomobject]@{ Ok = $false; Reason = "Main window hwnd=$mainHwnd did not minimize" }
  }
  return [pscustomobject]@{ Ok = $true; Reason = "Started and minimized main window hwnd=$mainHwnd" }
}

function Find-AppButtonByName([int]$AppPid, [string]$ButtonName) {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $pidCond = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $AppPid)
  $btnCond = [System.Windows.Automation.AndCondition]::new(
    [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Button),
    [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::NameProperty,
      $ButtonName)
  )
  foreach ($win in @($root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCond))) {
    try {
      $btn = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
      if ($null -ne $btn) {
        $rect = $btn.Current.BoundingRectangle
        if (-not $rect.IsEmpty -and $rect.Width -gt 0 -and $rect.Height -gt 0) {
          return [pscustomobject]@{
            WindowHwnd = [IntPtr]$win.Current.NativeWindowHandle
            Rect = $rect
          }
        }
      }
    } catch [System.Windows.Automation.ElementNotAvailableException] {
      continue
    }
  }
  return $null
}

function Get-AllAppButtonNames([int]$AppPid) {
  $names = [System.Collections.Generic.List[string]]::new()
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $pidCond = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $AppPid)
  $btnCond = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Button)
  foreach ($win in @($root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCond))) {
    try {
      foreach ($btn in @($win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond))) {
        try {
          $n = $btn.Current.Name
          if (-not [string]::IsNullOrWhiteSpace($n)) { $names.Add($n) }
        } catch [System.Windows.Automation.ElementNotAvailableException] {
          continue
        }
      }
    } catch [System.Windows.Automation.ElementNotAvailableException] {
      continue
    }
  }
  return ($names -join ', ')
}

function Get-AllAppButtonRects([IntPtr]$BarHwnd) {
  $rects = [System.Collections.Generic.List[object]]::new()
  try {
    $win = [System.Windows.Automation.AutomationElement]::FromHandle($BarHwnd)
    $btnCond = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Button)
    foreach ($btn in @($win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond))) {
      try {
        $r = $btn.Current.BoundingRectangle
        if (-not $r.IsEmpty -and $r.Width -gt 0 -and $r.Height -gt 0) {
          $rects.Add($r)
        }
      } catch [System.Windows.Automation.ElementNotAvailableException] {
        continue
      }
    }
  } catch {
  }
  return $rects.ToArray()
}

function Move-PointerSmoothly([int]$FromX, [int]$FromY, [int]$ToX, [int]$ToY, [int]$Steps, [string]$StepLabel) {
  Set-FocusStep $StepLabel
  for ($i = 1; $i -le $Steps; $i++) {
    $x = [int][Math]::Round($FromX + (($ToX - $FromX) * $i / $Steps))
    $y = [int][Math]::Round($FromY + (($ToY - $FromY) * $i / $Steps))
    [WinProofNative]::MoveMouseAbsolute($x, $y)
    Start-Sleep -Milliseconds 35
  }
}

function Click-ScreenPoint([int]$X, [int]$Y, [string]$StepLabel) {
  Set-FocusStep $StepLabel
  [WinProofNative]::MoveMouseAbsolute($X, $Y)
  Start-Sleep -Milliseconds 180
  [WinProofNative]::ClickLeft()
  Start-Sleep -Milliseconds 120
}

function Parse-LoggedRegions([object]$LoggedRegions) {
  $result = [System.Collections.Generic.List[object]]::new()
  if ($null -eq $LoggedRegions -or [string]::IsNullOrWhiteSpace($LoggedRegions.Regions)) {
    return $result.ToArray()
  }
  $ox = 0.0; $oy = 0.0; $scale = 1.0
  if ($LoggedRegions.Origin -match '^([0-9.\-]+),([0-9.\-]+),([0-9.\-]+)$') {
    $ox = [double]$Matches[1]
    $oy = [double]$Matches[2]
    $scale = [double]$Matches[3]
  }
  foreach ($part in @($LoggedRegions.Regions -split ';')) {
    if ($part -match '^([0-9.\-]+),([0-9.\-]+),([0-9.\-]+),([0-9.\-]+)$') {
      $rx = [double]$Matches[1]
      $ry = [double]$Matches[2]
      $rw = [double]$Matches[3]
      $rh = [double]$Matches[4]
      $result.Add([pscustomobject]@{
        LocalX = $rx; LocalY = $ry; LocalW = $rw; LocalH = $rh
        OriginX = $ox; OriginY = $oy; Scale = $scale
        ScreenLeft = [int][Math]::Floor(($ox + $rx) * $scale)
        ScreenTop = [int][Math]::Floor(($oy + $ry) * $scale)
        ScreenRight = [int][Math]::Ceiling(($ox + $rx + $rw) * $scale)
        ScreenBottom = [int][Math]::Ceiling(($oy + $ry + $rh) * $scale)
      })
    }
  }
  return $result.ToArray()
}

function Convert-LoggedRegionsToScreen([WinProofNative+RECT]$BarRect, [object]$LoggedRegions) {
  $result = [System.Collections.Generic.List[object]]::new()
  if ($null -eq $LoggedRegions -or [string]::IsNullOrWhiteSpace($LoggedRegions.Regions)) {
    return $result.ToArray()
  }
  $scale = 1.0
  if ($LoggedRegions.Origin -match '^([0-9.\-]+),([0-9.\-]+),([0-9.\-]+)$') {
    $scale = [double]$Matches[3]
  }
  foreach ($part in @($LoggedRegions.Regions -split ';')) {
    if ($part -match '^([0-9.\-]+),([0-9.\-]+),([0-9.\-]+),([0-9.\-]+)$') {
      $rx = [double]$Matches[1]
      $ry = [double]$Matches[2]
      $rw = [double]$Matches[3]
      $rh = [double]$Matches[4]
      $result.Add([pscustomobject]@{
        Left = [int][Math]::Floor($BarRect.Left + $rx * $scale)
        Top = [int][Math]::Floor($BarRect.Top + $ry * $scale)
        Right = [int][Math]::Ceiling($BarRect.Left + ($rx + $rw) * $scale)
        Bottom = [int][Math]::Ceiling($BarRect.Top + ($ry + $rh) * $scale)
      })
    }
  }
  return $result.ToArray()
}

function Hover-BarToRevealControls([int]$PassLogStart, [string]$StepLabel) {
  $initial = Get-LatestPreviewRegionsSince $PassLogStart
  if ($null -eq $initial) { return [pscustomobject]@{ Expanded = $false; InitialWidth = 0; ExpandedWidth = 0 } }
  $parsed = @(Parse-LoggedRegions $initial)
  if ($parsed.Count -eq 0) { return [pscustomobject]@{ Expanded = $false; InitialWidth = 0; ExpandedWidth = 0 } }
  $cap = $parsed[0]
  if ($script:collapsedBarWidth -le 0.0) {
    $script:collapsedBarWidth = $cap.LocalW
  }
  $cx = [int](($cap.ScreenLeft + $cap.ScreenRight) / 2)
  $cy = [int](($cap.ScreenTop + $cap.ScreenBottom) / 2)
  $initialW = $cap.LocalW
  $targetW = $script:collapsedBarWidth + 30.0
  Move-PointerSmoothly ($cx - 120) $cy $cx $cy 6 $StepLabel
  Start-Sleep -Milliseconds 150
  # Nudge inside the capsule after track_pointer enables cursor events so WebView2 gets pointerenter/:hover
  Move-PointerSmoothly ($cx - 10) $cy ($cx + 10) $cy 4 $StepLabel
  $script:latestExpandedWidth = $initialW
  $expanded = Wait-Until 4000 $StepLabel {
    $latest = Get-LatestPreviewRegionsSince $PassLogStart
    if ($null -eq $latest) { return $false }
    $cur = @(Parse-LoggedRegions $latest)
    if ($cur.Count -eq 0) { return $false }
    $script:latestExpandedWidth = $cur[0].LocalW
    return ($cur[0].LocalW -gt $targetW)
  }
  return [pscustomobject]@{
    Expanded = $expanded
    InitialWidth = $initialW
    ExpandedWidth = $script:latestExpandedWidth
  }
}

function Read-NotepadText([IntPtr]$Hwnd) {
  $classic = [WinProofNative]::ReadClassicEditText($Hwnd)
  if ($null -ne $classic) { return $classic }
  try {
    $el = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd)
    $docCond = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Document)
    $doc = $el.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $docCond)
    if ($null -ne $doc) {
      $pattern = $null
      if ($doc.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
        return $pattern.DocumentRange.GetText(-1)
      }
      if ($doc.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
        return $pattern.Current.Value
      }
    }
  } catch {
    return ''
  }
  return ''
}

function Compare-ExactDictatedText([string]$Actual, [string]$Expected) {
  if ([string]::IsNullOrEmpty($Expected)) {
    return [pscustomobject]@{ Ok = $false; Detail = 'no expected text recorded from worker' }
  }
  if ($Actual -ceq $Expected) {
    return [pscustomobject]@{ Ok = $true; Detail = "exact match (len=$($Actual.Length))" }
  }
  if ($Actual -ceq ($Expected + ' ')) {
    return [pscustomobject]@{ Ok = $true; Detail = "exact match plus one trailing space (len=$($Actual.Length))" }
  }
  if ($Actual -ceq ($Expected + "`r`n") -or $Actual -ceq ($Expected + "`n")) {
    return [pscustomobject]@{ Ok = $true; Detail = "exact match plus one trailing line break (len=$($Actual.Length))" }
  }
  return [pscustomobject]@{ Ok = $false; Detail = "expected '$Expected', got '$Actual'" }
}

function Build-HtmlClipboardFragment([string]$HtmlBody) {
  $prefix = "Version:0.9`r`nStartHTML:0000000000`r`nEndHTML:0000000000`r`nStartFragment:0000000000`r`nEndFragment:0000000000`r`n"
  $htmlStart = "<html><body><!--StartFragment-->"
  $htmlEnd = "<!--EndFragment--></body></html>"
  $startHtml = $prefix.Length
  $startFrag = $startHtml + $htmlStart.Length
  $endFrag = $startFrag + [Text.Encoding]::UTF8.GetByteCount($HtmlBody)
  $endHtml = $endFrag + $htmlEnd.Length
  $header = "Version:0.9`r`nStartHTML:{0:D10}`r`nEndHTML:{1:D10}`r`nStartFragment:{2:D10}`r`nEndFragment:{3:D10}`r`n" -f $startHtml, $endHtml, $startFrag, $endFrag
  return "$header$htmlStart$HtmlBody$htmlEnd"
}

function New-SyntheticCfDibBytes {
  $w = 16
  $h = 16
  $pixelBytes = $w * $h * 4
  $ms = [System.IO.MemoryStream]::new(40 + $pixelBytes)
  $bw = [System.IO.BinaryWriter]::new($ms)
  try {
    $bw.Write([uint32]40)          # biSize
    $bw.Write([int32]$w)           # biWidth
    $bw.Write([int32]$h)           # biHeight
    $bw.Write([uint16]1)           # biPlanes
    $bw.Write([uint16]32)          # biBitCount
    $bw.Write([uint32]0)           # biCompression (BI_RGB)
    $bw.Write([uint32]$pixelBytes) # biSizeImage
    $bw.Write([int32]0)            # biXPelsPerMeter
    $bw.Write([int32]0)            # biYPelsPerMeter
    $bw.Write([uint32]0)           # biClrUsed
    $bw.Write([uint32]0)           # biClrImportant
    for ($y = 0; $y -lt $h; $y++) {
      for ($x = 0; $x -lt $w; $x++) {
        if ((($x + $y) % 2) -eq 0) {
          $bw.Write([byte]180); $bw.Write([byte]90); $bw.Write([byte]20); $bw.Write([byte]255)
        } else {
          $bw.Write([byte]240); $bw.Write([byte]230); $bw.Write([byte]220); $bw.Write([byte]255)
        }
      }
    }
    $bw.Flush()
    return ,$ms.ToArray()
  } finally {
    $bw.Dispose()
    $ms.Dispose()
  }
}

function Compare-ByteArraysEqual([byte[]]$A, [byte[]]$B) {
  if ($null -eq $A -or $null -eq $B) { return $false }
  if ($A.Length -ne $B.Length) { return $false }
  for ($i = 0; $i -lt $A.Length; $i++) {
    if ($A[$i] -ne $B[$i]) { return $false }
  }
  return $true
}

function Get-BitmapPixelHash([System.Drawing.Image]$Img) {
  $bmp = [System.Drawing.Bitmap]::new($Img)
  try {
    $ms = [System.IO.MemoryStream]::new()
    try {
      for ($y = 0; $y -lt $bmp.Height; $y++) {
        for ($x = 0; $x -lt $bmp.Width; $x++) {
          $c = $bmp.GetPixel($x, $y)
          $ms.WriteByte($c.R); $ms.WriteByte($c.G); $ms.WriteByte($c.B); $ms.WriteByte($c.A)
        }
      }
      $sha = [System.Security.Cryptography.SHA256]::Create()
      try {
        return [BitConverter]::ToString($sha.ComputeHash($ms.ToArray())) -replace '-', ''
      } finally {
        $sha.Dispose()
      }
    } finally {
      $ms.Dispose()
    }
  } finally {
    $bmp.Dispose()
  }
}

function Start-FreshNotepad {
  Stop-FocusWatch | Out-Null
  if ($null -ne $script:notepadProc -and -not $script:notepadProc.HasExited) {
    Stop-Process -Id $script:notepadProc.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 300
  }
  $script:notepadProc = Start-Process -FilePath 'notepad.exe' -PassThru
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  $hwnd = [IntPtr]::Zero
  while ([DateTime]::UtcNow -lt $deadline) {
    $script:notepadProc.Refresh()
    if ($script:notepadProc.MainWindowHandle -ne [IntPtr]::Zero) {
      $hwnd = $script:notepadProc.MainWindowHandle
      break
    }
    Start-Sleep -Milliseconds 100
  }
  if ($hwnd -eq [IntPtr]::Zero) {
    return [IntPtr]::Zero
  }
  [void][WinProofNative]::ShowWindow($hwnd, [WinProofNative]::SW_MAXIMIZE)
  if (Ensure-ForegroundWindow $hwnd 'notepad-foreground') {
    Start-Sleep -Milliseconds 250
    if ([WinProofNative]::GetForegroundWindow() -eq $hwnd) {
      return $hwnd
    }
  }
  return [IntPtr]::Zero
}

function Point-InRect([int]$X, [int]$Y, [int]$L, [int]$T, [int]$R, [int]$B) {
  return ($X -ge $L -and $X -le $R -and $Y -ge $T -and $Y -le $B)
}

function Test-ClipboardDeviceOnlyMarks {
  $hist = [WinProofNative]::GetClipboardDwordFormat('CanIncludeInClipboardHistory')
  $cloud = [WinProofNative]::GetClipboardDwordFormat('CanUploadToCloudClipboard')
  return @{
    Ok      = ($hist -eq 0 -and $cloud -eq 0)
    History = $hist
    Cloud   = $cloud
  }
}

function Wait-PasteHoldRestoreLog([int]$DesktopStart, [int]$TimeoutMs = 8000) {
  return Wait-Until $TimeoutMs 'paste-hold-log' {
    ($null -ne (Find-DesktopLogMatchSince $DesktopStart @('method=pasted'))) -and
    ($null -ne (Find-DesktopLogMatchSince $DesktopStart @('dictation late paste ended', 'clipboard=Restored')))
  }
}

function Log-CandidateWindows([int]$AppPid, [string]$Tag) {
  $outFile = Join-Path $script:proofLogDir 'settings-controls.txt'
  Add-Content -Path $outFile -Value "=== $Tag windows for pid=$AppPid ($(Get-Date -Format o)) ===" -Encoding UTF8
  $wins = @([WinProofNative]::VisibleWindowsForPid([uint32]$AppPid))
  if ($wins.Count -eq 0) {
    Add-Content -Path $outFile -Value '  (no visible windows)' -Encoding UTF8
    return
  }
  foreach ($w in $wins) {
    $title = [WinProofNative]::GetTitle($w)
    $cls = [WinProofNative]::GetClassNameStr($w)
    $iconic = [WinProofNative]::IsIconic($w)
    $r = [WinProofNative+RECT]::new()
    $sz = '0x0'
    if ([WinProofNative]::GetWindowRect($w, [ref]$r)) {
      $sz = "$($r.Right - $r.Left)x$($r.Bottom - $r.Top)"
    }
    Add-Content -Path $outFile -Value "  hwnd=$w title='$title' class='$cls' size=$sz iconic=$iconic" -Encoding UTF8
  }
}

function Find-LargeStellaDesktopWindow([int]$AppPid, [int]$TimeoutMs = 8000, [bool]$LogOnFail = $true, [IntPtr]$ExcludeHwnd = [IntPtr]::Zero) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    $wins = @([WinProofNative]::VisibleWindowsForPid([uint32]$AppPid))
    foreach ($w in $wins) {
      if ($ExcludeHwnd -ne [IntPtr]::Zero -and $w -eq $ExcludeHwnd) { continue }
      $title = [WinProofNative]::GetTitle($w)
      if ($title -ne 'stella desktop') { continue }
      $iconic = [WinProofNative]::IsIconic($w)
      $r = [WinProofNative+RECT]::new()
      $wW = 0
      $wH = 0
      if ([WinProofNative]::GetWindowRect($w, [ref]$r)) {
        $wW = $r.Right - $r.Left
        $wH = $r.Bottom - $r.Top
      }
      if ($iconic) {
        [void][WinProofNative]::ShowWindow($w, 9)
        $restored = Wait-Until 3000 'restore-candidate-window' {
          if ([WinProofNative]::IsIconic($w)) { return $false }
          $rr = [WinProofNative+RECT]::new()
          if (-not [WinProofNative]::GetWindowRect($w, [ref]$rr)) { return $false }
          (($rr.Right - $rr.Left) -ge 500) -and (($rr.Bottom - $rr.Top) -ge 400)
        }
        if ($restored) { return $w }
      } elseif ($wW -ge 500 -and $wH -ge 400) {
        return $w
      }
    }
    Start-Sleep -Milliseconds 150
  }
  if ($LogOnFail) {
    Log-CandidateWindows $AppPid 'no-large-stella-desktop-window'
  }
  return [IntPtr]::Zero
}

function Open-StellaDictationSettings([int]$AppPid) {
  $script:foundSettingsWin = $null
  $script:foundSettingsHwnd = [IntPtr]::Zero
  $script:lastSettingsOpenError = ''
  $hwnd = Find-LargeStellaDesktopWindow $AppPid 2500 $false
  $dlOut = ''
  $dlErr = ''
  if ($hwnd -eq [IntPtr]::Zero -and -not [string]::IsNullOrWhiteSpace($script:appExe)) {
    # After first-run setup completes, launching stella opens the Clipboard window.
    # Open Settings via the supported deep link (single-instance forwards to on_open_url -> show_settings).
    $dlOut = Join-Path $OutDir 'open-settings-deeplink-stdout.log'
    $dlErr = Join-Path $OutDir 'open-settings-deeplink-stderr.log'
    Remove-Item $dlOut, $dlErr -Force -ErrorAction SilentlyContinue
    Start-Process -FilePath $script:appExe -ArgumentList 'stella://settings/agents' `
      -RedirectStandardOutput $dlOut -RedirectStandardError $dlErr | Out-Null
    $hwnd = Find-LargeStellaDesktopWindow $AppPid 12000 $true
  }
  if ($hwnd -eq [IntPtr]::Zero) {
    Log-CandidateWindows $AppPid 'open-settings-failed'
    $dlIo = if (-not [string]::IsNullOrEmpty($dlOut)) { " ($(Format-ChildProcessOutput $dlOut $dlErr))" } else { '' }
    $script:lastSettingsOpenError = "Settings window did not open or restore from minimized state$dlIo"
    return $null
  }
  $script:foundSettingsHwnd = $hwnd
  if (-not (Ensure-ForegroundWindow $hwnd 'open-settings-fg')) {
    $frontTitle = Get-WindowDescription ([WinProofNative]::GetForegroundWindow())
    $script:lastSettingsOpenError = "window not in front: $frontTitle"
    return $null
  }
  [void][WinProofNative]::ShowWindow($hwnd, [WinProofNative]::SW_MAXIMIZE)
  Start-Sleep -Milliseconds 200
  $mainWin = $null
  try {
    $mainWin = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
  } catch {
    $script:lastSettingsOpenError = "AutomationElement::FromHandle failed: $($_.Exception.Message)"
    return $null
  }
  if ($null -eq $mainWin) {
    $script:lastSettingsOpenError = 'Settings AutomationElement was null'
    return $null
  }
  $script:foundSettingsWin = $mainWin
  Close-SettingsHelpPopup $mainWin $hwnd 'open-settings-close-help'
  $dictBtn = Wait-SettingsControlByKind $mainWin 'nav' 'Dictation' 8000 'wait-dictation-nav'
  if ($null -ne $dictBtn) {
    if (-not (Click-AutomationControl $dictBtn 'open-dictation-nav' $hwnd)) {
      $script:lastSettingsOpenError = $script:lastClickError
      return $null
    }
    Wait-SettingsControlByKind $mainWin 'tab' 'Basics' 8000 'wait-dictation-basics' | Out-Null
  }
  return $mainWin
}

function Dump-WindowControls([System.Windows.Automation.AutomationElement]$Root, [string]$Tag) {
  $outFile = Join-Path $script:proofLogDir 'settings-controls.txt'
  Add-Content -Path $outFile -Value "=== $Tag ($(Get-Date -Format o)) ===" -Encoding UTF8
  if ($null -eq $Root) {
    Add-Content -Path $outFile -Value '(root is null)' -Encoding UTF8
    return
  }
  try {
    $all = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($el in $all) {
      try {
        $ct = $el.Current.ControlType.ProgrammaticName
        $nm = $el.Current.Name
        if ([string]::IsNullOrWhiteSpace($nm) -and $ct -eq 'ControlType.Text') { continue }
        $extra = ''
        try {
          $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
          $extra += " val='$($vp.Current.Value)'"
        } catch {}
        try {
          $tp = $el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
          $extra += " toggle=$($tp.Current.ToggleState)"
        } catch {}
        Add-Content -Path $outFile -Value "  $ct name='$nm'$extra" -Encoding UTF8
      } catch {}
    }
  } catch {
    Add-Content -Path $outFile -Value "  (dump error: $($_.Exception.Message))" -Encoding UTF8
  }
}

function Close-SettingsHelpPopup([System.Windows.Automation.AutomationElement]$Root, [IntPtr]$WindowHwnd, [string]$StepLabel) {
  if ($null -eq $Root) { return }
  try {
    $winCond = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Window)
    $popup = $Root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $winCond)
    if ($null -eq $popup) { return }
    $hwnd = if ($WindowHwnd -ne [IntPtr]::Zero) { $WindowHwnd } else { [IntPtr]$Root.Current.NativeWindowHandle }
    if ($hwnd -ne [IntPtr]::Zero) {
      Ensure-ForegroundWindow $hwnd "$StepLabel-fg" | Out-Null
    }
    [WinProofNative]::PressEscape()
    Wait-Until 1500 "$StepLabel-dismiss" {
      try {
        $null -eq ($Root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $winCond))
      } catch { return $true }
    } | Out-Null
    Start-Sleep -Milliseconds 120
  } catch {}
}

function Find-SettingsControlByKind(
  [System.Windows.Automation.AutomationElement]$Root,
  [ValidateSet('switch', 'select', 'option', 'tab', 'nav', 'edit', 'button', 'button-or-link')][string]$Kind,
  [string]$Name
) {
  if ($null -eq $Root) { return $null }
  try {
    switch ($Kind) {
      'nav' {
        $grpCond = [System.Windows.Automation.AndCondition]::new(
          [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::Group),
          [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::NameProperty, 'Settings'))
        $grp = $Root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $grpCond)
        if ($null -eq $grp) { return $null }
        $btnCond = [System.Windows.Automation.AndCondition]::new(
          [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::Button),
          [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::NameProperty, $Name))
        return $grp.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
      }
      'tab' {
        $cond = [System.Windows.Automation.AndCondition]::new(
          [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::TabItem),
          [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::NameProperty, $Name))
        return $Root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
      }
      'switch' {
        $cond = [System.Windows.Automation.PropertyCondition]::new(
          [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
        $hits = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
        foreach ($el in $hits) {
          try {
            $tp = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {
              return $el
            }
          } catch {}
        }
        return $null
      }
      'select' {
        $cond = [System.Windows.Automation.PropertyCondition]::new(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::ComboBox)
        $hits = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
        $prefixMatch = $null
        $prefix = "$Name "
        foreach ($el in $hits) {
          try {
            $n = [string]$el.Current.Name
            if ($n -ceq $Name) { return $el }
            if ($null -eq $prefixMatch -and $n.StartsWith($prefix, [System.StringComparison]::Ordinal)) {
              $prefixMatch = $el
            }
          } catch {}
        }
        return $prefixMatch
      }
      'option' {
        $cond = [System.Windows.Automation.PropertyCondition]::new(
          [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
        $hits = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
        $fallback = $null
        foreach ($el in $hits) {
          try {
            $ct = $el.Current.ControlType
            if ($ct -eq [System.Windows.Automation.ControlType]::ListItem -or
                $ct -eq [System.Windows.Automation.ControlType]::MenuItem) {
              $r = $el.Current.BoundingRectangle
              if (-not [double]::IsInfinity($r.Left) -and $r.Width -gt 2 -and $r.Height -gt 2) {
                return $el
              }
              if ($null -eq $fallback) { $fallback = $el }
            }
          } catch {}
        }
        return $fallback
      }
      'edit' {
        $cond = [System.Windows.Automation.PropertyCondition]::new(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::Edit)
        $hits = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
        $prefixMatch = $null
        $prefix = "$Name "
        foreach ($el in $hits) {
          try {
            $n = [string]$el.Current.Name
            if ($n -ceq $Name) { return $el }
            if ($null -eq $prefixMatch -and $n.StartsWith($prefix, [System.StringComparison]::Ordinal)) {
              $prefixMatch = $el
            }
          } catch {}
        }
        return $prefixMatch
      }
      'button' {
        $cond = [System.Windows.Automation.AndCondition]::new(
          [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::Button),
          [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::NameProperty, $Name))
        return $Root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
      }
      'button-or-link' {
        $cond = [System.Windows.Automation.PropertyCondition]::new(
          [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
        $hits = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
        foreach ($el in $hits) {
          try {
            $ct = $el.Current.ControlType
            if ($ct -eq [System.Windows.Automation.ControlType]::Button -or
                $ct -eq [System.Windows.Automation.ControlType]::Hyperlink) {
              return $el
            }
          } catch {}
        }
        return $null
      }
    }
  } catch {}
  return $null
}

function Wait-SettingsControlByKind(
  [System.Windows.Automation.AutomationElement]$Root,
  [string]$Kind,
  [string]$Name,
  [int]$TimeoutMs = 6000,
  [string]$StepLabel = 'wait-ctrl'
) {
  $script:lastFoundCtrl = $null
  Wait-Until $TimeoutMs $StepLabel {
    $c = Find-SettingsControlByKind $Root $Kind $Name
    if ($null -ne $c) {
      $script:lastFoundCtrl = $c
      return $true
    }
    return $false
  } | Out-Null
  return $script:lastFoundCtrl
}

function Get-SwitchToggleState([System.Windows.Automation.AutomationElement]$El) {
  if ($null -eq $El) { return $null }
  try {
    $tp = $null
    if ($El.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {
      return $tp.Current.ToggleState
    }
  } catch {}
  return $null
}

function Test-SwitchIsOn([System.Windows.Automation.AutomationElement]$El) {
  return ((Get-SwitchToggleState $El) -eq [System.Windows.Automation.ToggleState]::On)
}

function Select-SettingsTab(
  [System.Windows.Automation.AutomationElement]$Root,
  [string]$TabName,
  [IntPtr]$WindowHwnd,
  [string]$StepLabel
) {
  $script:lastClickError = ''
  if ($null -eq $Root) { $script:lastClickError = 'settings root is null'; return $false }
  Close-SettingsHelpPopup $Root $WindowHwnd "$StepLabel-close-help"
  $tab = Wait-SettingsControlByKind $Root 'tab' $TabName 6000 "$StepLabel-find"
  if ($null -eq $tab) {
    $script:lastClickError = "tab '$TabName' not found"
    return $false
  }
  if (-not (Click-AutomationControl $tab $StepLabel $WindowHwnd)) {
    return $false
  }
  Start-Sleep -Milliseconds 300
  return $true
}

function Set-SettingsSwitch(
  [System.Windows.Automation.AutomationElement]$Root,
  [string]$Name,
  [bool]$WantOn,
  [string]$StepLabel,
  [bool]$RequireChange = $false
) {
  $script:lastClickError = ''
  if ($null -eq $Root) { $script:lastClickError = 'settings root is null'; return $false }
  $rootHwnd = [IntPtr]$Root.Current.NativeWindowHandle
  Close-SettingsHelpPopup $Root $rootHwnd "$StepLabel-close-help"
  $sw = Wait-SettingsControlByKind $Root 'switch' $Name 6000 "$StepLabel-find"
  if ($null -eq $sw) {
    $script:lastClickError = "switch '$Name' not found"
    return $false
  }
  $before = Get-SwitchToggleState $sw
  if ($null -eq $before) {
    $script:lastClickError = "switch '$Name' has no TogglePattern"
    return $false
  }
  $wantState = if ($WantOn) { [System.Windows.Automation.ToggleState]::On } else { [System.Windows.Automation.ToggleState]::Off }
  if ($before -eq $wantState) {
    if ($RequireChange) {
      $script:lastClickError = "switch '$Name' was already $wantState before toggle"
      return $false
    }
    return $true
  }
  if (-not (Click-AutomationControl $sw "$StepLabel-click" $rootHwnd)) {
    return $false
  }
  $changed = Wait-Until 4000 "$StepLabel-verify" {
    $cur = Find-SettingsControlByKind $Root 'switch' $Name
    if ($null -eq $cur) { return $false }
    (Get-SwitchToggleState $cur) -eq $wantState
  }
  if (-not $changed) {
    $cur = Find-SettingsControlByKind $Root 'switch' $Name
    $after = Get-SwitchToggleState $cur
    $script:lastClickError = "switch '$Name' did not change (before=$before after=$after want=$wantState)"
    return $false
  }
  Start-Sleep -Milliseconds 250
  return $true
}

function Get-SelectElementValue([System.Windows.Automation.AutomationElement]$Trigger) {
  if ($null -eq $Trigger) { return '' }
  try {
    $vp = $null
    if ($Trigger.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
      if (-not [string]::IsNullOrWhiteSpace($vp.Current.Value)) { return $vp.Current.Value.Trim() }
    }
  } catch {}
  try {
    $texts = $Trigger.FindAll(
      [System.Windows.Automation.TreeScope]::Descendants,
      [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Text))
    $parts = @()
    foreach ($t in $texts) {
      if (-not [string]::IsNullOrWhiteSpace($t.Current.Name)) { $parts += $t.Current.Name.Trim() }
    }
    if ($parts.Count -gt 0) { return ($parts -join ' ') }
  } catch {}
  return ''
}

function Select-SettingsOption(
  [System.Windows.Automation.AutomationElement]$Root,
  [string]$TriggerName,
  [string]$OptionName,
  [string]$StepLabel,
  [bool]$RequireChange = $false
) {
  $script:lastClickError = ''
  if ($null -eq $Root) { $script:lastClickError = 'settings root is null'; return $false }
  $rootHwnd = [IntPtr]$Root.Current.NativeWindowHandle
  Close-SettingsHelpPopup $Root $rootHwnd "$StepLabel-close-help"
  $trigger = Wait-SettingsControlByKind $Root 'select' $TriggerName 6000 "$StepLabel-trigger"
  if ($null -eq $trigger) {
    $script:lastClickError = "select '$TriggerName' not found"
    return $false
  }
  $beforeVal = Get-SelectElementValue $trigger
  if ($beforeVal -ceq $OptionName) {
    if ($RequireChange) {
      $script:lastClickError = "select '$TriggerName' was already '$beforeVal'"
      return $false
    }
    return $true
  }
  if (-not (Click-AutomationControl $trigger "$StepLabel-open" $rootHwnd)) { return $false }
  $option = Wait-SettingsControlByKind $Root 'option' $OptionName 4000 "$StepLabel-option"
  if ($null -eq $option) {
    $script:lastClickError = "option '$OptionName' not found for select '$TriggerName'"
    [WinProofNative]::PressEscape()
    return $false
  }
  if (-not (Click-AutomationControl $option "$StepLabel-pick" $rootHwnd)) {
    [WinProofNative]::PressEscape()
    return $false
  }
  $changed = Wait-Until 4000 "$StepLabel-verify" {
    $t = Find-SettingsControlByKind $Root 'select' $TriggerName
    if ($null -eq $t) { return $false }
    (Get-SelectElementValue $t) -ceq $OptionName
  }
  if (-not $changed) {
    $t = Find-SettingsControlByKind $Root 'select' $TriggerName
    $afterVal = Get-SelectElementValue $t
    $script:lastClickError = "select '$TriggerName' did not change (before='$beforeVal' after='$afterVal' want='$OptionName')"
    return $false
  }
  Start-Sleep -Milliseconds 300
  return $true
}

function Get-SelectTriggerText([System.Windows.Automation.AutomationElement]$Root, [string]$TriggerName) {
  $trigger = Wait-SettingsControlByKind $Root 'select' $TriggerName 5000 "read-select-$TriggerName"
  if ($null -eq $trigger) { return '' }
  return (Get-SelectElementValue $trigger)
}

function Get-EditElementValue([System.Windows.Automation.AutomationElement]$El) {
  if ($null -eq $El) { return '' }
  try {
    $vp = $null
    if ($El.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
      return [string]$vp.Current.Value
    }
  } catch {}
  return ''
}

function Set-TextareaAndBlur([System.Windows.Automation.AutomationElement]$Root, [string]$FieldName, [string]$Text, [string]$StepLabel) {
  $script:lastClickError = ''
  if ($null -eq $Root) { $script:lastClickError = 'settings root is null'; return $false }
  $rootHwnd = [IntPtr]$Root.Current.NativeWindowHandle
  Close-SettingsHelpPopup $Root $rootHwnd "$StepLabel-close-help"
  $el = Wait-SettingsControlByKind $Root 'edit' $FieldName 6000 "$StepLabel-find"
  if ($null -eq $el) {
    $script:lastClickError = "edit '$FieldName' not found"
    return $false
  }
  if (-not (Click-AutomationControl $el "$StepLabel-focus" $rootHwnd)) { return $false }
  Start-Sleep -Milliseconds 150
  [System.Windows.Forms.SendKeys]::SendWait('^a')
  Start-Sleep -Milliseconds 80
  if ([string]::IsNullOrEmpty($Text)) {
    [System.Windows.Forms.SendKeys]::SendWait('{BACKSPACE}')
  } else {
    [System.Windows.Forms.Clipboard]::SetText($Text)
    Start-Sleep -Milliseconds 60
    [WinProofNative]::PressCtrlV()
  }
  $wantTrim = $Text.Trim()
  $typedOk = Wait-Until 3000 "$StepLabel-verify-input" {
    $cur = Find-SettingsControlByKind $Root 'edit' $FieldName
    if ($null -eq $cur) { return $false }
    ((Get-EditElementValue $cur).Trim() -ceq $wantTrim)
  }
  if (-not $typedOk) {
    $cur = Find-SettingsControlByKind $Root 'edit' $FieldName
    $gotVal = Get-EditElementValue $cur
    $script:lastClickError = "edit '$FieldName' value before blur was '$gotVal' (want '$Text')"
    return $false
  }
  Start-Sleep -Milliseconds 120
  [System.Windows.Forms.SendKeys]::SendWait('{TAB}')
  Start-Sleep -Milliseconds 500
  $savedOk = Wait-Until 3000 "$StepLabel-verify-saved" {
    $cur = Find-SettingsControlByKind $Root 'edit' $FieldName
    if ($null -eq $cur) { return $false }
    ((Get-EditElementValue $cur).Trim() -ceq $wantTrim)
  }
  if (-not $savedOk) {
    $cur = Find-SettingsControlByKind $Root 'edit' $FieldName
    $gotVal = Get-EditElementValue $cur
    $script:lastClickError = "edit '$FieldName' value after blur was '$gotVal' (want '$Text')"
    return $false
  }
  return $true
}

function Get-TextareaValue([System.Windows.Automation.AutomationElement]$Root, [string]$FieldName) {
  $el = Wait-SettingsControlByKind $Root 'edit' $FieldName 5000 "read-textarea-$FieldName"
  if ($null -eq $el) { return '' }
  return (Get-EditElementValue $el)
}

function Parse-DictationHoldLines([string[]]$DesktopLines) {
  $holds = [System.Collections.Generic.List[object]]::new()
  foreach ($line in $DesktopLines) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    if ($line -notmatch 'span=DictationHold\b') { continue }
    if ($line -notmatch 'duration_ms=(\d+)') { continue }
    $durMs = [long]$Matches[1]
    if ($line -notmatch '^\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))') { continue }
    $dto = [DateTimeOffset]::MinValue
    $ok = [DateTimeOffset]::TryParse(
      $Matches[1],
      [System.Globalization.CultureInfo]::InvariantCulture,
      [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal,
      [ref]$dto
    )
    if (-not $ok) { continue }
    $endMs = $dto.ToUnixTimeMilliseconds()
    $holds.Add([pscustomobject]@{
      BeginMs = $endMs - $durMs
      EndMs = $endMs
      DurationMs = $durMs
    })
  }
  return $holds.ToArray()
}

function Parse-StallLogLines([string[]]$StallLines) {
  $stalls = [System.Collections.Generic.List[object]]::new()
  foreach ($line in $StallLines) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    if ($line -match 'begin_ms=(\d+)\s+end_ms=(\d+)\s+gap_ms=(\d+)(?:\s+step=(.*))?') {
      $stepName = if ($Matches.Count -ge 5 -and $null -ne $Matches[4]) { $Matches[4].Trim() } else { '' }
      $stalls.Add([pscustomobject]@{
        BeginMs = [long]$Matches[1]
        EndMs = [long]$Matches[2]
        GapMs = [long]$Matches[3]
        Step = $stepName
      })
    }
  }
  return $stalls.ToArray()
}

function Test-StallRepeatAllowed(
  [string[]]$DesktopLines,
  [string[]]$StallLines,
  [bool]$RepeatAlreadyUsed,
  [long]$WindowBeginMs = 0,
  [long]$WindowEndMs = 0,
  [int]$LateHoldMinMs = $script:LATE_HOLD_MIN_MS,
  [int]$MinGapMs = $script:STALL_REPEAT_MIN_GAP_MS
) {
  $holds = @(Parse-DictationHoldLines $DesktopLines)
  $stalls = @(Parse-StallLogLines $StallLines)
  $lateHolds = @($holds | Where-Object { $_.DurationMs -ge $LateHoldMinMs })

  $qualifyWindows = [System.Collections.Generic.List[object]]::new()
  foreach ($h in $lateHolds) {
    $qualifyWindows.Add([pscustomobject]@{ BeginMs = $h.BeginMs; EndMs = $h.EndMs })
  }
  for ($i = 0; $i + 1 -lt $holds.Count; $i++) {
    $wBegin = [Math]::Min($holds[$i].EndMs, $holds[$i + 1].BeginMs)
    $wEnd = [Math]::Max($holds[$i].EndMs, $holds[$i + 1].BeginMs)
    $qualifyWindows.Add([pscustomobject]@{ BeginMs = $wBegin; EndMs = $wEnd })
  }

  $longestQualifyingWindowGapMs = [long]0
  $qualifyingGapMs = [long]0
  foreach ($s in $stalls) {
    $overlaps = $false
    foreach ($w in $qualifyWindows) {
      if ($s.BeginMs -le $w.EndMs -and $w.BeginMs -le $s.EndMs) {
        $overlaps = $true
        break
      }
    }
    if ($overlaps) {
      if ($s.GapMs -gt $longestQualifyingWindowGapMs) { $longestQualifyingWindowGapMs = $s.GapMs }
      if ($s.GapMs -gt $MinGapMs -and $s.GapMs -gt $qualifyingGapMs) { $qualifyingGapMs = $s.GapMs }
    }
  }

  $longestReportGapMs = $longestQualifyingWindowGapMs
  $reportWindows = [System.Collections.Generic.List[object]]::new()
  foreach ($h in $holds) {
    $reportWindows.Add([pscustomobject]@{ BeginMs = $h.BeginMs; EndMs = $h.EndMs })
  }
  if ($WindowBeginMs -gt 0 -and $WindowEndMs -ge $WindowBeginMs) {
    $reportWindows.Add([pscustomobject]@{ BeginMs = $WindowBeginMs; EndMs = $WindowEndMs })
  }
  foreach ($s in $stalls) {
    foreach ($w in $reportWindows) {
      if ($s.BeginMs -le $w.EndMs -and $w.BeginMs -le $s.EndMs) {
        if ($s.GapMs -gt $longestReportGapMs) { $longestReportGapMs = $s.GapMs }
        break
      }
    }
  }

  $maxLateHoldMs = [long]0
  foreach ($h in $lateHolds) {
    if ($h.DurationMs -gt $maxLateHoldMs) { $maxLateHoldMs = $h.DurationMs }
  }

  $allowed = $false
  $denialReason = ''
  if ($lateHolds.Count -eq 0) {
    $denialReason = "no late hold (>=$LateHoldMinMs ms)"
  } elseif ($qualifyingGapMs -le $MinGapMs) {
    $denialReason = "missing stall gap > $MinGapMs ms overlapping late hold or inter-press interval"
  } elseif ($RepeatAlreadyUsed) {
    $denialReason = 'a repeat was already used in this run'
  } else {
    $allowed = $true
  }

  return [pscustomobject]@{
    Allowed = $allowed
    DenialReason = $denialReason
    Holds = $holds
    HoldDurationsMs = @($holds | ForEach-Object { $_.DurationMs })
    LateHoldMs = $maxLateHoldMs
    QualifyingGapMs = $qualifyingGapMs
    LongestGapForReportMs = $longestReportGapMs
  }
}

function Resolve-PassStatus([object]$LockResult, [string]$PassReason) {
  if ($null -ne $LockResult -and $LockResult.UsedStallRepeat) {
    return [pscustomobject]@{
      Status = 'PASS after a measured stall'
      Reason = "$PassReason (stall repeat: late_hold=$($LockResult.LateHoldMs)ms, gap=$($LockResult.GapMs)ms)"
    }
  }
  return [pscustomobject]@{
    Status = 'PASS'
    Reason = $PassReason
  }
}

function Invoke-SingleHandsFreeLockAttempt([string]$StepLabel, [int]$OpenTimeoutMs, [int]$PostLockWaitMs) {
  $deskStart = @(Get-DesktopLogLines).Count
  $startUtcMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  Set-FocusStep $StepLabel
  [WinProofNative]::PressCtrlAltSpace()
  Start-Sleep -Milliseconds 120
  [WinProofNative]::PressCtrlAltSpace()
  $secondPressAt = [DateTime]::UtcNow
  $opened = Wait-Until $OpenTimeoutMs "$StepLabel-open" { (Get-LatestOpenStreamCount) -eq 1 }
  $locked = $false
  if ($opened) {
    $openedAt = [DateTime]::UtcNow
    $elapsedSinceSecond = ([DateTime]::UtcNow - $secondPressAt).TotalMilliseconds
    if ($elapsedSinceSecond -lt 700) {
      Start-Sleep -Milliseconds ([int][Math]::Ceiling(700 - $elapsedSinceSecond))
    }
    $locked = ((Get-LatestOpenStreamCount) -eq 1)
    if ($locked -and $PostLockWaitMs -gt 0) {
      $elapsedSinceOpen = ([DateTime]::UtcNow - $openedAt).TotalMilliseconds
      $remainMs = [int][Math]::Ceiling($PostLockWaitMs - $elapsedSinceOpen)
      if ($remainMs -gt 0) {
        Start-Sleep -Milliseconds $remainMs
      }
    }
  }
  $endUtcMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  return [pscustomobject]@{
    Locked = $locked
    DeskStart = $deskStart
    StartUtcMs = $startUtcMs
    EndUtcMs = $endUtcMs
  }
}

function Start-HandsFreeLocked([string]$StepLabel, [int]$OpenTimeoutMs = 4000, [int]$PostLockWaitMs = 1500) {
  $attempt1 = Invoke-SingleHandsFreeLockAttempt $StepLabel $OpenTimeoutMs $PostLockWaitMs
  if ($attempt1.Locked) {
    return [pscustomobject]@{
      Locked = $true
      UsedStallRepeat = $false
      LateHoldMs = [long]0
      GapMs = [long]0
      FailReason = ''
    }
  }

  $deskLines1 = @(Get-DesktopLogLines | Select-Object -Skip $attempt1.DeskStart)
  $stallLines1 = @(Get-FileLinesSafe $script:stallsLogPath)
  $decision = Test-StallRepeatAllowed `
    -DesktopLines $deskLines1 `
    -StallLines $stallLines1 `
    -RepeatAlreadyUsed $script:stallRepeatUsed `
    -WindowBeginMs $attempt1.StartUtcMs `
    -WindowEndMs $attempt1.EndUtcMs
  $holds1Str = if ($decision.HoldDurationsMs.Count -gt 0) { ($decision.HoldDurationsMs -join ',') } else { 'none' }

  if (-not $decision.Allowed) {
    return [pscustomobject]@{
      Locked = $false
      UsedStallRepeat = $false
      LateHoldMs = $decision.LateHoldMs
      GapMs = $decision.LongestGapForReportMs
      FailReason = "double press did not lock: holds $holds1Str ms, longest gap $($decision.LongestGapForReportMs) ms ($($decision.DenialReason))"
    }
  }

  $script:stallRepeatUsed = $true
  $repeatWaitStart = [DateTime]::UtcNow
  $null = Wait-Until 5000 "$StepLabel-repeat-drain" { (Get-LatestOpenStreamCount) -eq 0 }
  $waitedMs = ([DateTime]::UtcNow - $repeatWaitStart).TotalMilliseconds
  if ($waitedMs -lt 1000) {
    Start-Sleep -Milliseconds ([int][Math]::Ceiling(1000 - $waitedMs))
  }

  $attempt2 = Invoke-SingleHandsFreeLockAttempt "$StepLabel-repeat" $OpenTimeoutMs $PostLockWaitMs
  if ($attempt2.Locked) {
    return [pscustomobject]@{
      Locked = $true
      UsedStallRepeat = $true
      LateHoldMs = $decision.LateHoldMs
      GapMs = $decision.QualifyingGapMs
      FailReason = ''
    }
  }

  $deskLines2 = @(Get-DesktopLogLines | Select-Object -Skip $attempt2.DeskStart)
  $stallLines2 = @(Get-FileLinesSafe $script:stallsLogPath)
  $diag2 = Test-StallRepeatAllowed `
    -DesktopLines $deskLines2 `
    -StallLines $stallLines2 `
    -RepeatAlreadyUsed $true `
    -WindowBeginMs $attempt2.StartUtcMs `
    -WindowEndMs $attempt2.EndUtcMs
  $holds2Str = if ($diag2.HoldDurationsMs.Count -gt 0) { ($diag2.HoldDurationsMs -join ',') } else { 'none' }
  $maxGap = [Math]::Max($decision.LongestGapForReportMs, $diag2.LongestGapForReportMs)

  return [pscustomobject]@{
    Locked = $false
    UsedStallRepeat = $false
    LateHoldMs = $decision.LateHoldMs
    GapMs = $maxGap
    FailReason = "double press did not lock: holds $holds1Str ms, repeat holds $holds2Str ms, longest gap $maxGap ms (repeat after measured stall did not lock)"
  }
}

function Wait-ForExpectedText([scriptblock]$Reader, [string]$Expected, [int]$TimeoutMs, [string]$StepLabel) {
  $want = $Expected.Trim()
  $script:lastReadText = ''
  $matched = Wait-Until $TimeoutMs $StepLabel {
    $cur = [string](& $Reader)
    $script:lastReadText = $cur
    if ([string]::IsNullOrEmpty($want)) { return -not [string]::IsNullOrWhiteSpace($cur) }
    return ($cur.Trim() -ceq $want)
  }
  return @{ Matched = $matched; Text = $script:lastReadText }
}

function Close-TrackedNotepad {
  if ($null -ne $script:notepadProc -and -not $script:notepadProc.HasExited) {
    Stop-Process -Id $script:notepadProc.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 250
  }
  $script:notepadProc = $null
}

function Get-WindowDescription([IntPtr]$Hwnd) {
  if ($Hwnd -eq [IntPtr]::Zero) { return '(none)' }
  $t = [WinProofNative]::GetTitle($Hwnd)
  if (-not [string]::IsNullOrWhiteSpace($t)) { return $t }
  $cls = [WinProofNative]::GetClassNameStr($Hwnd)
  if (-not [string]::IsNullOrWhiteSpace($cls)) { return "[$cls hwnd=$Hwnd]" }
  return "hwnd=$Hwnd"
}

function Test-IsShellWindow([IntPtr]$Hwnd) {
  if ($Hwnd -eq [IntPtr]::Zero) { return $true }
  $cls = [WinProofNative]::GetClassNameStr($Hwnd)
  return ($cls -in @('Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'NotifyIconOverflowWindow', 'Windows.UI.Core.CoreWindow'))
}

function Ensure-ForegroundWindow([IntPtr]$Hwnd, [string]$StepLabel) {
  if ($Hwnd -eq [IntPtr]::Zero) { return $false }
  if (-not [WinProofNative]::IsIconic($Hwnd) -and [WinProofNative]::GetForegroundWindow() -eq $Hwnd) {
    return $true
  }
  $targetPid = [WinProofNative]::GetPid($Hwnd)
  $deadline = [DateTime]::UtcNow.AddMilliseconds(4000)
  $attempt = 0
  while ([DateTime]::UtcNow -lt $deadline) {
    $attempt++
    Set-FocusStep "$StepLabel-$attempt"
    if ([WinProofNative]::ForceForegroundWindow($Hwnd)) {
      Start-Sleep -Milliseconds 100
      if ([WinProofNative]::GetForegroundWindow() -eq $Hwnd) { return $true }
    }
    $fg = [WinProofNative]::GetForegroundWindow()
    if ($fg -ne [IntPtr]::Zero -and $fg -ne $Hwnd -and (-not (Test-IsShellWindow $fg)) -and ([WinProofNative]::GetPid($fg) -ne $targetPid)) {
      [void][WinProofNative]::ShowWindow($fg, [WinProofNative]::SW_MINIMIZE)
      Start-Sleep -Milliseconds 120
      if ([WinProofNative]::ForceForegroundWindow($Hwnd)) {
        Start-Sleep -Milliseconds 100
        if ([WinProofNative]::GetForegroundWindow() -eq $Hwnd) { return $true }
      }
    }
    $r = [WinProofNative+RECT]::new()
    if ([WinProofNative]::GetWindowRect($Hwnd, [ref]$r) -and ($r.Right - $r.Left) -ge 80 -and ($r.Bottom - $r.Top) -ge 40) {
      $tx = [int](($r.Left + $r.Right) / 2)
      $ty = $r.Top + 14
      if ([WinProofNative]::GetRootWindowAtPoint($tx, $ty) -eq $Hwnd) {
        Click-ScreenPoint $tx $ty "$StepLabel-titlebar"
        if ([WinProofNative]::GetForegroundWindow() -eq $Hwnd) { return $true }
      }
    }
    Start-Sleep -Milliseconds 100
  }
  return ([WinProofNative]::GetForegroundWindow() -eq $Hwnd)
}

function Get-ElementRootHwnd([System.Windows.Automation.AutomationElement]$El) {
  if ($null -eq $El) { return [IntPtr]::Zero }
  try {
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $cur = $El
    while ($null -ne $cur) {
      $h = [IntPtr]$cur.Current.NativeWindowHandle
      if ($h -ne [IntPtr]::Zero) {
        $root = [WinProofNative]::GetAncestor($h, [WinProofNative]::GA_ROOT)
        if ($root -ne [IntPtr]::Zero) { return $root }
        return $h
      }
      $cur = $walker.GetParent($cur)
    }
  } catch {}
  return [IntPtr]::Zero
}

function Click-StellaPoint([IntPtr]$WindowHwnd, [int]$X, [int]$Y, [string]$StepLabel, [bool]$Activate = $true) {
  $script:lastClickError = ''
  if ($WindowHwnd -eq [IntPtr]::Zero) {
    $script:lastClickError = 'window not in front: (no target hwnd)'
    return $false
  }
  $wantPid = [uint32]$script:appProc.Id
  for ($try = 1; $try -le 3; $try++) {
    if ($Activate) {
      Ensure-ForegroundWindow $WindowHwnd "$StepLabel-fg-$try" | Out-Null
    } else {
      # For the click-through dictation bar overlay, move the pointer over the target first
      # so track_pointer clears WS_EX_TRANSPARENT without activating the overlay.
      Set-FocusStep "$StepLabel-hover-$try"
      [WinProofNative]::MoveMouseAbsolute($X, $Y)
      Start-Sleep -Milliseconds 140
    }
    $rootAtPt = [WinProofNative]::GetRootWindowAtPoint($X, $Y)
    $rootPid = [WinProofNative]::GetPid($rootAtPt)
    if ($rootAtPt -eq $WindowHwnd -and $rootPid -eq $wantPid) {
      Click-ScreenPoint $X $Y $StepLabel
      return $true
    }
    $frontTitle = Get-WindowDescription $rootAtPt
    $script:lastClickError = "window not in front: $frontTitle"
    if ($try -lt 3) {
      if ($Activate -and $rootAtPt -ne [IntPtr]::Zero -and $rootAtPt -ne $WindowHwnd -and (-not (Test-IsShellWindow $rootAtPt)) -and $rootPid -ne $wantPid) {
        [void][WinProofNative]::ShowWindow($rootAtPt, [WinProofNative]::SW_MINIMIZE)
      }
      Start-Sleep -Milliseconds 200
    }
  }
  return $false
}

function Test-RectInSafeBounds([System.Windows.Rect]$Rect, [int]$SafeLeft, [int]$SafeTop, [int]$SafeRight, [int]$SafeBottom) {
  if ($Rect.IsEmpty -or [double]::IsInfinity($Rect.Left) -or $Rect.Width -le 2 -or $Rect.Height -le 2) { return $false }
  $cx = [int]($Rect.Left + $Rect.Width / 2)
  $cy = [int]($Rect.Top + $Rect.Height / 2)
  return ($cx -ge ($SafeLeft + 4) -and $cx -le ($SafeRight - 4) -and
          $cy -ge ($SafeTop + 6) -and $cy -le ($SafeBottom - 6) -and
          $Rect.Top -ge ($SafeTop - 2) -and $Rect.Bottom -le ($SafeBottom + 2))
}

function Ensure-ControlInView([System.Windows.Automation.AutomationElement]$El, [IntPtr]$TargetHwnd, [string]$StepLabel) {
  if ($null -eq $El -or $TargetHwnd -eq [IntPtr]::Zero) { return $true }
  $client = [WinProofNative]::GetClientScreenRect($TargetHwnd)
  $work = [System.Windows.Forms.Screen]::FromHandle($TargetHwnd).WorkingArea
  $safeLeft = [Math]::Max($client.Left + 4, $work.Left + 4)
  $safeTop = [Math]::Max($client.Top + 4, $work.Top + 4)
  $safeRight = [Math]::Min($client.Right - 4, $work.Right - 4)
  $safeBottom = [Math]::Min($client.Bottom - 4, $work.Bottom - 4)
  if ($safeRight -le $safeLeft -or $safeBottom -le $safeTop) { return $true }

  $rect = $El.Current.BoundingRectangle
  if (Test-RectInSafeBounds $rect $safeLeft $safeTop $safeRight $safeBottom) {
    return $true
  }

  # 1. Try UIA ScrollItemPattern.ScrollIntoView first
  try {
    $sip = $null
    if ($El.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$sip)) {
      $sip.ScrollIntoView()
      Start-Sleep -Milliseconds 180
      $rect = $El.Current.BoundingRectangle
      if (Test-RectInSafeBounds $rect $safeLeft $safeTop $safeRight $safeBottom) {
        return $true
      }
    }
  } catch {}

  # 2. Fall back to mouse wheel over the scrollable area (parent list/menu for options, else content pane)
  $wheelX = [int]($safeLeft + (($safeRight - $safeLeft) * 0.65))
  $wheelY = [int](($safeTop + $safeBottom) / 2)
  try {
    $ct = $El.Current.ControlType
    if ($ct -eq [System.Windows.Automation.ControlType]::ListItem -or
        $ct -eq [System.Windows.Automation.ControlType]::MenuItem) {
      $parent = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($El)
      if ($null -ne $parent) {
        $pr = $parent.Current.BoundingRectangle
        if (-not $pr.IsEmpty -and -not [double]::IsInfinity($pr.Left) -and $pr.Width -gt 10 -and $pr.Height -gt 10) {
          $px = [int]([Math]::Min([Math]::Max($pr.Left + $pr.Width / 2, $safeLeft + 8), $safeRight - 8))
          $py = [int]([Math]::Min([Math]::Max($pr.Top + $pr.Height / 2, $safeTop + 8), $safeBottom - 8))
          $wheelX = $px
          $wheelY = $py
        }
      }
    }
  } catch {}

  for ($tick = 1; $tick -le 12; $tick++) {
    $rect = $El.Current.BoundingRectangle
    if (Test-RectInSafeBounds $rect $safeLeft $safeTop $safeRight $safeBottom) {
      return $true
    }
    if ($rect.IsEmpty -or [double]::IsInfinity($rect.Left) -or $rect.Bottom -gt $safeBottom) {
      Set-FocusStep "$StepLabel-wheel-down-$tick"
      [WinProofNative]::ScrollMouseWheel($wheelX, $wheelY, -360)
    } elseif ($rect.Top -lt $safeTop) {
      Set-FocusStep "$StepLabel-wheel-up-$tick"
      [WinProofNative]::ScrollMouseWheel($wheelX, $wheelY, 360)
    } else {
      break
    }
    Start-Sleep -Milliseconds 130
  }

  $rect = $El.Current.BoundingRectangle
  if (Test-RectInSafeBounds $rect $safeLeft $safeTop $safeRight $safeBottom) {
    return $true
  }
  $nm = try { $El.Current.Name } catch { '' }
  $rectDesc = if ($rect.IsEmpty -or [double]::IsInfinity($rect.Left)) { '(empty)' } else { "($([int]$rect.Left),$([int]$rect.Top),$([int]$rect.Right),$([int]$rect.Bottom))" }
  $script:lastClickError = "control '$nm' out of visible bounds rect=$rectDesc safe=($safeLeft,$safeTop,$safeRight,$safeBottom)"
  return $false
}

function Click-AutomationControl([System.Windows.Automation.AutomationElement]$El, [string]$StepLabel, [IntPtr]$WindowHwnd = [IntPtr]::Zero) {
  $script:lastClickError = ''
  if ($null -eq $El) {
    $script:lastClickError = 'control not found'
    return $false
  }
  $targetHwnd = if ($WindowHwnd -ne [IntPtr]::Zero) { $WindowHwnd } else { Get-ElementRootHwnd $El }
  if ($targetHwnd -ne [IntPtr]::Zero) {
    Ensure-ForegroundWindow $targetHwnd "$StepLabel-pre-fg" | Out-Null
    if (-not (Ensure-ControlInView $El $targetHwnd "$StepLabel-scroll")) {
      return $false
    }
  }
  $rect = $El.Current.BoundingRectangle
  if (-not [double]::IsInfinity($rect.Left) -and $rect.Width -gt 2 -and $rect.Height -gt 2) {
    $cx = [int]($rect.Left + $rect.Width / 2)
    $cy = [int]($rect.Top + $rect.Height / 2)
    return (Click-StellaPoint $targetHwnd $cx $cy $StepLabel $true)
  }
  if ($targetHwnd -ne [IntPtr]::Zero) {
    $fgOk = $false
    for ($try = 1; $try -le 3; $try++) {
      if (Ensure-ForegroundWindow $targetHwnd "$StepLabel-inv-fg-$try") {
        $fgOk = $true
        break
      }
    }
    if (-not $fgOk) {
      $script:lastClickError = "window not in front: $(Get-WindowDescription ([WinProofNative]::GetForegroundWindow()))"
      return $false
    }
  }
  try {
    $inv = $El.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $inv.Invoke()
    return $true
  } catch {}
  try {
    $sel = $El.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
    $sel.Select()
    return $true
  } catch {}
  $script:lastClickError = 'control could not be clicked or invoked'
  return $false
}

function Format-ChildProcessOutput([string]$StdoutPath, [string]$StderrPath) {
  $parts = [System.Collections.Generic.List[string]]::new()
  foreach ($pair in @(@('stdout', $StdoutPath), @('stderr', $StderrPath))) {
    $label = $pair[0]
    $path = $pair[1]
    if (-not [string]::IsNullOrWhiteSpace($path) -and (Test-Path $path)) {
      $txt = (Get-Content -Path $path -Raw -ErrorAction SilentlyContinue)
      if (-not [string]::IsNullOrWhiteSpace($txt)) {
        $clean = ($txt.Trim() -replace '\s+', ' ')
        if ($clean.Length -gt 400) { $clean = $clean.Substring(0, 400) + '...' }
        $parts.Add("$label='$clean'")
      }
    }
  }
  if ($parts.Count -eq 0) { return 'stdout/stderr empty' }
  return ($parts -join '; ')
}

function Start-ProofTargetWindow([string]$Mode, [int]$DelayMs, [string]$FlagPath, [string]$OutPath) {
  $scriptPath = Join-Path $script:proofLogDir ("proof-win-$Mode-" + [guid]::NewGuid().ToString('N') + '.ps1')
  $code = @'
param([string]$Mode, [int]$DelayMs, [string]$FlagPath = '', [string]$OutPath)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$codeCs = @"
using System;
using System.IO;
using System.Threading;
using System.Windows.Forms;
public class ProofTextBox : TextBox {
  public string Mode;
  public int DelayMs;
  public string FlagPath;
  public string OutPath;
  protected override bool ProcessCmdKey(ref Message msg, Keys keyData) {
    if (keyData == (Keys.Control | Keys.V)) {
      if (Mode == "ignore-then-allow" && !File.Exists(FlagPath)) {
        return true;
      }
      if (Mode == "delayed-read" && DelayMs > 0) {
        Thread.Sleep(DelayMs);
      }
      string txt = Clipboard.ContainsText() ? Clipboard.GetText() : "";
      this.AppendText(txt);
      File.WriteAllText(OutPath, this.Text);
      return true;
    }
    return base.ProcessCmdKey(ref msg, keyData);
  }
}
"@
Add-Type -TypeDefinition $codeCs -ReferencedAssemblies System.Windows.Forms,System.Drawing
$f = New-Object System.Windows.Forms.Form
$f.Text = "StellaProofTarget-$Mode"
$f.Width = 420
$f.Height = 160
$f.StartPosition = 'CenterScreen'
$f.TopMost = $true
$tb = New-Object ProofTextBox
$tb.Mode = $Mode
$tb.DelayMs = $DelayMs
$tb.FlagPath = $FlagPath
$tb.OutPath = $OutPath
$tb.Multiline = $true
$tb.Dock = 'Fill'
$f.Controls.Add($tb)
$f.Add_Shown({ $f.Activate(); $tb.Focus() })
[System.Windows.Forms.Application]::Run($f)
'@
  Set-Content -Path $scriptPath -Value $code -Encoding UTF8
  $stdoutPath = Join-Path $OutDir "target-$Mode-stdout.log"
  $stderrPath = Join-Path $OutDir "target-$Mode-stderr.log"
  Remove-Item $stdoutPath, $stderrPath -Force -ErrorAction SilentlyContinue
  $argList = [System.Collections.Generic.List[string]]::new()
  foreach ($a in @('-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', "`"$scriptPath`"", '-Mode', $Mode, '-DelayMs', "$DelayMs")) {
    $argList.Add($a)
  }
  if (-not [string]::IsNullOrWhiteSpace($FlagPath)) {
    $argList.Add('-FlagPath')
    $argList.Add("`"$FlagPath`"")
  }
  $argList.Add('-OutPath')
  $argList.Add("`"$OutPath`"")
  $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $argList.ToArray() `
    -NoNewWindow -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -PassThru
  $expectedTitle = "StellaProofTarget-$Mode"
  $targetHwnd = [IntPtr]::Zero
  $ready = $false
  $deadline = [DateTime]::UtcNow.AddSeconds(25)
  while ([DateTime]::UtcNow -lt $deadline) {
    $proc.Refresh()
    if ($proc.HasExited) { break }
    $wins = @([WinProofNative]::VisibleWindowsForPid([uint32]$proc.Id))
    foreach ($w in $wins) {
      if ([WinProofNative]::GetTitle($w) -eq $expectedTitle) {
        $targetHwnd = $w
        break
      }
    }
    if ($targetHwnd -ne [IntPtr]::Zero) {
      if (Ensure-ForegroundWindow $targetHwnd "target-win-$Mode") {
        $ready = $true
        break
      }
    }
    Start-Sleep -Milliseconds 100
  }
  $proc.Refresh()
  $exitCode = if ($proc.HasExited) { $proc.ExitCode } else { $null }
  $ioSummary = Format-ChildProcessOutput $stdoutPath $stderrPath
  return @{
    Proc = $proc
    Hwnd = $targetHwnd
    Ready = $ready
    Exited = $proc.HasExited
    ExitCode = $exitCode
    StdoutPath = $stdoutPath
    StderrPath = $stderrPath
    Output = $ioSummary
  }
}

function Start-EarlyClipboardReader([uint32]$InitialSeq, [string]$OutPath, [string]$ReadyPath) {
  $scriptPath = Join-Path $script:proofLogDir ('early-reader-' + [guid]::NewGuid().ToString('N') + '.ps1')
  $code = @'
param([uint32]$InitialSeq, [string]$OutPath, [string]$ReadyPath)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class SeqProbe { [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber(); }'
Set-Content -Path $ReadyPath -Value 'ready' -Encoding UTF8
$deadline = [DateTime]::UtcNow.AddSeconds(60)
while ([DateTime]::UtcNow -lt $deadline) {
  $s = [SeqProbe]::GetClipboardSequenceNumber()
  if ($s -ne $InitialSeq) {
    $t = ''
    try { if ([System.Windows.Forms.Clipboard]::ContainsText()) { $t = [System.Windows.Forms.Clipboard]::GetText() } } catch {}
    Set-Content -Path $OutPath -Value "seq=$s text=$t" -Encoding UTF8
    break
  }
  Start-Sleep -Milliseconds 5
}
'@
  Set-Content -Path $scriptPath -Value $code -Encoding UTF8
  $stdoutPath = Join-Path $OutDir 'early-reader-stdout.log'
  $stderrPath = Join-Path $OutDir 'early-reader-stderr.log'
  Remove-Item $stdoutPath, $stderrPath -Force -ErrorAction SilentlyContinue
  $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @(
    '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass',
    '-File', "`"$scriptPath`"",
    '-InitialSeq', "$InitialSeq",
    '-OutPath', "`"$OutPath`"",
    '-ReadyPath', "`"$ReadyPath`""
  ) -NoNewWindow -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -PassThru
  return @{ Proc = $proc; StdoutPath = $stdoutPath; StderrPath = $stderrPath }
}

try {
  # Step 1: Install the built NSIS package and launch the app
  $nsisDir = Join-Path $PSScriptRoot '..\apps\desktop\src-tauri\target\x86_64-pc-windows-msvc\release\bundle\nsis'
  # By its exact name: a restored build cache can hold another build's installer.
  $config = Get-Content (Join-Path $PSScriptRoot '..\apps\desktop\src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
  $installer = Get-Item -Path (Join-Path $nsisDir "$($config.productName)_$($config.version)_x64-setup.exe") -ErrorAction SilentlyContinue
  if ($null -eq $installer) {
    Record-Step 'install' 'FAIL' "No NSIS installer found in $nsisDir"
    throw 'missing installer'
  }
  $installProc = Start-Process -FilePath $installer.FullName -ArgumentList '/S' -Wait -PassThru
  $script:installCompletedUtc = [DateTime]::UtcNow
  $exe = Join-Path $env:LOCALAPPDATA 'stella desktop\stella-desktop.exe'
  $script:appExe = $exe
  if ($installProc.ExitCode -ne 0 -or -not (Test-Path $exe)) {
    Record-Step 'install' 'FAIL' "Silent install exit=$($installProc.ExitCode), exe_exists=$(Test-Path $exe)"
    throw 'install failed'
  }
  $appData = Join-Path $env:APPDATA 'legal.stella.desktop'
  New-Item -ItemType Directory -Path $appData -Force | Out-Null
  Set-Content -Path (Join-Path $appData 'dictation-enabled') -Value 'on' -NoNewline
  Set-Content -Path (Join-Path $appData 'dictation-cleanup') -Value 'off' -NoNewline
  Set-Content -Path (Join-Path $appData 'dictation-bar-placement') -Value '"floating"' -NoNewline
  Set-Content -Path (Join-Path $appData 'dictation-insert-text') -Value '"paste"' -NoNewline
  Set-Content -Path (Join-Path $appData 'dictation-sounds') -Value 'off' -NoNewline

  if (Test-Path $script:proofLogPath) { Remove-Item $script:proofLogPath -Force }
  $env:STELLA_DICTATION_PROOF_LOG = $script:proofLogPath
  $env:STELLA_DICTATION_PROOF_TEXT = $script:proofBaseText

  # No published version may replace the build under test.
  $policy = 'HKLM:\Software\Policies\stella\Desktop'
  New-Item -Path $policy -Force | Out-Null
  New-ItemProperty -Path $policy -Name 'DisableUpdates' -PropertyType DWord -Value 1 -Force | Out-Null
  $builtHash = (Get-FileHash $exe).Hash

  $desktopLogStart = @(Get-DesktopLogLines).Count
  $script:appProc = Start-Process -FilePath $exe -PassThru
  $boot = Wait-AppStartedAndMinimized $desktopLogStart
  if (-not $boot.Ok) {
    Record-Step 'install' 'FAIL' $boot.Reason
    throw 'app startup failed'
  }
  Record-Step 'install' 'PASS' "Installed and started $exe (pid=$($script:appProc.Id)); $($boot.Reason)"
  # Wait 3 s after startup, as a person would, for the warmed preview window.
  Start-Sleep -Seconds 3

  # Pass 1: Full bar lifecycle + paste with plain text + HTML + RTF clipboard
  if (-not (Test-PassEnabled 'pass1')) {
    foreach ($s in @(
      'pass1-setup', 'pass1-first-double-press', 'pass1-start-and-bar',
      'pass1-pause-stream-closed', 'pass1-click-beside-bar',
      'pass1-click-in-rounded-corner', 'pass1-click-on-bar-nonbutton',
      'pass1-resume', 'pass1-paste-readback', 'pass1-clipboard-rich-restore',
      'pass1-focus-invariant'
    )) {
      Record-Step $s 'NOT RUN' 'left out on purpose'
    }
  } else {
  $hwnd = Start-FreshNotepad
  if ($hwnd -eq [IntPtr]::Zero) {
    Record-Step 'pass1-setup' 'NOT DRIVEN' 'Notepad did not become foreground window'
  } else {
    Start-FocusWatch $hwnd 'pass1-setup'
    $priorPlain = 'Prior clipboard plain text 12345'
    $priorHtml = Build-HtmlClipboardFragment '<b>Prior clipboard rich html</b>'
    $priorRtf = '{\rtf1\ansi Prior clipboard rich rtf}'
    $dataObj = [System.Windows.Forms.DataObject]::new()
    $dataObj.SetData([System.Windows.Forms.DataFormats]::UnicodeText, $priorPlain)
    $dataObj.SetData([System.Windows.Forms.DataFormats]::Html, $priorHtml)
    $dataObj.SetData([System.Windows.Forms.DataFormats]::Rtf, $priorRtf)
    [System.Windows.Forms.Clipboard]::SetDataObject($dataObj, $true)
    Start-Sleep -Milliseconds 200
    $pass1SeqBefore = [WinProofNative]::GetClipboardSequenceNumber()
    $pass1LogStart = @(Get-ProofLogLines).Count
    $pass1DesktopStart = @(Get-DesktopLogLines).Count
    $beforeBarCap = Capture-VirtualScreenBitmap
    Record-Step 'pass1-setup' 'PASS' "Maximized foreground Notepad; seeded plain+HTML+RTF clipboard (seq=$pass1SeqBefore)"

    # Start hands-free dictation via Ctrl+Alt+Space double-tap (retry up to 3 times if first cold press misses DOUBLE_TAP)
    $lockedAttempt = 0
    $attemptLogStart = $pass1LogStart
    $try1DeskStart = @(Get-DesktopLogLines).Count
    $try1StartUtcMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $try1EndUtcMs = $try1StartUtcMs
    for ($attempt = 1; $attempt -le 3; $attempt++) {
      $attemptLogStart = @(Get-ProofLogLines).Count
      if ($attempt -eq 1) {
        $try1DeskStart = @(Get-DesktopLogLines).Count
        $try1StartUtcMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      }
      Set-FocusStep "pass1-start-try$attempt"
      [WinProofNative]::PressCtrlAltSpace()
      Start-Sleep -Milliseconds 120
      [WinProofNative]::PressCtrlAltSpace()
      $secondPressAt = [DateTime]::UtcNow
      $sawOpenAndRegion = Wait-Until 1500 "pass1-start-try$attempt" {
        ((Get-LatestOpenStreamCount) -eq 1) -and ($null -ne (Get-LatestPreviewRegionsSince $attemptLogStart))
      }
      if ($sawOpenAndRegion) {
        $elapsedMs = ([DateTime]::UtcNow - $secondPressAt).TotalMilliseconds
        if ($elapsedMs -lt 700) {
          Start-Sleep -Milliseconds ([int][Math]::Ceiling(700 - $elapsedMs))
        }
        $stillOpen = ((Get-LatestOpenStreamCount) -eq 1) -and ($null -ne (Get-LatestPreviewRegionsSince $attemptLogStart))
        if ($stillOpen) {
          if ($attempt -eq 1) { $try1EndUtcMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
          $lockedAttempt = $attempt
          break
        }
      }
      if ($attempt -eq 1) { $try1EndUtcMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
      if ($attempt -lt 3) {
        Start-Sleep -Milliseconds 1000
      }
    }
    $try1DeskLines = @(Get-DesktopLogLines | Select-Object -Skip $try1DeskStart)
    $try1StallLines = @(Get-FileLinesSafe $script:stallsLogPath)
    $try1Diag = Test-StallRepeatAllowed `
      -DesktopLines $try1DeskLines `
      -StallLines $try1StallLines `
      -RepeatAlreadyUsed $true `
      -WindowBeginMs $try1StartUtcMs `
      -WindowEndMs $try1EndUtcMs
    $try1HoldsStr = if ($try1Diag.HoldDurationsMs.Count -gt 0) { ($try1Diag.HoldDurationsMs -join ',') } else { 'none' }
    $streamEvents = [System.Collections.Generic.List[string]]::new()
    $allProofLines = @(Get-ProofLogLines)
    for ($i = $pass1LogStart; $i -lt $allProofLines.Count; $i++) {
      if ($allProofLines[$i] -match 'ts_ms=(\d+)\s+(stream_(?:open|drop)\s+open_streams=\d+)') {
        $streamEvents.Add("$($Matches[1]):$($Matches[2])")
      }
    }
    $timingSummary = ($streamEvents -join '; ')
    if ($lockedAttempt -eq 1) {
      Record-Step 'pass1-first-double-press' 'PASS' "Locked hands-free on try 1 ($timingSummary; longest_gap=$($try1Diag.LongestGapForReportMs)ms)"
    } elseif ($lockedAttempt -gt 1) {
      Record-Step 'pass1-first-double-press' 'FAIL' "Finding: first double press did not lock hands-free (holds $try1HoldsStr ms, longest gap $($try1Diag.LongestGapForReportMs) ms); locked on try $lockedAttempt ($timingSummary)"
    } else {
      Record-Step 'pass1-first-double-press' 'FAIL' "Finding: did not lock hands-free after 3 double-press tries (try1 holds $try1HoldsStr ms, longest gap $($try1Diag.LongestGapForReportMs) ms; $timingSummary)"
    }

    $opened = ($lockedAttempt -gt 0)
    $hasRegions = $opened -and ($null -ne (Get-LatestPreviewRegionsSince $attemptLogStart))
    $hoverResult = $null
    $pauseHit = $null
    $whileBarCap = $null
    $afterHoverCap = $null
    if ($opened -and $hasRegions) {
      $whileBarCap = Capture-VirtualScreenBitmap
      $hoverResult = Hover-BarToRevealControls $attemptLogStart 'pass1-hover'
      $null = Wait-Until 5000 'pass1-bar-buttons' {
        $script:foundPause = Find-AppButtonByName $script:appProc.Id 'Pause dictation'
        $null -ne $script:foundPause
      }
      $pauseHit = $script:foundPause
      $afterHoverCap = Capture-VirtualScreenBitmap
    }
    if ($opened -and $null -ne $pauseHit) {
      $barRectVis = [WinProofNative+RECT]::new()
      $gotVisRect = [WinProofNative]::GetWindowRect($pauseHit.WindowHwnd, [ref]$barRectVis)
      $panelVisible = [WinProofNative]::IsWindowVisible($pauseHit.WindowHwnd)
      $visDiff = if ($gotVisRect -and $null -ne $whileBarCap) {
        Compare-ScreenRegionChanged $beforeBarCap $whileBarCap $barRectVis
      } else {
        [pscustomobject]@{ Total = 0; Changed = 0 }
      }
      $hoverDiff = if ($gotVisRect -and $null -ne $afterHoverCap) {
        Compare-ScreenRegionChanged $beforeBarCap $afterHoverCap $barRectVis
      } else {
        [pscustomobject]@{ Total = 0; Changed = 0 }
      }
      if ($visDiff.Changed -gt 0 -and $hoverDiff.Changed -gt 0 -and $panelVisible) {
        Record-Step 'pass1-start-and-bar' 'PASS' "Bar visible before hover (changed_px=$($visDiff.Changed)/$($visDiff.Total)) and after hover (changed_px=$($hoverDiff.Changed)/$($hoverDiff.Total)), IsWindowVisible=$panelVisible, hover expanded $($hoverResult.InitialWidth)->$($hoverResult.ExpandedWidth), Pause found, open_streams=1"
      } else {
        Record-Step 'pass1-start-and-bar' 'FAIL' "Bar visibility failed: before_hover=$($visDiff.Changed)/$($visDiff.Total) after_hover=$($hoverDiff.Changed)/$($hoverDiff.Total) IsWindowVisible=$panelVisible"
      }
    } else {
      $allBtnNames = Get-AllAppButtonNames $script:appProc.Id
      $hoverInfo = if ($null -ne $hoverResult) { "expanded=$($hoverResult.Expanded) width=$($hoverResult.InitialWidth)->$($hoverResult.ExpandedWidth)" } else { 'no-hover' }
      Record-Step 'pass1-start-and-bar' 'FAIL' "opened=$opened has_regions=$hasRegions $hoverInfo pause_found=$($null -ne $pauseHit) buttons=[$allBtnNames] open_streams=$(Get-LatestOpenStreamCount)"
    }
    if ($null -ne $beforeBarCap) { $beforeBarCap.Bitmap.Dispose() }
    if ($null -ne $whileBarCap) { $whileBarCap.Bitmap.Dispose() }
    if ($null -ne $afterHoverCap) { $afterHoverCap.Bitmap.Dispose() }

    # Pause via real SendInput click and prove open_streams drops to 0 and stays 0
    $resumeHit = $null
    if ($null -ne $pauseHit) {
      $px = [int]($pauseHit.Rect.Left + $pauseHit.Rect.Width / 2)
      $py = [int]($pauseHit.Rect.Top + $pauseHit.Rect.Height / 2)
      if (-not (Click-StellaPoint $pauseHit.WindowHwnd $px $py 'pass1-pause' $false)) {
        Record-Step 'pass1-pause-stream-closed' 'FAIL' $script:lastClickError
      } else {
        $dropped = Wait-Until 5000 'pass1-pause' { (Get-LatestOpenStreamCount) -eq 0 }
        $stayedClosed = $dropped
        if ($dropped) {
          Set-FocusStep 'pass1-paused-hold'
          $checkSw = [System.Diagnostics.Stopwatch]::StartNew()
          while ($checkSw.ElapsedMilliseconds -lt 1500) {
            if ((Get-LatestOpenStreamCount) -ne 0) { $stayedClosed = $false; break }
            Start-Sleep -Milliseconds 100
          }
        }
        $resumeFound = Wait-Until 4000 'pass1-pause' {
          $script:foundResume = Find-AppButtonByName $script:appProc.Id 'Resume dictation'
          $null -ne $script:foundResume
        }
        $resumeHit = $script:foundResume
        if ($dropped -and $stayedClosed -and $resumeFound) {
          Record-Step 'pass1-pause-stream-closed' 'PASS' 'Clicked Pause via SendInput; open_streams=0 sustained 1.5s; Resume shown'
        } else {
          $allBtnNames = Get-AllAppButtonNames $script:appProc.Id
          Record-Step 'pass1-pause-stream-closed' 'FAIL' "dropped=$dropped stayed_closed=$stayedClosed resume_shown=$resumeFound buttons=[$allBtnNames] open_streams=$(Get-LatestOpenStreamCount)"
        }
      }
    } else {
      Record-Step 'pass1-pause-stream-closed' 'NOT DRIVEN' 'Pause button not located'
    }

    # Click beside the bar (inside bar HWND rect, outside every region, over Notepad)
    # and click ON the bar where there is no button (caret must NOT move).
    if ($null -ne $resumeHit) {
      $barHwnd = $resumeHit.WindowHwnd
      $barRect = [WinProofNative+RECT]::new()
      $gotBarRect = [WinProofNative]::GetWindowRect($barHwnd, [ref]$barRect)
      $npClient = [WinProofNative]::GetClientScreenRect($hwnd)
      $loggedRegions = Get-LatestPreviewRegionsSince $pass1LogStart
      $screenRegions = @(Convert-LoggedRegionsToScreen $barRect $loggedRegions)
      $regionsDesc = (@($screenRegions | ForEach-Object { "($($_.Left),$($_.Top),$($_.Right),$($_.Bottom))" })) -join ' '
      $barDesc = "($($barRect.Left),$($barRect.Top),$($barRect.Right),$($barRect.Bottom))"
      $btnCx = [int]($resumeHit.Rect.Left + $resumeHit.Rect.Width / 2)
      $btnCy = [int]($resumeHit.Rect.Top + $resumeHit.Rect.Height / 2)

      $btnInRegion = $false
      foreach ($rg in $screenRegions) {
        if (Point-InRect $btnCx $btnCy $rg.Left $rg.Top $rg.Right $rg.Bottom) { $btnInRegion = $true; break }
      }
      if (-not $gotBarRect -or $screenRegions.Count -eq 0) {
        Record-Step 'pass1-click-beside-bar' 'NOT DRIVEN' "Missing bar rect ($gotBarRect) or logged regions ($($screenRegions.Count)); bar=$barDesc"
        Record-Step 'pass1-click-in-rounded-corner' 'NOT DRIVEN' 'Missing bar rect or logged regions'
        Record-Step 'pass1-click-on-bar-nonbutton' 'NOT DRIVEN' 'Missing bar rect or logged regions'
      } elseif (-not $btnInRegion) {
        Record-Step 'pass1-click-beside-bar' 'FAIL' "Coordinate mismatch: UIA button center ($btnCx,$btnCy) not inside regions [$regionsDesc] for bar=$barDesc"
        Record-Step 'pass1-click-in-rounded-corner' 'NOT DRIVEN' 'Coordinate conversion failed'
        Record-Step 'pass1-click-on-bar-nonbutton' 'NOT DRIVEN' 'Coordinate conversion failed'
      } else {
        $besidePt = $null
        for ($y = $barRect.Top + 6; $y -le $barRect.Bottom - 6 -and $null -eq $besidePt; $y += 8) {
          for ($x = $barRect.Left + 6; $x -le $barRect.Right - 6 -and $null -eq $besidePt; $x += 8) {
            if (-not (Point-InRect $x $y ($npClient.Left + 4) ($npClient.Top + 4) ($npClient.Right - 4) ($npClient.Bottom - 4))) { continue }
            $inAny = $false
            foreach ($rg in $screenRegions) {
              if (Point-InRect $x $y ($rg.Left - 8) ($rg.Top - 8) ($rg.Right + 8) ($rg.Bottom + 8)) { $inAny = $true; break }
            }
            if (-not $inAny) { $besidePt = [pscustomobject]@{ X = $x; Y = $y } }
          }
        }
        $filler = (("0123456789 " * 20) + "`r`n") * 60
        $seededEdit = [WinProofNative]::SetClassicEditText($hwnd, $filler)
        $caretBefore = [WinProofNative]::GetEditCaretIndex($hwnd)
        if ($null -eq $besidePt) {
          Record-Step 'pass1-click-beside-bar' 'NOT DRIVEN' "No point found inside bar=$barDesc outside regions=[$regionsDesc] over Notepad"
        } elseif (-not $seededEdit -or $caretBefore -lt 0) {
          Record-Step 'pass1-click-beside-bar' 'NOT DRIVEN' "Notepad Edit control unavailable for caret probe; bar=$barDesc regions=[$regionsDesc] pt=($($besidePt.X),$($besidePt.Y))"
        } else {
          Click-ScreenPoint $besidePt.X $besidePt.Y 'pass1-click-beside'
          $caretAfter = [WinProofNative]::GetEditCaretIndex($hwnd)
          if ($caretAfter -gt $caretBefore) {
            Record-Step 'pass1-click-beside-bar' 'PASS' "bar=$barDesc regions=[$regionsDesc] pt=($($besidePt.X),$($besidePt.Y)); Notepad caret moved $caretBefore->$caretAfter"
          } else {
            Record-Step 'pass1-click-beside-bar' 'FAIL' "bar=$barDesc regions=[$regionsDesc] pt=($($besidePt.X),$($besidePt.Y)); Notepad caret did not move ($caretBefore->$caretAfter)"
          }
        }

        # Re-hover bar so buttons and rounded capsule are expanded
        $null = Hover-BarToRevealControls $pass1LogStart 'pass1-rehover-on-bar'
        $loggedAfterHover = Get-LatestPreviewRegionsSince $pass1LogStart
        $hoverRegions = @(Convert-LoggedRegionsToScreen $barRect $loggedAfterHover)
        $barScale = 1.0
        if ($null -ne $loggedAfterHover -and $loggedAfterHover.Origin -match '^([0-9.\-]+),([0-9.\-]+),([0-9.\-]+)$') {
          $barScale = [double]$Matches[3]
        }
        $radiusPx = [int][Math]::Ceiling(22.0 * $barScale)

        # Rounded corner click: 4 px inside the region's top-left bounding box corner (outside the 22px radius) must pass through to Notepad
        if ($hoverRegions.Count -eq 0 -or -not $seededEdit) {
          Record-Step 'pass1-click-in-rounded-corner' 'NOT DRIVEN' 'No hovered region or Edit control available'
        } else {
          $cornerRg = $hoverRegions[0]
          $cornerX = $cornerRg.Left + 4
          $cornerY = $cornerRg.Top + 4
          [void][WinProofNative]::SetClassicEditText($hwnd, $filler)
          $caretBeforeCorner = [WinProofNative]::GetEditCaretIndex($hwnd)
          Click-ScreenPoint $cornerX $cornerY 'pass1-click-rounded-corner'
          $caretAfterCorner = [WinProofNative]::GetEditCaretIndex($hwnd)
          if ($caretAfterCorner -gt $caretBeforeCorner) {
            Record-Step 'pass1-click-in-rounded-corner' 'PASS' "Clicked rounded corner ($cornerX,$cornerY) of region ($($cornerRg.Left),$($cornerRg.Top),$($cornerRg.Right),$($cornerRg.Bottom)); Notepad caret moved $caretBeforeCorner->$caretAfterCorner"
          } else {
            Record-Step 'pass1-click-in-rounded-corner' 'FAIL' "Clicked rounded corner ($cornerX,$cornerY) of region ($($cornerRg.Left),$($cornerRg.Top),$($cornerRg.Right),$($cornerRg.Bottom)); Notepad caret did not move ($caretBeforeCorner->$caretAfterCorner)"
          }
        }

        # Re-hover bar and click on the vertical middle of the region, at least one radius (22 logical px) from left/right edges and >=4 px from every button
        $null = Hover-BarToRevealControls $pass1LogStart 'pass1-rehover-middle'
        $loggedForMiddle = Get-LatestPreviewRegionsSince $pass1LogStart
        $middleRegions = @(Convert-LoggedRegionsToScreen $barRect $loggedForMiddle)
        $allButtons = @(Get-AllAppButtonRects $barHwnd)
        $onBarPt = $null
        foreach ($rg in $middleRegions) {
          $midY = [int](($rg.Top + $rg.Bottom) / 2)
          for ($x = $rg.Left + $radiusPx; $x -le $rg.Right - $radiusPx -and $null -eq $onBarPt; $x += 4) {
            $onBtn = $false
            foreach ($br in $allButtons) {
              if (Point-InRect $x $midY ([int]$br.Left - 4) ([int]$br.Top - 4) ([int]$br.Right + 4) ([int]$br.Bottom + 4)) { $onBtn = $true; break }
            }
            if (-not $onBtn) { $onBarPt = [pscustomobject]@{ X = $x; Y = $midY } }
          }
        }
        if ($null -eq $onBarPt -or -not $seededEdit) {
          Record-Step 'pass1-click-on-bar-nonbutton' 'NOT DRIVEN' "No non-button point found on vertical middle inside regions=[$regionsDesc] (radius_px=$radiusPx, buttons=$($allButtons.Count))"
        } else {
          [void][WinProofNative]::SetClassicEditText($hwnd, $filler)
          $caretBeforeBar = [WinProofNative]::GetEditCaretIndex($hwnd)
          Click-ScreenPoint $onBarPt.X $onBarPt.Y 'pass1-click-on-bar'
          $caretAfterBar = [WinProofNative]::GetEditCaretIndex($hwnd)
          if ($caretAfterBar -eq $caretBeforeBar) {
            Record-Step 'pass1-click-on-bar-nonbutton' 'PASS' "Clicked non-button point ($($onBarPt.X),$($onBarPt.Y)) on vertical middle of bar region; Notepad caret stayed at $caretBeforeBar"
          } else {
            Record-Step 'pass1-click-on-bar-nonbutton' 'FAIL' "Click on bar at ($($onBarPt.X),$($onBarPt.Y)) leaked to Notepad (caret $caretBeforeBar->$caretAfterBar)"
          }
        }
        if ($seededEdit) { [void][WinProofNative]::SetClassicEditText($hwnd, '') }
      }
    } else {
      Record-Step 'pass1-click-beside-bar' 'NOT DRIVEN' 'Bar not in paused state'
      Record-Step 'pass1-click-in-rounded-corner' 'NOT DRIVEN' 'Bar not in paused state'
      Record-Step 'pass1-click-on-bar-nonbutton' 'NOT DRIVEN' 'Bar not in paused state'
    }

    # Resume via real SendInput click (hover first to ensure buttons are expanded)
    $resumeLogMark = @(Get-ProofLogLines).Count
    if ($null -ne $resumeHit) {
      $null = Hover-BarToRevealControls $pass1LogStart 'pass1-hover-resume'
      $freshResume = Find-AppButtonByName $script:appProc.Id 'Resume dictation'
      if ($null -eq $freshResume) {
        $allBtnNames = Get-AllAppButtonNames $script:appProc.Id
        Record-Step 'pass1-resume' 'FAIL' "Resume button missing after hover; buttons=[$allBtnNames]"
      } else {
        $resumeLogMark = @(Get-ProofLogLines).Count
        $rx = [int]($freshResume.Rect.Left + $freshResume.Rect.Width / 2)
        $ry = [int]($freshResume.Rect.Top + $freshResume.Rect.Height / 2)
        if (-not (Click-StellaPoint $freshResume.WindowHwnd $rx $ry 'pass1-resume' $false)) {
          Record-Step 'pass1-resume' 'FAIL' $script:lastClickError
        } else {
          $reopened = Wait-Until 5000 'pass1-resume' { (Get-LatestOpenStreamCount) -eq 1 }
          if ($reopened) {
            Record-Step 'pass1-resume' 'PASS' 'Clicked Resume via SendInput; open_streams=1'
          } else {
            Record-Step 'pass1-resume' 'FAIL' "open_streams=$(Get-LatestOpenStreamCount) after clicking Resume"
          }
        }
      }
    } else {
      Record-Step 'pass1-resume' 'NOT DRIVEN' 'Resume button not located'
    }

    # Finish dictation only if a dictation is actually open; verify exact Notepad text + post-resume text + clipboard sequence changed + desktop.log + rich restore
    Start-Sleep -Milliseconds 700
    $finishHit = if ($opened) { Find-AppButtonByName $script:appProc.Id 'Finish dictation' } else { $null }
    $dictationActiveForFinish = $opened -and (((Get-LatestOpenStreamCount) -eq 1) -or ($null -ne $finishHit))
    if (-not $dictationActiveForFinish) {
      Record-Step 'pass1-paste-readback' 'NOT DRIVEN' "No active dictation open to finish (lockedAttempt=$lockedAttempt open_streams=$(Get-LatestOpenStreamCount))"
      Record-Step 'pass1-clipboard-rich-restore' 'NOT DRIVEN' 'No dictation finished'
    } else {
      $finishClickedOk = $true
      if ($null -ne $finishHit) {
        $fx = [int]($finishHit.Rect.Left + $finishHit.Rect.Width / 2)
        $fy = [int]($finishHit.Rect.Top + $finishHit.Rect.Height / 2)
        $finishClickedOk = Click-StellaPoint $finishHit.WindowHwnd $fx $fy 'pass1-finish' $false
      } else {
        Set-FocusStep 'pass1-finish'
        [WinProofNative]::PressCtrlAltSpace()
      }
      if (-not $finishClickedOk) {
        Record-Step 'pass1-paste-readback' 'FAIL' $script:lastClickError
        Record-Step 'pass1-clipboard-rich-restore' 'NOT DRIVEN' 'Finish click failed'
      } else {
      $textArrived = Wait-Until 10000 'pass1-paste' { -not [string]::IsNullOrEmpty((Read-NotepadText $hwnd)) }
      Start-Sleep -Milliseconds 300
      $gotText = Read-NotepadText $hwnd
      $expectedText = Get-TranscribedSince $attemptLogStart
      $postResumeText = Get-TranscribedSince $resumeLogMark
      $pass1SeqAfter = [WinProofNative]::GetClipboardSequenceNumber()
      $cmp = Compare-ExactDictatedText $gotText $expectedText
      $hasPostResume = (-not [string]::IsNullOrEmpty($postResumeText)) -and $gotText.Contains($postResumeText)
      $pass1LogMatch = Wait-PasteHoldRestoreLog $pass1DesktopStart 8000
      if (-not $textArrived -or -not $cmp.Ok) {
        Record-Step 'pass1-paste-readback' 'FAIL' $cmp.Detail
      } elseif (-not $hasPostResume) {
        Record-Step 'pass1-paste-readback' 'FAIL' "Post-resume text missing (post_resume='$postResumeText', got='$gotText')"
      } elseif ($pass1SeqAfter -eq $pass1SeqBefore) {
        Record-Step 'pass1-paste-readback' 'FAIL' "typed instead of pasted (GetClipboardSequenceNumber unchanged at $pass1SeqBefore)"
      } elseif (-not $pass1LogMatch) {
        Record-Step 'pass1-paste-readback' 'FAIL' 'desktop.log missing method=pasted and hold clipboard=Restored'
      } else {
        Record-Step 'pass1-paste-readback' 'PASS' "$($cmp.Detail); post_resume='$postResumeText' included; clipboard seq $pass1SeqBefore->$pass1SeqAfter; desktop.log method=pasted + hold clipboard=Restored"
      }

      # Wait for 3s hold + clipboard restore and compare plain, HTML, RTF and device-only marks
      $restoredRich = Wait-Until 8000 'pass1-clipboard-restore' {
        $d = [System.Windows.Forms.Clipboard]::GetDataObject()
        if ($null -eq $d) { return $false }
        $p = $d.GetData([System.Windows.Forms.DataFormats]::UnicodeText)
        $h = $d.GetData([System.Windows.Forms.DataFormats]::Html)
        $r = $d.GetData([System.Windows.Forms.DataFormats]::Rtf)
        ($p -ceq $priorPlain) -and ($h -ceq $priorHtml) -and ($r -ceq $priorRtf)
      }
      $marks1 = Test-ClipboardDeviceOnlyMarks
      if ($restoredRich -and $marks1.Ok) {
        Record-Step 'pass1-clipboard-rich-restore' 'PASS' 'Plain text, HTML, and RTF formats restored identically with device-only marks (history=0, cloud=0)'
      } else {
        $d = [System.Windows.Forms.Clipboard]::GetDataObject()
        $pOk = ($null -ne $d) -and ($d.GetData([System.Windows.Forms.DataFormats]::UnicodeText) -ceq $priorPlain)
        $hOk = ($null -ne $d) -and ($d.GetData([System.Windows.Forms.DataFormats]::Html) -ceq $priorHtml)
        $rOk = ($null -ne $d) -and ($d.GetData([System.Windows.Forms.DataFormats]::Rtf) -ceq $priorRtf)
        Record-Step 'pass1-clipboard-rich-restore' 'FAIL' "Mismatch after hold restore: plain=$pOk html=$hOk rtf=$rOk history=$($marks1.History) cloud=$($marks1.Cloud)"
      }
      }
    }

    $v1 = @(Stop-FocusWatch)
    if ($v1.Count -eq 0) {
      Record-Step 'pass1-focus-invariant' 'PASS' 'Notepad kept foreground focus at every 5ms poll'
    } else {
      Record-Step 'pass1-focus-invariant' 'FAIL' "$($v1.Count) non-Notepad poll(s); first: $($v1[0])"
    }
  }
  }

  # Quick pauses: pause and resume several times in a row, each pause clicked
  # while the speech of that stretch still plays. Every stretch must be in the
  # text once and in order.
  if (-not (Test-PassEnabled 'pass1')) {
    Record-Step 'quick-pauses' 'NOT RUN' 'left out on purpose'
  } else {
    $quickCycles = 6
    $quickHwnd = Start-FreshNotepad
    $quickLogStart = @(Get-ProofLogLines).Count
    $quickLock = $null
    if ($quickHwnd -eq [IntPtr]::Zero) {
      Record-Step 'quick-pauses' 'NOT DRIVEN' 'Notepad did not become foreground window'
    } else {
      $quickLock = Start-HandsFreeLocked 'quick-start'
      if (-not $quickLock.Locked) {
        Record-Step 'quick-pauses' 'FAIL' $quickLock.FailReason
      } else {
      $quickError = ''
      $quickGaps = [System.Collections.Generic.List[string]]::new()
      $null = Hover-BarToRevealControls $quickLogStart 'quick-hover'
      for ($cycle = 1; $cycle -le $quickCycles -and $quickError -eq ''; $cycle++) {
        foreach ($action in @(@('Pause dictation', 0), @('Resume dictation', 1))) {
          $script:quickHit = $null
          $null = Wait-Until 4000 "quick-find-$cycle" {
            $script:quickHit = Find-AppButtonByName $script:appProc.Id $action[0]
            $null -ne $script:quickHit
          }
          if ($null -eq $script:quickHit) {
            $quickError = "cycle ${cycle}: '$($action[0])' not found; buttons=[$(Get-AllAppButtonNames $script:appProc.Id)]"
            break
          }
          $qx = [int]($script:quickHit.Rect.Left + $script:quickHit.Rect.Width / 2)
          $qy = [int]($script:quickHit.Rect.Top + $script:quickHit.Rect.Height / 2)
          if (-not (Click-StellaPoint $script:quickHit.WindowHwnd $qx $qy "quick-$cycle" $false)) {
            $quickError = "cycle ${cycle}: $($script:lastClickError)"
            break
          }
          if (-not (Wait-Until 5000 "quick-stream-$cycle" { (Get-LatestOpenStreamCount) -eq $action[1] })) {
            $quickError = "cycle ${cycle}: open_streams=$(Get-LatestOpenStreamCount) after '$($action[0])'"
            break
          }
          if ($action[1] -eq 1) { Start-Sleep -Milliseconds 700 }
        }
      }
      # Each stream starts with speech, so its first and last moment tell how
      # soon after it the pause came.
      $quickOpenAt = 0
      foreach ($line in @(Get-ProofLogLines | Select-Object -Skip $quickLogStart)) {
        if ($line -match 'ts_ms=(\d+)\s+stream_open') { $quickOpenAt = [long]$Matches[1] }
        elseif ($line -match 'ts_ms=(\d+)\s+stream_drop' -and $quickOpenAt -gt 0) { $quickGaps.Add("$([long]$Matches[1] - $quickOpenAt)") }
      }
      [WinProofNative]::PressCtrlAltSpace()
      $null = Wait-Until 10000 'quick-paste' { -not [string]::IsNullOrEmpty((Read-NotepadText $quickHwnd)) }
      Start-Sleep -Milliseconds 500
      $quickGot = Read-NotepadText $quickHwnd
      $quickCmp = Compare-ExactDictatedText $quickGot (Get-TranscribedSince $quickLogStart)
      $quickStretches = [regex]::Matches($quickGot, '\[\d+\]').Count
      $quickDetail = "stretches=$quickStretches cycles=$quickCycles open_ms=[$($quickGaps -join ',')] $($quickCmp.Detail)"
      if ($quickError -ne '') {
        Record-Step 'quick-pauses' 'FAIL' "$quickError; $quickDetail"
      } elseif (-not $quickCmp.Ok -or $quickStretches -lt ($quickCycles + 1)) {
        Record-Step 'quick-pauses' 'FAIL' $quickDetail
      } else {
        $quickPass = Resolve-PassStatus $quickLock $quickDetail
        Record-Step 'quick-pauses' $quickPass.Status $quickPass.Reason
      }
      # The paste gives the clipboard back before the next part starts.
      Start-Sleep -Seconds 4
      }
    }
    Close-TrackedNotepad
  }

  # Pass 2a: CF_DIB placed first on clipboard -> must be PASTED and bytes restored identically
  if (-not (Test-PassEnabled 'pass2')) {
    foreach ($s in @('pass2a-clipboard-dib-paste', 'pass2b-clipboard-bitmap-fallback', 'pass2c-clipboard-files-restore')) {
      Record-Step $s 'NOT RUN' 'left out on purpose'
    }
  } else {
  $hwnd = Start-FreshNotepad
  if ($hwnd -eq [IntPtr]::Zero) {
    Record-Step 'pass2a-clipboard-dib-paste' 'NOT DRIVEN' 'Notepad did not become foreground window'
  } else {
    Start-FocusWatch $hwnd 'pass2a-dib-setup'
    $wantDib = New-SyntheticCfDibBytes
    $setDibOk = [WinProofNative]::SetClipboardCfDib($wantDib)
    Start-Sleep -Milliseconds 200
    $seqBefore = [WinProofNative]::GetClipboardSequenceNumber()
    $logStart = @(Get-ProofLogLines).Count
    $deskStart = @(Get-DesktopLogLines).Count
    if (-not $setDibOk) {
      $v = @(Stop-FocusWatch)
      Record-Step 'pass2a-clipboard-dib-paste' 'FAIL' 'SetClipboardCfDib failed'
    } else {
      $lock2a = Start-HandsFreeLocked 'pass2a-dib-start' -OpenTimeoutMs 8000 -PostLockWaitMs 0
      if (-not $lock2a.Locked) {
        $v = @(Stop-FocusWatch)
        Record-Step 'pass2a-clipboard-dib-paste' 'FAIL' "$($lock2a.FailReason); open_streams=$(Get-LatestOpenStreamCount), focus_violations=$($v.Count)"
      } else {
        Start-Sleep -Milliseconds 700
        Set-FocusStep 'pass2a-dib-finish'
        [WinProofNative]::PressCtrlAltSpace()
        $arrived = Wait-Until 10000 'pass2a-dib-paste' { -not [string]::IsNullOrEmpty((Read-NotepadText $hwnd)) }
        Start-Sleep -Milliseconds 300
        $gotText = Read-NotepadText $hwnd
        $expected = Get-TranscribedSince $logStart
        $cmp = Compare-ExactDictatedText $gotText $expected
        $seqAfter = [WinProofNative]::GetClipboardSequenceNumber()
        $dibRestored = Wait-Until 8000 'pass2a-dib-restore' {
          $gotDib = [WinProofNative]::GetClipboardCfDib()
          Compare-ByteArraysEqual $gotDib $wantDib
        }
        $marks2a = Test-ClipboardDeviceOnlyMarks
        $logOk = Wait-PasteHoldRestoreLog $deskStart 8000
        $v = @(Stop-FocusWatch)
        if (-not $arrived -or -not $cmp.Ok) {
          Record-Step 'pass2a-clipboard-dib-paste' 'FAIL' $cmp.Detail
        } elseif ($seqAfter -eq $seqBefore) {
          Record-Step 'pass2a-clipboard-dib-paste' 'FAIL' "typed instead of pasted (GetClipboardSequenceNumber unchanged at $seqBefore)"
        } elseif (-not $dibRestored -or -not $marks2a.Ok -or -not $logOk -or $v.Count -gt 0) {
          Record-Step 'pass2a-clipboard-dib-paste' 'FAIL' "dib_restored=$dibRestored marks=$($marks2a.Ok) desktop_log=$logOk focus_violations=$($v.Count)"
        } else {
          $p2aPass = Resolve-PassStatus $lock2a "$($cmp.Detail); seq $seqBefore->$seqAfter; CF_DIB ($($wantDib.Length)B) restored with device-only marks after hold; focus held"
          Record-Step 'pass2a-clipboard-dib-paste' $p2aPass.Status $p2aPass.Reason
        }
      }
    }
  }

  # Pass 2b: SetImage (CF_BITMAP with no preceding DIB) -> must be TYPED, seq unchanged, image identical, reason=SnapshotUnavailable
  $hwnd = Start-FreshNotepad
  if ($hwnd -eq [IntPtr]::Zero) {
    Record-Step 'pass2b-clipboard-bitmap-fallback' 'NOT DRIVEN' 'Notepad did not become foreground window'
  } else {
    Start-FocusWatch $hwnd 'pass2b-bmp-setup'
    $img = [System.Drawing.Bitmap]::new(16, 16)
    for ($y = 0; $y -lt 16; $y++) {
      for ($x = 0; $x -lt 16; $x++) {
        $col = if ((($x + $y) % 2) -eq 0) { [System.Drawing.Color]::FromArgb(255, 20, 90, 180) } else { [System.Drawing.Color]::FromArgb(255, 220, 230, 240) }
        $img.SetPixel($x, $y, $col)
      }
    }
    $wantImgHash = Get-BitmapPixelHash $img
    [System.Windows.Forms.Clipboard]::SetImage($img)
    $img.Dispose()
    Start-Sleep -Milliseconds 200
    $seqBefore = [WinProofNative]::GetClipboardSequenceNumber()
    $logStart = @(Get-ProofLogLines).Count
    $deskStart = @(Get-DesktopLogLines).Count
    $lock2b = Start-HandsFreeLocked 'pass2b-bmp-start' -OpenTimeoutMs 8000 -PostLockWaitMs 0
    if (-not $lock2b.Locked) {
      $v = @(Stop-FocusWatch)
      Record-Step 'pass2b-clipboard-bitmap-fallback' 'FAIL' "$($lock2b.FailReason); open_streams=$(Get-LatestOpenStreamCount), focus_violations=$($v.Count)"
    } else {
      Start-Sleep -Milliseconds 700
      Set-FocusStep 'pass2b-bmp-finish'
      [WinProofNative]::PressCtrlAltSpace()
      $arrived = Wait-Until 10000 'pass2b-bmp-type' { -not [string]::IsNullOrEmpty((Read-NotepadText $hwnd)) }
      Start-Sleep -Milliseconds 500
      $gotText = Read-NotepadText $hwnd
      $expected = Get-TranscribedSince $logStart
      $cmp = Compare-ExactDictatedText $gotText $expected
      $seqAfter = [WinProofNative]::GetClipboardSequenceNumber()
      $imgStillSame = $false
      if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
        $gotImg = [System.Windows.Forms.Clipboard]::GetImage()
        if ($null -ne $gotImg) {
          try { $imgStillSame = ((Get-BitmapPixelHash $gotImg) -eq $wantImgHash) } finally { $gotImg.Dispose() }
        }
      }
      $logOk = Wait-Until 6000 'pass2b-bmp-log' {
        $null -ne (Find-DesktopLogMatchSince $deskStart @('method=typed', 'reason=SnapshotUnavailable'))
      }
      $v = @(Stop-FocusWatch)
      if (-not $arrived -or -not $cmp.Ok) {
        Record-Step 'pass2b-clipboard-bitmap-fallback' 'FAIL' $cmp.Detail
      } elseif ($seqAfter -ne $seqBefore) {
        Record-Step 'pass2b-clipboard-bitmap-fallback' 'FAIL' "Expected typed fallback with unchanged clipboard, but seq changed $seqBefore->$seqAfter"
      } elseif (-not $imgStillSame -or -not $logOk -or $v.Count -gt 0) {
        Record-Step 'pass2b-clipboard-bitmap-fallback' 'FAIL' "image_same=$imgStillSame desktop_log_snapshot_unavailable=$logOk focus_violations=$($v.Count)"
      } else {
        $p2bPass = Resolve-PassStatus $lock2b "$($cmp.Detail); seq unchanged ($seqBefore); bitmap identical; method=typed reason=SnapshotUnavailable; focus held"
        Record-Step 'pass2b-clipboard-bitmap-fallback' $p2bPass.Status $p2bPass.Reason
      }
    }
  }

  # Pass 2c: Clipboard file-drop restore
  $hwnd = Start-FreshNotepad
  if ($hwnd -eq [IntPtr]::Zero) {
    Record-Step 'pass2c-clipboard-files-restore' 'NOT DRIVEN' 'Notepad did not become foreground window'
  } else {
    Start-FocusWatch $hwnd 'pass2c-files-setup'
    $f1 = Join-Path $OutDir 'sample-a.txt'
    $f2 = Join-Path $OutDir 'sample-b.txt'
    Set-Content -Path $f1 -Value 'a' -NoNewline
    Set-Content -Path $f2 -Value 'b' -NoNewline
    $files = [System.Collections.Specialized.StringCollection]::new()
    [void]$files.Add($f1)
    [void]$files.Add($f2)
    [System.Windows.Forms.Clipboard]::SetFileDropList($files)
    Start-Sleep -Milliseconds 200
    $seqBefore = [WinProofNative]::GetClipboardSequenceNumber()
    $logStart = @(Get-ProofLogLines).Count
    $deskStart = @(Get-DesktopLogLines).Count
    $lock2c = Start-HandsFreeLocked 'pass2c-files-start' -OpenTimeoutMs 8000 -PostLockWaitMs 0
    if (-not $lock2c.Locked) {
      $v = @(Stop-FocusWatch)
      Record-Step 'pass2c-clipboard-files-restore' 'FAIL' "$($lock2c.FailReason); open_streams=$(Get-LatestOpenStreamCount), focus_violations=$($v.Count)"
    } else {
      Start-Sleep -Milliseconds 700
      Set-FocusStep 'pass2c-files-finish'
      [WinProofNative]::PressCtrlAltSpace()
      $arrived = Wait-Until 10000 'pass2c-files-paste' { -not [string]::IsNullOrEmpty((Read-NotepadText $hwnd)) }
      Start-Sleep -Milliseconds 300
      $gotText = Read-NotepadText $hwnd
      $expected = Get-TranscribedSince $logStart
      $cmp = Compare-ExactDictatedText $gotText $expected
      $seqAfter = [WinProofNative]::GetClipboardSequenceNumber()
      $filesRestored = Wait-Until 8000 'pass2c-files-restore' {
        if (-not [System.Windows.Forms.Clipboard]::ContainsFileDropList()) { return $false }
        $got = [System.Windows.Forms.Clipboard]::GetFileDropList()
        ($got.Count -eq 2) -and ($got[0] -eq $f1) -and ($got[1] -eq $f2)
      }
      $marks2c = Test-ClipboardDeviceOnlyMarks
      $logOk = Wait-PasteHoldRestoreLog $deskStart 8000
      $v = @(Stop-FocusWatch)
      if (-not $arrived -or -not $cmp.Ok) {
        Record-Step 'pass2c-clipboard-files-restore' 'FAIL' $cmp.Detail
      } elseif ($seqAfter -eq $seqBefore) {
        Record-Step 'pass2c-clipboard-files-restore' 'FAIL' "typed instead of pasted (GetClipboardSequenceNumber unchanged at $seqBefore)"
      } elseif (-not $filesRestored -or -not $marks2c.Ok -or -not $logOk -or $v.Count -gt 0) {
        Record-Step 'pass2c-clipboard-files-restore' 'FAIL' "files_restored=$filesRestored marks=$($marks2c.Ok) desktop_log=$logOk focus_violations=$($v.Count)"
      } else {
        $p2cPass = Resolve-PassStatus $lock2c "$($cmp.Detail); seq $seqBefore->$seqAfter; file drop list restored with device-only marks after hold; focus held"
        Record-Step 'pass2c-clipboard-files-restore' $p2cPass.Status $p2cPass.Reason
      }
    }
  }
  }

  # First-run setup: verify practice clipboard shortcut capture, selection, release on next step,
  # completion (Skip -> Continue -> Open settings), AI sign-in expiry toast + click, and dictation notice click.
  if (-not (Test-PassEnabled 'setup')) {
    foreach ($s in @(
      'practice-clipboard-captured', 'practice-clipboard-select', 'practice-clipboard-released',
      'setup-finished', 'signin-notice-shown', 'signin-notice-click', 'dictation-notice-click'
    )) {
      Record-Step $s 'NOT RUN' 'left out on purpose'
    }
  } else {
    Close-TrackedNotepad

    function Find-StellaClipboardWindow([int]$TargetPid) {
      $wins = @([WinProofNative]::VisibleWindowsForPid([uint32]$TargetPid))
      foreach ($w in $wins) {
        if ([WinProofNative]::GetTitle($w) -ceq 'stella clipboard') {
          return $w
        }
      }
      return [IntPtr]::Zero
    }

    function Test-WindowContainsText([System.Windows.Automation.AutomationElement]$Root, [string]$Needle) {
      if ($null -eq $Root) { return $false }
      try {
        $all = $Root.FindAll(
          [System.Windows.Automation.TreeScope]::Descendants,
          [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($el in $all) {
          try {
            $n = [string]$el.Current.Name
            if (-not [string]::IsNullOrEmpty($n) -and $n.Contains($Needle)) { return $true }
            $vp = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
              $v = [string]$vp.Current.Value
              if (-not [string]::IsNullOrEmpty($v) -and $v.Contains($Needle)) { return $true }
            }
          } catch {}
        }
      } catch {}
      return $false
    }

    function Get-ShellExperienceHostPids {
      $ids = [System.Collections.Generic.List[int]]::new()
      try {
        foreach ($procName in @('ShellExperienceHost', 'ShellHost')) {
          $procs = @(Get-Process -Name $procName -ErrorAction SilentlyContinue)
          foreach ($p in $procs) {
            if ($null -ne $p) {
              $ids.Add([int]$p.Id)
            }
          }
        }
      } catch {}
      return $ids.ToArray()
    }

    function Resolve-TopLevelAutomationWindow([System.Windows.Automation.AutomationElement]$StartEl) {
      if ($null -eq $StartEl) { return $null }
      try {
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
        $cur = $StartEl
        for ($hop = 0; $hop -lt 64; $hop++) {
          $parent = $walker.GetParent($cur)
          if ($null -eq $parent) { return $cur }
          if ([System.Windows.Automation.Automation]::Compare($parent, $root)) {
            return $cur
          }
          $cur = $parent
        }
        return $cur
      } catch {
        return $null
      }
    }

    function Find-OpenNotificationCenter {
      $shellPids = @(Get-ShellExperienceHostPids)
      if ($shellPids.Count -eq 0) { return $null }
      $candidates = [System.Collections.Generic.List[object]]::new()
      try {
        $fg = [WinProofNative]::GetForegroundWindow()
        if ($fg -ne [IntPtr]::Zero) {
          $fgEl = [System.Windows.Automation.AutomationElement]::FromHandle($fg)
          if ($null -ne $fgEl) { $candidates.Add($fgEl) }
        }
      } catch {}
      try {
        $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
        $px = [double]($wa.Right - 180)
        $py = [double]($wa.Bottom - 300)
        $ptEl = [System.Windows.Automation.AutomationElement]::FromPoint([System.Windows.Point]::new($px, $py))
        if ($null -ne $ptEl) { $candidates.Add($ptEl) }
      } catch {}
      foreach ($cand in $candidates) {
        $top = Resolve-TopLevelAutomationWindow $cand
        if ($null -eq $top) { continue }
        try {
          $topPid = [int]$top.Current.ProcessId
          if (-not ($shellPids -contains $topPid)) { continue }
          if (Test-WindowContainsText $top 'Notifications') {
            return $top
          }
        } catch {}
      }
      return $null
    }

    function Get-NotificationHostWindows([bool]$IncludeShellCenter) {
      $shellPids = @(Get-ShellExperienceHostPids)
      $list = [System.Collections.Generic.List[object]]::new()
      if ($IncludeShellCenter) {
        $panel = Find-OpenNotificationCenter
        if ($null -ne $panel) {
          try {
            $list.Add([PSCustomObject]@{
              Element = $panel
              Name = [string]$panel.Current.Name
              ClassName = [string]$panel.Current.ClassName
              ProcessId = [int]$panel.Current.ProcessId
              IsShell = $true
              IsCenter = $true
            })
          } catch {}
        }
      }
      try {
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        $children = $root.FindAll(
          [System.Windows.Automation.TreeScope]::Children,
          [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($win in $children) {
          try {
            $dup = $false
            foreach ($existing in $list) {
              if ([System.Windows.Automation.Automation]::Compare($existing.Element, $win)) {
                $dup = $true
                break
              }
            }
            if ($dup) { continue }
            $cls = [string]$win.Current.ClassName
            $wname = [string]$win.Current.Name
            $wpid = [int]$win.Current.ProcessId
            $isShell = ($shellPids -contains $wpid)
            $isCore = ($cls -eq 'Windows.UI.Core.CoreWindow')
            $isNotifName = ($wname -like '*notification*') -or ($wname -like '*Toast*')
            if (-not ($isShell -or $isCore -or $isNotifName)) { continue }
            $isCenter = $isShell -and (($wname -like '*Notification Center*') -or ($wname -like '*Action Center*') -or ($wname -like '*Notification*'))
            if (-not $IncludeShellCenter -and $isCenter) { continue }
            $list.Add([PSCustomObject]@{
              Element = $win
              Name = $wname
              ClassName = $cls
              ProcessId = $wpid
              IsShell = $isShell
              IsCenter = $isCenter
            })
          } catch {}
        }
      } catch {}
      return $list.ToArray()
    }

    function Find-NotificationEntryByText([string]$TitleNeedle, [string]$BodyNeedle, [bool]$IncludeShellCenter) {
      $hosts = @(Get-NotificationHostWindows $IncludeShellCenter)
      $listItemId = [System.Windows.Automation.ControlType]::ListItem.Id
      $buttonId = [System.Windows.Automation.ControlType]::Button.Id
      $groupId = [System.Windows.Automation.ControlType]::Group.Id
      $customId = [System.Windows.Automation.ControlType]::Custom.Id
      foreach ($h in $hosts) {
        if ($null -eq $h -or $null -eq $h.Element) { continue }
        $win = $h.Element
        try {
          if (-not (Test-WindowContainsText $win $TitleNeedle)) { continue }
          if (-not (Test-WindowContainsText $win $BodyNeedle)) { continue }
          # Find the smallest clickable descendant containing both title and body (e.g. the individual toast card in Notification Center).
          $bestEl = $win
          $bestArea = [double]::PositiveInfinity
          try {
            $wRect = $win.Current.BoundingRectangle
            if (-not $wRect.IsEmpty -and $wRect.Width -gt 4 -and $wRect.Height -gt 4) {
              $bestArea = [double]($wRect.Width * $wRect.Height)
            }
          } catch {}
          $desc = $win.FindAll(
            [System.Windows.Automation.TreeScope]::Descendants,
            [System.Windows.Automation.Condition]::TrueCondition)
          $titleEl = $null
          foreach ($el in $desc) {
            try {
              $n = [string]$el.Current.Name
              if ($null -eq $titleEl -and (-not [string]::IsNullOrEmpty($n)) -and $n.Contains($TitleNeedle)) {
                $titleEl = $el
              }
              $ctId = $el.Current.ControlType.Id
              $isContainer = (
                $ctId -eq $listItemId -or
                $ctId -eq $buttonId -or
                $ctId -eq $groupId -or
                $ctId -eq $customId
              )
              if (-not $isContainer) { continue }
              $r = $el.Current.BoundingRectangle
              if ($r.IsEmpty -or $r.Width -le 4 -or $r.Height -le 4) { continue }
              $area = [double]($r.Width * $r.Height)
              if ($area -ge $bestArea) { continue }
              if ((Test-WindowContainsText $el $TitleNeedle) -and (Test-WindowContainsText $el $BodyNeedle)) {
                $bestEl = $el
                $bestArea = $area
              }
            } catch {}
          }
          if ([object]::ReferenceEquals($bestEl, $win) -and $null -ne $titleEl) {
            try {
              $tr = $titleEl.Current.BoundingRectangle
              if (-not $tr.IsEmpty -and $tr.Width -gt 4 -and $tr.Height -gt 4) {
                $bestEl = $titleEl
              }
            } catch {}
          }
          $src = if ($h.IsCenter -or ($IncludeShellCenter -and $h.IsShell)) { 'notification-center' } else { 'banner' }
          return [PSCustomObject]@{
            Element = $bestEl
            Source = $src
            WindowName = $h.Name
          }
        } catch {}
      }
      return $null
    }

    function Dump-PanelTree([System.Windows.Automation.AutomationElement]$PanelEl, [string]$OutPath) {
      $lines = [System.Collections.Generic.List[string]]::new()
      try {
        $lines.Add("=== Notification Panel Tree $(Get-Date -Format o) ===")
        if ($null -eq $PanelEl) {
          $lines.Add('(panel not found)')
        } else {
          $lines.Add("Root Name='$($PanelEl.Current.Name)' Class='$($PanelEl.Current.ClassName)' PID=$($PanelEl.Current.ProcessId)")
          $desc = $PanelEl.FindAll(
            [System.Windows.Automation.TreeScope]::Descendants,
            [System.Windows.Automation.Condition]::TrueCondition)
          $lines.Add("Descendants: $($desc.Count)")
          $limit = [Math]::Min($desc.Count, 400)
          for ($i = 0; $i -lt $limit; $i++) {
            $el = $desc[$i]
            try {
              $ct = $el.Current.ControlType.ProgrammaticName
              $aid = [string]$el.Current.AutomationId
              $cls = [string]$el.Current.ClassName
              $nm = [string]$el.Current.Name
              $rc = $el.Current.BoundingRectangle
              $rStr = if ($rc.IsEmpty) { 'empty' } else { "$([int]$rc.Left),$([int]$rc.Top),$([int]$rc.Width)x$([int]$rc.Height)" }
              $ts = ''
              $tp = $null
              if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {
                $ts = " Toggle=$($tp.Current.ToggleState)"
              }
              $lines.Add("[$i] $ct aid='$aid' cls='$cls' rect=$rStr$ts name='$nm'")
            } catch {}
          }
        }
      } catch {
        $lines.Add("Dump error: $($_.Exception.Message)")
      }
      try {
        Set-Content -Path $OutPath -Value ($lines.ToArray() -join "`r`n") -Encoding UTF8
      } catch {}
    }

    function Save-SignInPreStartInfo([string]$ExePath, [string]$OutPath) {
      $lines = [System.Collections.Generic.List[string]]::new()
      try {
        $nowUtc = [DateTime]::UtcNow
        $lines.Add("=== Sign-in Notice Pre-Start Info $($nowUtc.ToString('o')) ===")
        if ($null -ne $script:installCompletedUtc) {
          $sinceInstall = [Math]::Round(($nowUtc - $script:installCompletedUtc).TotalSeconds, 1)
          $lines.Add("Seconds since install: $sinceInstall")
        }
        if (Test-Path $ExePath) {
          $exeItem = Get-Item -Path $ExePath -ErrorAction SilentlyContinue
          if ($null -ne $exeItem) {
            $exeAge = [Math]::Round(($nowUtc - $exeItem.LastWriteTimeUtc).TotalSeconds, 1)
            $lines.Add("Exe LastWriteTimeUtc: $($exeItem.LastWriteTimeUtc.ToString('o')) (age=${exeAge}s)")
          }
        }
        $lines.Add('--- Get-StartApps matching stella ---')
        try {
          $apps = @(Get-StartApps | Where-Object { ($_.Name -like '*stella*') -or ($_.AppID -like '*stella*') })
          if ($apps.Count -eq 0) {
            $lines.Add('  (none)')
          } else {
            foreach ($a in $apps) {
              $lines.Add("  Name='$($a.Name)' AppID='$($a.AppID)'")
            }
          }
        } catch {
          $lines.Add("  Get-StartApps error: $($_.Exception.Message)")
        }
        $lines.Add('--- Start Menu shortcuts matching *stella*.lnk ---')
        $foundLinks = 0
        foreach ($smRoot in @(
          (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
          (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs')
        )) {
          if (-not (Test-Path $smRoot)) { continue }
          foreach ($lnk in @(Get-ChildItem -Path $smRoot -Filter '*stella*.lnk' -Recurse -ErrorAction SilentlyContinue)) {
            $foundLinks++
            $ageSec = [Math]::Round(($nowUtc - $lnk.LastWriteTimeUtc).TotalSeconds, 1)
            $lines.Add("  Path='$($lnk.FullName)' CreatedUtc=$($lnk.CreationTimeUtc.ToString('o')) ModifiedUtc=$($lnk.LastWriteTimeUtc.ToString('o')) AgeSec=$ageSec")
          }
        }
        if ($foundLinks -eq 0) {
          $lines.Add('  (none found)')
        }
      } catch {
        $lines.Add("Pre-start info error: $($_.Exception.Message)")
      }
      try {
        Set-Content -Path $OutPath -Value ($lines.ToArray() -join "`r`n") -Encoding UTF8
      } catch {}
    }

    function Open-NotificationCenter {
      $existing = Find-OpenNotificationCenter
      if ($null -ne $existing) {
        return $existing
      }
      [WinProofNative]::PressWinN()
      $script:notifCenterEl = $null
      Wait-Until 2500 'setup-open-notif-center' {
        $open = Find-OpenNotificationCenter
        if ($null -ne $open) {
          $script:notifCenterEl = $open
          return $true
        }
        return $false
      } | Out-Null
      return $script:notifCenterEl
    }

    function Close-NotificationCenter {
      try {
        if ($null -eq (Find-OpenNotificationCenter)) {
          return
        }
        [WinProofNative]::PressEscape()
        Wait-Until 1500 'setup-close-notif-center' {
          $null -eq (Find-OpenNotificationCenter)
        } | Out-Null
      } catch {}
    }

    function Disable-DoNotDisturbIfPossible {
      try {
        $panel = Open-NotificationCenter
        if ($null -eq $panel) { return 'panel-not-opened' }
        $result = 'button-not-found'
        $buttonId = [System.Windows.Automation.ControlType]::Button.Id
        $checkBoxId = [System.Windows.Automation.ControlType]::CheckBox.Id
        try {
          $desc = $panel.FindAll(
            [System.Windows.Automation.TreeScope]::Descendants,
            [System.Windows.Automation.Condition]::TrueCondition)
          foreach ($el in $desc) {
            try {
              $n = [string]$el.Current.Name
              $aid = [string]$el.Current.AutomationId
              $ctId = $el.Current.ControlType.Id
              if ($ctId -ne $buttonId -and $ctId -ne $checkBoxId) { continue }
              $isDnd = ($n -match '(?i)do not disturb') -or ($aid -match '(?i)DoNotDisturb|QuietHours')
              if (-not $isDnd) { continue }
              $tp = $null
              if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {
                if ($tp.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) {
                  $tp.Toggle()
                  Start-Sleep -Milliseconds 400
                  $result = 'turned-off'
                } else {
                  $result = 'already-off'
                }
              } elseif ($n -match '(?i)\bon\b|turn off') {
                Click-WindowsToast $el 'setup-dnd-off' | Out-Null
                Start-Sleep -Milliseconds 400
                $result = 'clicked-off'
              } else {
                $result = "seen-unchecked($n)"
              }
              break
            } catch {}
          }
        } catch {}
        Close-NotificationCenter
        return $result
      } catch {
        Close-NotificationCenter
        return "error($($_.Exception.Message)@L$($_.InvocationInfo.ScriptLineNumber))"
      }
    }

    function Clear-NotificationCenterEntries {
      try {
        $panel = Open-NotificationCenter
        if ($null -eq $panel) { return }
        $buttonId = [System.Windows.Automation.ControlType]::Button.Id
        try {
          $desc = $panel.FindAll(
            [System.Windows.Automation.TreeScope]::Descendants,
            [System.Windows.Automation.Condition]::TrueCondition)
          foreach ($el in $desc) {
            try {
              if ($el.Current.ControlType.Id -ne $buttonId) { continue }
              $n = [string]$el.Current.Name
              $aid = [string]$el.Current.AutomationId
              if (($n -match '(?i)^clear all') -or ($aid -match '(?i)ClearAll')) {
                $ip = $null
                if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) {
                  $ip.Invoke()
                } else {
                  Click-WindowsToast $el 'setup-clear-notifs' | Out-Null
                }
                Start-Sleep -Milliseconds 500
                break
              }
            } catch {}
          }
        } catch {}
        Close-NotificationCenter
      } catch {
        Close-NotificationCenter
      }
    }

    function Dump-NotificationDiagnostics([string]$Tag) {
      $diagPath = Join-Path $OutDir "notification-diag-$Tag.txt"
      $lines = [System.Collections.Generic.List[string]]::new()
      try {
        $lines.Add("=== Notification Diagnostics ($Tag) $(Get-Date -Format o) ===")
        $shellPids = @(Get-ShellExperienceHostPids)
        $lines.Add("ShellExperienceHost PIDs: $($shellPids -join ', ')")
        $hosts = @(Get-NotificationHostWindows $true)
        $lines.Add("Matching notification host windows: $($hosts.Count)")
        foreach ($h in $hosts) {
          if ($null -eq $h) { continue }
          $lines.Add("--- Window Name='$($h.Name)' Class='$($h.ClassName)' PID=$($h.ProcessId) IsShell=$($h.IsShell) IsCenter=$($h.IsCenter) ---")
          try {
            $desc = $h.Element.FindAll(
              [System.Windows.Automation.TreeScope]::Descendants,
              [System.Windows.Automation.Condition]::TrueCondition)
            $lines.Add("  Descendants: $($desc.Count)")
            $limit = [Math]::Min($desc.Count, 400)
            for ($i = 0; $i -lt $limit; $i++) {
              $el = $desc[$i]
              try {
                $ct = $el.Current.ControlType.ProgrammaticName
                $aid = [string]$el.Current.AutomationId
                $cls = [string]$el.Current.ClassName
                $nm = [string]$el.Current.Name
                $rc = $el.Current.BoundingRectangle
                $rStr = if ($rc.IsEmpty) { 'empty' } else { "$([int]$rc.Left),$([int]$rc.Top),$([int]$rc.Width)x$([int]$rc.Height)" }
                $ts = ''
                $tp = $null
                if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {
                  $ts = " Toggle=$($tp.Current.ToggleState)"
                }
                $lines.Add("  [$i] $ct aid='$aid' cls='$cls' rect=$rStr$ts name='$nm'")
              } catch {}
            }
          } catch {
            $lines.Add("  Error reading descendants: $_")
          }
        }
        $lines.Add("=== Registry: PushNotifications ===")
        foreach ($regPath in @(
          'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications',
          'HKLM:\Software\Policies\Microsoft\Windows\CurrentVersion\PushNotifications',
          'HKCU:\Software\Policies\Microsoft\Windows\CurrentVersion\PushNotifications'
        )) {
          if (Test-Path $regPath) {
            $props = Get-ItemProperty -Path $regPath -ErrorAction SilentlyContinue
            $lines.Add("  ${regPath}: $($props | Out-String)")
          } else {
            $lines.Add("  ${regPath}: (absent)")
          }
        }
        $lines.Add("=== Registry: Notifications\Settings app IDs ===")
        $settingsKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings'
        if (Test-Path $settingsKey) {
          foreach ($sub in @(Get-ChildItem -Path $settingsKey -ErrorAction SilentlyContinue)) {
            if ($null -eq $sub) { continue }
            $p = Get-ItemProperty -Path $sub.PSPath -ErrorAction SilentlyContinue
            $lines.Add("  $($sub.PSChildName): Enabled=$($p.Enabled) ShowInActionCenter=$($p.ShowInActionCenter)")
          }
        } else {
          $lines.Add("  (absent)")
        }
        $lines.Add("=== Registry: AppUserModelId (*stella*) ===")
        $aumidKey = 'HKCU:\Software\Classes\AppUserModelId'
        if (Test-Path $aumidKey) {
          foreach ($sub in @(Get-ChildItem -Path $aumidKey -ErrorAction SilentlyContinue)) {
            if ($null -ne $sub -and $sub.PSChildName -like '*stella*') {
              $p = Get-ItemProperty -Path $sub.PSPath -ErrorAction SilentlyContinue
              $lines.Add("  $($sub.PSChildName): DisplayName=$($p.DisplayName)")
            }
          }
        }
      } catch {
        $lines.Add("Diagnostics error at line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)")
      }
      try {
        Set-Content -Path $diagPath -Value ($lines.ToArray() -join "`r`n") -Encoding UTF8
      } catch {}
      return $diagPath
    }

    function Find-ToastTextElement([System.Windows.Automation.AutomationElement]$TopWin, [string]$TitleNeedle, [string]$BodyNeedle) {
      if ($null -eq $TopWin) { return $null }
      $textId = [System.Windows.Automation.ControlType]::Text.Id
      $buttonId = [System.Windows.Automation.ControlType]::Button.Id
      $bodyFallback = $null
      try {
        $desc = $TopWin.FindAll(
          [System.Windows.Automation.TreeScope]::Descendants,
          [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($el in $desc) {
          try {
            $ctId = $el.Current.ControlType.Id
            $nm = [string]$el.Current.Name
            if ([string]::IsNullOrEmpty($nm)) { continue }
            if ($ctId -eq $buttonId -and ($nm -match '(?i)close|dismiss|settings|more')) { continue }
            $rc = $el.Current.BoundingRectangle
            if ($rc.IsEmpty -or $rc.Width -le 4 -or $rc.Height -le 4) { continue }
            if ($ctId -eq $textId -and $nm.Contains($TitleNeedle)) {
              return $el
            }
            if ($null -eq $bodyFallback -and $ctId -eq $textId -and $nm.Contains($BodyNeedle)) {
              $bodyFallback = $el
            }
          } catch {}
        }
      } catch {}
      if ($null -ne $bodyFallback) { return $bodyFallback }
      return $TopWin
    }

    function Find-ToastBannerByPoint([string]$TitleNeedle, [string]$BodyNeedle) {
      $shellPids = @(Get-ShellExperienceHostPids)
      if ($shellPids.Count -eq 0) { return $null }
      try {
        $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
        $px = [double]($wa.Right - 180)
        $seen = [System.Collections.Generic.List[object]]::new()
        foreach ($offset in @(60, 100, 140)) {
          $py = [double]($wa.Bottom - $offset)
          try {
            $ptEl = [System.Windows.Automation.AutomationElement]::FromPoint([System.Windows.Point]::new($px, $py))
            if ($null -eq $ptEl) { continue }
            $top = Resolve-TopLevelAutomationWindow $ptEl
            if ($null -eq $top) { continue }
            $dup = $false
            foreach ($s in $seen) {
              if ([System.Windows.Automation.Automation]::Compare($s, $top)) { $dup = $true; break }
            }
            if ($dup) { continue }
            $seen.Add($top)
            $topPid = [int]$top.Current.ProcessId
            if (-not ($shellPids -contains $topPid)) { continue }
            if ((Test-WindowContainsText $top $TitleNeedle) -and (Test-WindowContainsText $top $BodyNeedle)) {
              $clickTarget = Find-ToastTextElement $top $TitleNeedle $BodyNeedle
              return [PSCustomObject]@{
                Element = $clickTarget
                TopWindow = $top
                Source = 'banner'
                WindowName = [string]$top.Current.Name
              }
            }
          } catch {}
        }
      } catch {}
      return $null
    }

    function Wait-ForToastBanner([string]$TitleNeedle, [string]$BodyNeedle, [int]$TimeoutMs) {
      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        $hit = Find-ToastBannerByPoint $TitleNeedle $BodyNeedle
        if ($null -ne $hit) {
          return $hit
        }
        Start-Sleep -Milliseconds 100
      }
      return $null
    }

    function Wait-NotificationBannerOrCenter([string]$TitleNeedle, [string]$BodyNeedle, [int]$BannerTimeoutMs, [int]$CenterTimeoutMs) {
      $bannerHit = Wait-ForToastBanner $TitleNeedle $BodyNeedle $BannerTimeoutMs
      if ($null -ne $bannerHit) {
        return $bannerHit
      }
      $script:foundNotif = $null
      Open-NotificationCenter | Out-Null
      Wait-Until $CenterTimeoutMs 'setup-wait-center' {
        try {
          $hit = Find-NotificationEntryByText $TitleNeedle $BodyNeedle $true
          if ($null -ne $hit) {
            $script:foundNotif = $hit
            return $true
          }
        } catch {}
        return $false
      } | Out-Null
      return $script:foundNotif
    }

    function Click-WindowsToast([System.Windows.Automation.AutomationElement]$ToastEl, [string]$StepLabel) {
      if ($null -eq $ToastEl) { return $false }
      try {
        $rect = $ToastEl.Current.BoundingRectangle
        if (-not $rect.IsEmpty -and $rect.Width -gt 4 -and $rect.Height -gt 4) {
          $cx = [int][Math]::Round($rect.Left + ($rect.Width / 2.0))
          $cy = [int][Math]::Round($rect.Top + ($rect.Height / 2.0))
          Click-ScreenPoint $cx $cy $StepLabel
          return $true
        }
      } catch {}
      try {
        $ip = $null
        if ($ToastEl.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) {
          $ip.Invoke()
          return $true
        }
      } catch {}
      return $false
    }

    function Get-BrowserOrLoginProcessIds {
      $names = @('msedge', 'chrome', 'firefox', 'brave', 'iexplore', 'claude', 'codex')
      $ids = [System.Collections.Generic.List[int]]::new()
      try {
        foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
          if ($null -ne $p -and ($names -contains $p.ProcessName.ToLowerInvariant())) {
            $ids.Add([int]$p.Id)
          }
        }
      } catch {}
      $sorted = @($ids.ToArray() | Sort-Object -Unique)
      return $sorted
    }

    $onbHwnd = Find-LargeStellaDesktopWindow $script:appProc.Id 8000 $true
    if ($onbHwnd -eq [IntPtr]::Zero) {
      Save-Screenshot 'setup-finished-no-window'
      foreach ($s in @('practice-clipboard-captured', 'practice-clipboard-select', 'practice-clipboard-released', 'setup-finished')) {
        Record-Step $s 'FAIL' 'Onboarding window did not open or restore from minimized state'
      }
    } elseif (-not (Ensure-ForegroundWindow $onbHwnd 'setup-bring-front')) {
      Save-Screenshot 'setup-finished-not-in-front'
      Log-CandidateWindows $script:appProc.Id 'setup-finished-not-in-front'
      $frontTitle = Get-WindowDescription ([WinProofNative]::GetForegroundWindow())
      foreach ($s in @('practice-clipboard-captured', 'practice-clipboard-select', 'practice-clipboard-released', 'setup-finished')) {
        Record-Step $s 'FAIL' "window not in front: $frontTitle"
      }
    } else {
      $onbWin = [System.Windows.Automation.AutomationElement]::FromHandle($onbHwnd)
      $setupClickErr = ''
      # BrandOpening on Welcome auto-advances to Connect; wait for Skip (ConnectStep.tsx:148, en.json:1549).
      $skipBtn = Wait-SettingsControlByKind $onbWin 'button' 'Skip' 12000 'setup-wait-skip'
      $clickedSkip = $false
      if ($null -ne $skipBtn) {
        if (Click-AutomationControl $skipBtn 'setup-click-skip' $onbHwnd) {
          $clickedSkip = $true
        } else {
          $setupClickErr = $script:lastClickError
        }
      }
      # TryIt step: wait for Continue (TryItStep.tsx, en.json).
      $contBtn = if ($clickedSkip) { Wait-SettingsControlByKind $onbWin 'button' 'Continue' 8000 'setup-wait-continue' } else { $null }

      # Case 1: practice-clipboard-captured
      # Press real Ctrl+Shift+V on Try it; practice clips must open in setup AND real clipboard window must stay closed for 2 s.
      $practiceOpened = $false
      $realClipOpenedDuringPractice = $false
      if ($null -ne $contBtn -and (Ensure-ForegroundWindow $onbHwnd 'setup-try-focus')) {
        Start-Sleep -Milliseconds 300
        [WinProofNative]::PressCtrlShiftV()
        $practiceOpened = Wait-Until 4000 'setup-practice-open' {
          (Test-WindowContainsText $onbWin 'Choose with') -or (Test-WindowContainsText $onbWin 'Sample clipboard')
        }
        $checkEnd = [DateTime]::UtcNow.AddMilliseconds(2000)
        while ([DateTime]::UtcNow -lt $checkEnd) {
          if ((Find-StellaClipboardWindow $script:appProc.Id) -ne [IntPtr]::Zero) {
            $realClipOpenedDuringPractice = $true
            break
          }
          Start-Sleep -Milliseconds 150
        }
        Save-Screenshot 'setup-practice-clipboard-captured'
        if ($practiceOpened -and (-not $realClipOpenedDuringPractice)) {
          Record-Step 'practice-clipboard-captured' 'PASS' 'Ctrl+Shift+V on Try it opened practice clips inside setup and kept real clipboard window closed for 2 s'
        } else {
          Dump-WindowControls $onbWin 'practice-clipboard-captured-fail'
          Log-CandidateWindows $script:appProc.Id 'practice-clipboard-captured-fail'
          Record-Step 'practice-clipboard-captured' 'FAIL' "practice_opened=$practiceOpened real_clipboard_opened=$realClipOpenedDuringPractice"
        }
      } else {
        Save-Screenshot 'practice-clipboard-captured-no-tryit'
        Record-Step 'practice-clipboard-captured' 'FAIL' "Try it step not ready (clicked_skip=$clickedSkip continue_found=$($null -ne $contBtn))"
      }

      # Case 2: practice-clipboard-select
      # Press Right, Right, Left, Enter so the chosen clip is NOT the first one (index 1: "The landlord shall return the deposit within 30 days.").
      # Check the sr-only live region (TryItStep.tsx) after each arrow key, then "Pasted into the document.", and screenshot the document.
      if ($practiceOpened -and (-not $realClipOpenedDuringPractice)) {
        Ensure-ForegroundWindow $onbHwnd 'setup-try-select-focus' | Out-Null
        $clip2Status = 'Clip 2 of 3 selected: The landlord shall return the deposit within 30 days.'
        $clip3Status = 'Clip 3 of 3 selected: eur-lex.europa.eu'
        [WinProofNative]::PressVirtualKey(0x27) # VK_RIGHT -> clip 2
        $afterRight1 = Wait-Until 3000 'setup-practice-right1' {
          Test-WindowContainsText $onbWin $clip2Status
        }
        [WinProofNative]::PressVirtualKey(0x27) # VK_RIGHT -> clip 3
        $afterRight2 = Wait-Until 3000 'setup-practice-right2' {
          Test-WindowContainsText $onbWin $clip3Status
        }
        [WinProofNative]::PressVirtualKey(0x25) # VK_LEFT -> clip 2
        $afterLeft = Wait-Until 3000 'setup-practice-left' {
          Test-WindowContainsText $onbWin $clip2Status
        }
        [WinProofNative]::PressVirtualKey(0x0D) # VK_RETURN -> paste clip 2
        $pastedMsg = Wait-Until 4000 'setup-practice-pasted' {
          Test-WindowContainsText $onbWin 'Pasted into the document.'
        }
        Save-Screenshot 'setup-practice-clipboard-select'
        if ($afterRight1 -and $afterRight2 -and $afterLeft -and $pastedMsg) {
          Record-Step 'practice-clipboard-select' 'PASS' 'Right (clip 2), Right (clip 3), Left (clip 2), Enter pasted clip 2 into the practice document (sr-only status verified at each key; screenshot saved)'
        } else {
          Dump-WindowControls $onbWin 'practice-clipboard-select-fail'
          Record-Step 'practice-clipboard-select' 'FAIL' "after_right1=$afterRight1 after_right2=$afterRight2 after_left=$afterLeft pasted_msg=$pastedMsg"
        }
      } else {
        Record-Step 'practice-clipboard-select' 'FAIL' 'practice clips were not open after Ctrl+Shift+V'
      }

      # Move to next step (Done) and verify real clipboard window opens on same shortcut (Cases 3 & 4)
      $clickedCont = $false
      if ($null -ne $contBtn) {
        if (Click-AutomationControl $contBtn 'setup-click-continue' $onbHwnd) {
          $clickedCont = $true
        } else {
          $setupClickErr = $script:lastClickError
        }
      }
      # Done step: wait for Open settings (DoneStep.tsx, en.json).
      $openSetBtn = if ($clickedCont) { Wait-SettingsControlByKind $onbWin 'button' 'Open settings' 8000 'setup-wait-open-settings' } else { $null }

      # Case 3 & counter-check for 1: practice-clipboard-released
      if ($null -ne $openSetBtn) {
        Ensure-ForegroundWindow $onbHwnd 'setup-released-focus' | Out-Null
        Start-Sleep -Milliseconds 300
        [WinProofNative]::PressCtrlShiftV()
        $script:releasedClipHwnd = [IntPtr]::Zero
        $realClipOpened = Wait-Until 5000 'setup-practice-released' {
          $h = Find-StellaClipboardWindow $script:appProc.Id
          if ($h -ne [IntPtr]::Zero) {
            $script:releasedClipHwnd = $h
            return $true
          }
          return $false
        }
        Save-Screenshot 'setup-practice-clipboard-released'
        if ($realClipOpened) {
          Record-Step 'practice-clipboard-released' 'PASS' "Same Ctrl+Shift+V after leaving Try it opened real clipboard window hwnd=$($script:releasedClipHwnd) (counter-check for case 1)"
          [WinProofNative]::PressEscape()
          Wait-Until 3000 'setup-close-released-clipboard' {
            (Find-StellaClipboardWindow $script:appProc.Id) -eq [IntPtr]::Zero
          } | Out-Null
        } else {
          Log-CandidateWindows $script:appProc.Id 'practice-clipboard-released-fail'
          Record-Step 'practice-clipboard-released' 'FAIL' 'Real clipboard window did not open on Ctrl+Shift+V after leaving Try it'
        }
      } else {
        Record-Step 'practice-clipboard-released' 'FAIL' "Did not reach next step after Try it (clicked_continue=$clickedCont)"
      }

      # Finish setup: click Open settings -> onboarding-v1.json saved + Settings window opens
      $clickedOpenSet = $false
      if ($null -ne $openSetBtn) {
        Ensure-ForegroundWindow $onbHwnd 'setup-open-settings-focus' | Out-Null
        if (Click-AutomationControl $openSetBtn 'setup-click-open-settings' $onbHwnd) {
          $clickedOpenSet = $true
        } else {
          $setupClickErr = $script:lastClickError
        }
      }
      $onbFile = Join-Path $appData 'onboarding-v1.json'
      $onbSaved = if ($clickedOpenSet) {
        Wait-Until 8000 'setup-onboarding-file' {
          (Test-Path $onbFile) -and ((Get-Content -Path $onbFile -Raw -ErrorAction SilentlyContinue) -match '"completed"')
        }
      } else { $false }
      $script:setupSettingsHwnd = [IntPtr]::Zero
      $settingsOpened = if ($clickedOpenSet) {
        Wait-Until 10000 'setup-settings-window' {
          $wins = @([WinProofNative]::VisibleWindowsForPid([uint32]$script:appProc.Id))
          foreach ($w in $wins) {
            if ([WinProofNative]::GetTitle($w) -ne 'stella desktop') { continue }
            $r = [WinProofNative+RECT]::new()
            if (-not [WinProofNative]::GetWindowRect($w, [ref]$r)) { continue }
            if ((($r.Right - $r.Left) -ge 500) -and (($r.Bottom - $r.Top) -ge 400)) {
              try {
                $el = [System.Windows.Automation.AutomationElement]::FromHandle($w)
                if ($null -ne (Find-SettingsControlByKind $el 'nav' 'Dictation')) {
                  $script:setupSettingsHwnd = $w
                  return $true
                }
              } catch {}
            }
          }
          return $false
        }
      } else { $false }
      if ($clickedSkip -and $clickedCont -and $clickedOpenSet -and $onbSaved -and $settingsOpened) {
        $script:setupFinishedOk = $true
        Record-Step 'setup-finished' 'PASS' "Completed first-run setup (Skip -> Continue -> Open settings); onboarding-v1.json completed; Settings window hwnd=$($script:setupSettingsHwnd) opened with Dictation page"
      } else {
        Save-Screenshot 'setup-finished-fail'
        Dump-WindowControls $onbWin 'setup-finished-fail'
        Log-CandidateWindows $script:appProc.Id 'setup-finished-fail'
        $errPrefix = if (-not [string]::IsNullOrEmpty($setupClickErr)) { "$setupClickErr; " } else { '' }
        Record-Step 'setup-finished' 'FAIL' "${errPrefix}skip=$clickedSkip continue=$clickedCont open_settings=$clickedOpenSet saved_completed=$onbSaved settings_opened=$settingsOpened"
      }
    }

    # Notices are left out: the runner shows no banner, and a click counts only on one.
    Record-Step 'dictation-notice-click' 'NOT RUN' 'runner shows no notification banner; hand check on a Windows PC'
  }

  # Batched settings proof (9 dictation settings + Activity browser question):
  # Counter-check Press twice locks first, then all UI changes -> ONE restart -> read all back -> observable effects -> restore defaults.
  if (-not (Test-PassEnabled 'settings')) {
    foreach ($s in @(
      'settings-keyboard-settings', 'settings-key-mode', 'settings-stop-phrases',
      'settings-citation-form', 'settings-cleanup-place', 'settings-cleanup-instructions',
      'settings-instruction-phrases', 'settings-cleanup-models', 'settings-cleanup-model',
      'settings-activity-browser-question'
    )) {
      Record-Step $s 'NOT RUN' 'left out on purpose'
    }
  } elseif (-not $script:setupFinishedOk) {
    foreach ($s in @(
      'settings-keyboard-settings', 'settings-key-mode', 'settings-stop-phrases',
      'settings-citation-form', 'settings-cleanup-place', 'settings-cleanup-instructions',
      'settings-instruction-phrases', 'settings-cleanup-models', 'settings-cleanup-model',
      'settings-activity-browser-question'
    )) {
      Record-Step $s 'NOT RUN' 'setup not finished'
    }
  } else {
  $proofTextFile = Join-Path $script:proofLogDir 'proof-override-text.txt'
  Remove-Item $proofTextFile -Force -ErrorAction SilentlyContinue
  $env:STELLA_DICTATION_PROOF_TEXT_FILE = $proofTextFile

  # Counter-check for settings-key-mode: prove double-press DOES lock (>= 1500ms) under default "Press twice".
  $keyModeCounterCheckLock = $null
  $keyModeCounterCheckOk = $false
  $hwndPreKm = Start-FreshNotepad
  if ($hwndPreKm -ne [IntPtr]::Zero -and (Ensure-ForegroundWindow $hwndPreKm 'settings-key-mode-countercheck-focus')) {
    $keyModeCounterCheckLock = Start-HandsFreeLocked 'settings-key-mode-countercheck'
    $keyModeCounterCheckOk = $keyModeCounterCheckLock.Locked
    if ($keyModeCounterCheckOk) {
      [WinProofNative]::PressCtrlAltSpace()
      Wait-Until 6000 'settings-key-mode-countercheck-close' { (Get-LatestOpenStreamCount) -eq 0 } | Out-Null
    }
  }

  $setWin = Open-StellaDictationSettings $script:appProc.Id
  if ($null -eq $setWin) {
    Dump-WindowControls $null 'settings-open-failed'
    $openErr = if (-not [string]::IsNullOrEmpty($script:lastSettingsOpenError)) { $script:lastSettingsOpenError } else { 'Settings window did not open or restore from minimized state' }
    foreach ($s in @('settings-key-mode', 'settings-stop-phrases', 'settings-citation-form', 'settings-instruction-phrases', 'settings-cleanup-instructions')) {
      Record-Step $s 'FAIL' $openErr
    }
  } else {
    $setHwnd = $script:foundSettingsHwnd
    # 1. Basics tab: check Open Keyboard settings is NOT shown, edit Finish by voice BEFORE setting Hands-free to Off
    $basicsTabOk = Select-SettingsTab $setWin 'Basics' $setHwnd 'settings-tab-basics'

    $kbLink = Find-SettingsControlByKind $setWin 'button-or-link' 'Open Keyboard settings'
    if ($null -eq $kbLink) {
      Record-Step 'settings-keyboard-settings' 'NOT RUN' 'not on Windows; confirmed Open Keyboard settings link is not shown'
    } else {
      Dump-WindowControls $setWin 'settings-keyboard-settings-unexpected'
      Record-Step 'settings-keyboard-settings' 'FAIL' 'macOS-only Open Keyboard settings link unexpectedly shown on Windows'
    }

    # Edit stop phrases while Hands-free is still "Press twice" (row hides when Hands-free is Off)
    $changedStopPhrase = if ($basicsTabOk) { Set-TextareaAndBlur $setWin 'Phrases that finish a dictation' 'stop proof' 'settings-stop-phrase-set' } else { $false }
    $stopSetErr = if (-not $changedStopPhrase) { $script:lastClickError } else { '' }
    $changedKeyMode = if ($basicsTabOk) { Select-SettingsOption $setWin 'Hands-free' 'Off' 'settings-key-mode-off' $true } else { $false }
    $keyModeSetErr = if (-not $changedKeyMode) { $script:lastClickError } else { '' }

    # 2. Transcription tab: dictation_set_citation_form
    $transTabOk = Select-SettingsTab $setWin 'Transcription' $setHwnd 'settings-tab-transcription'
    $citSetErr = if (-not $transTabOk) { $script:lastClickError } else { '' }
    $changedCitation = if ($transTabOk) { Set-SettingsSwitch $setWin 'Format legal citations' $false 'settings-citation-off' $true } else { $false }
    if ($transTabOk -and (-not $changedCitation)) {
      $citSetErr = $script:lastClickError
    }

    # 3. Clean up tab (two words in en.json): cleanup_place, cleanup_instructions, instruction_phrases
    $cleanTabOk = Select-SettingsTab $setWin 'Clean up' $setHwnd 'settings-tab-cleanup'

    # Your instructions is rendered only while Clean up with AI is ON (DictationSetting.tsx:1433-1455).
    $cleanupOnPre = if ($cleanTabOk) { Set-SettingsSwitch $setWin 'Clean up with AI' $true 'settings-cleanup-enable-for-instr' $false } else { $false }
    $cleanupOnPreErr = if (-not $cleanupOnPre) { $script:lastClickError } else { '' }

    $changedCleanupPlace = $false
    if ($cleanTabOk -and $null -ne (Find-SettingsControlByKind $setWin 'select' 'Runs on')) {
      $changedCleanupPlace = Select-SettingsOption $setWin 'Runs on' 'Cloud' 'settings-cleanup-place-cloud' $true
    }
    $changedCleanupInstr = if ($cleanTabOk -and $cleanupOnPre) { Set-TextareaAndBlur $setWin 'Your instructions' 'Use British spelling.' 'settings-cleanup-instr-set' } else { $false }
    $instrSetErr = if (-not $cleanupOnPre) { $cleanupOnPreErr } elseif (-not $changedCleanupInstr) { $script:lastClickError } else { '' }

    $instrVoiceOn = if ($cleanTabOk) { Set-SettingsSwitch $setWin 'Instruction by voice' $true 'settings-instr-voice-enable' $false } else { $false }
    $changedInstrPhrase = if ($cleanTabOk -and $instrVoiceOn) { Set-TextareaAndBlur $setWin 'Phrases that start an instruction' 'proof note' 'settings-instr-phrase-set' } else { $false }
    $instrPhraseSetErr = if (-not $changedInstrPhrase) { $script:lastClickError } else { '' }

    # ONE restart for all changed settings
    Start-Sleep -Milliseconds 500
    Stop-Process -Id $script:appProc.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
    $restartDesktopStart = @(Get-DesktopLogLines).Count
    $script:appProc = Start-Process -FilePath $exe -PassThru
    $rebootSettings = Wait-AppStartedAndMinimized $restartDesktopStart
    if (-not $rebootSettings.Ok) {
      foreach ($s in @('settings-key-mode', 'settings-stop-phrases', 'settings-citation-form', 'settings-instruction-phrases', 'settings-cleanup-instructions')) {
        Record-Step $s 'FAIL' "Restart failed: $($rebootSettings.Reason)"
      }
    } else {
      $setWin2 = Open-StellaDictationSettings $script:appProc.Id
      if ($null -eq $setWin2) {
        $openErr2 = if (-not [string]::IsNullOrEmpty($script:lastSettingsOpenError)) { $script:lastSettingsOpenError } else { 'Settings window did not open after restart' }
        foreach ($s in @('settings-key-mode', 'settings-stop-phrases', 'settings-citation-form', 'settings-cleanup-instructions', 'settings-instruction-phrases')) {
          Record-Step $s 'FAIL' $openErr2
        }
        Record-Step 'settings-cleanup-place' 'NOT RUN' 'Runs on check skipped: settings window did not open after restart'
        Record-Step 'settings-cleanup-models' 'NOT RUN' 'Needs sign-in and network to fetch organization cleanup models'
        Record-Step 'settings-cleanup-model' 'NOT RUN' 'Needs sign-in and network for cleanup model list'
      } else {
      $setHwnd2 = $script:foundSettingsHwnd

      # Read back Basics tab -> Hands-free = Off
      Select-SettingsTab $setWin2 'Basics' $setHwnd2 'settings-tab-basics-readback' | Out-Null
      $keyModeText = Get-SelectTriggerText $setWin2 'Hands-free'
      $persistedOff = $changedKeyMode -and ($keyModeText -ceq 'Off')

      # Effect check for key-mode = Off: same double-press must NOT leave a stream open 1500ms later
      $keyModeEffectOk = $false
      if ($persistedOff) {
        $hwndKm = Start-FreshNotepad
        if ($hwndKm -ne [IntPtr]::Zero -and (Ensure-ForegroundWindow $hwndKm 'settings-key-mode-off-focus')) {
          [WinProofNative]::PressCtrlAltSpace()
          Start-Sleep -Milliseconds 120
          [WinProofNative]::PressCtrlAltSpace()
          Start-Sleep -Milliseconds 1500
          $keyModeEffectOk = ((Get-LatestOpenStreamCount) -eq 0)
        }
      }
      # Restore Hands-free = Press twice for subsequent tests
      $setWin2 = Open-StellaDictationSettings $script:appProc.Id
      $setHwnd2 = $script:foundSettingsHwnd
      $restoredKeyMode = $false
      if ($null -ne $setWin2) {
        Select-SettingsTab $setWin2 'Basics' $setHwnd2 'settings-tab-basics-restore' | Out-Null
        $restoredKeyMode = Select-SettingsOption $setWin2 'Hands-free' 'Press twice' 'settings-key-mode-restore-lock' $false
      }
      if ($persistedOff -and $keyModeCounterCheckOk -and $keyModeEffectOk -and $restoredKeyMode) {
        $kmPass = Resolve-PassStatus $keyModeCounterCheckLock 'Counter-check locked (>=1.5s) with Press twice; Off saved across restart; double-press did not lock (1.5s); restored Press twice'
        Record-Step 'settings-key-mode' $kmPass.Status $kmPass.Reason
      } else {
        Dump-WindowControls $setWin2 'settings-key-mode-fail'
        $kmErrPrefix = if (-not [string]::IsNullOrEmpty($keyModeSetErr)) { "$keyModeSetErr; " } else { '' }
        $kmLockPrefix = if ($null -ne $keyModeCounterCheckLock -and -not $keyModeCounterCheckLock.Locked) { "$($keyModeCounterCheckLock.FailReason); " } else { '' }
        Record-Step 'settings-key-mode' 'FAIL' "${kmErrPrefix}${kmLockPrefix}countercheck_locked=$keyModeCounterCheckOk changed=$changedKeyMode readback='$keyModeText' persisted_off=$persistedOff effect_no_lock=$keyModeEffectOk restored=$restoredKeyMode"
      }

      # Read back stop phrases (now visible again under Press twice) + effect
      $stopVal = if ($null -ne $setWin2) { Get-TextareaValue $setWin2 'Phrases that finish a dictation' } else { '' }
      $persistedStop = $changedStopPhrase -and ($stopVal.Trim() -ceq 'stop proof')
      $stopEffectOk = $false
      $stopGot = ''
      $stopLock = $null
      if ($persistedStop) {
        Set-Content -Path $proofTextFile -Value 'hello world stop proof' -NoNewline -Encoding UTF8
        $hwndStop = Start-FreshNotepad
        if ($hwndStop -ne [IntPtr]::Zero -and (Ensure-ForegroundWindow $hwndStop 'settings-stop-focus')) {
          # Check hands-free lock at 700 ms (before stop phrase self-ends); do NOT press Ctrl+Alt+Space to finish.
          $stopLock = Start-HandsFreeLocked 'settings-stop-rec' -OpenTimeoutMs 4000 -PostLockWaitMs 0
          if ($stopLock.Locked) {
            $stopRead = Wait-ForExpectedText { Read-NotepadText $hwndStop } 'hello world' 10000 'settings-stop-text'
            $stopGot = $stopRead.Text.Trim()
            $endedBySelf = Wait-Until 2000 'settings-stop-self-end' { (Get-LatestOpenStreamCount) -eq 0 }
            $stopEffectOk = $endedBySelf -and $stopRead.Matched
            if (-not $endedBySelf) {
              # Leave no recording behind for the later steps.
              [WinProofNative]::PressCtrlAltSpace()
            }
          }
        }
        Remove-Item $proofTextFile -Force -ErrorAction SilentlyContinue
      }
      # Restore default stop phrases (empty = built-in)
      $setWin2 = Open-StellaDictationSettings $script:appProc.Id
      $setHwnd2 = $script:foundSettingsHwnd
      if ($null -ne $setWin2) {
        Select-SettingsTab $setWin2 'Basics' $setHwnd2 'settings-tab-basics-stop-restore' | Out-Null
        if ($persistedStop) {
          Set-TextareaAndBlur $setWin2 'Phrases that finish a dictation' '' 'settings-stop-phrase-restore' | Out-Null
        }
      }
      if ($persistedStop -and $stopEffectOk) {
        $stopPass = Resolve-PassStatus $stopLock "Custom stop phrase saved across restart; dictation ended by itself and typed '$stopGot' without phrase; restored default"
        Record-Step 'settings-stop-phrases' $stopPass.Status $stopPass.Reason
      } else {
        Dump-WindowControls $setWin2 'settings-stop-phrases-fail'
        $stopErrPrefix = if (-not [string]::IsNullOrEmpty($stopSetErr)) { "$stopSetErr; " } else { '' }
        $stopLockPrefix = if ($null -ne $stopLock -and -not $stopLock.Locked) { "$($stopLock.FailReason); " } else { '' }
        Record-Step 'settings-stop-phrases' 'FAIL' "${stopErrPrefix}${stopLockPrefix}changed=$changedStopPhrase persisted=$persistedStop readback='$stopVal' effect=$stopEffectOk got='$stopGot'"
      }

      # Read back Transcription tab (citation form) + effect (compare OFF vs ON for "section two subsection one")
      if ($null -ne $setWin2) { Select-SettingsTab $setWin2 'Transcription' $setHwnd2 'settings-tab-trans-readback' | Out-Null }
      $citAfter = if ($null -ne $setWin2) { Wait-SettingsControlByKind $setWin2 'switch' 'Format legal citations' 6000 'settings-cit-readback' } else { $null }
      $citAfterState = Get-SwitchToggleState $citAfter
      $persistedCitOff = $changedCitation -and ($citAfterState -eq [System.Windows.Automation.ToggleState]::Off)
      $citOffText = ''
      $citOnText = ''
      $citEffectOk = $false
      $restoredCitOn = $false
      $citOffLock = $null
      $citOnLock = $null
      if ($persistedCitOff) {
        # stella writes the number after a no-break space.
        $citOnWant = "section$([char]0xA0)2(1)"
        Set-Content -Path $proofTextFile -Value 'section two subsection one' -NoNewline -Encoding UTF8
        $hwndCitOff = Start-FreshNotepad
        if ($hwndCitOff -ne [IntPtr]::Zero -and (Ensure-ForegroundWindow $hwndCitOff 'settings-cit-off-focus')) {
          $citOffLock = Start-HandsFreeLocked 'settings-cit-off-rec'
          if ($citOffLock.Locked) {
            [WinProofNative]::PressCtrlAltSpace()
            $citOffRead = Wait-ForExpectedText { Read-NotepadText $hwndCitOff } 'section two subsection one' 8000 'settings-cit-off-text'
            $citOffText = $citOffRead.Text.Trim()
          }
        }
        # Restore Format legal citations ON and dictate the same phrase
        $setWin2 = Open-StellaDictationSettings $script:appProc.Id
        $setHwnd2 = $script:foundSettingsHwnd
        if ($null -ne $setWin2) {
          Select-SettingsTab $setWin2 'Transcription' $setHwnd2 'settings-tab-trans-restore' | Out-Null
          $restoredCitOn = Set-SettingsSwitch $setWin2 'Format legal citations' $true 'settings-citation-restore' $true
        }
        if ($restoredCitOn) {
          $hwndCitOn = Start-FreshNotepad
          if ($hwndCitOn -ne [IntPtr]::Zero -and (Ensure-ForegroundWindow $hwndCitOn 'settings-cit-on-focus')) {
            $citOnLock = Start-HandsFreeLocked 'settings-cit-on-rec'
            if ($citOnLock.Locked) {
              [WinProofNative]::PressCtrlAltSpace()
              $citOnRead = Wait-ForExpectedText { Read-NotepadText $hwndCitOn } $citOnWant 8000 'settings-cit-on-text'
              $citOnText = $citOnRead.Text.Trim()
            }
          }
        }
        Remove-Item $proofTextFile -Force -ErrorAction SilentlyContinue
        $citEffectOk = ($citOffText -ceq 'section two subsection one') -and ($citOnText -ceq $citOnWant)
      } elseif ($null -ne $setWin2 -and $citAfterState -eq [System.Windows.Automation.ToggleState]::Off) {
        Set-SettingsSwitch $setWin2 'Format legal citations' $true 'settings-citation-restore' $false | Out-Null
      }
      if ($persistedCitOff -and $restoredCitOn -and $citEffectOk) {
        $citRepeatLock = if ($null -ne $citOffLock -and $citOffLock.UsedStallRepeat) { $citOffLock } elseif ($null -ne $citOnLock -and $citOnLock.UsedStallRepeat) { $citOnLock } else { $null }
        $citPass = Resolve-PassStatus $citRepeatLock "Saved across restart; off='$citOffText' vs on='$citOnText'; restored ON"
        Record-Step 'settings-citation-form' $citPass.Status $citPass.Reason
      } else {
        Dump-WindowControls $setWin2 'settings-citation-form-fail'
        $citErrPrefix = if (-not [string]::IsNullOrEmpty($citSetErr)) { "$citSetErr; " } else { '' }
        $citLockErrs = @()
        if ($null -ne $citOffLock -and -not $citOffLock.Locked) { $citLockErrs += "off: $($citOffLock.FailReason)" }
        if ($null -ne $citOnLock -and -not $citOnLock.Locked) { $citLockErrs += "on: $($citOnLock.FailReason)" }
        $citLockPrefix = if ($citLockErrs.Count -gt 0) { ($citLockErrs -join '; ') + '; ' } else { '' }
        Record-Step 'settings-citation-form' 'FAIL' "${citErrPrefix}${citLockPrefix}changed=$changedCitation readback_state=$citAfterState persisted_off=$persistedCitOff restored_on=$restoredCitOn off='$citOffText' on='$citOnText'"
      }

      # Read back Clean up tab
      $setWin2 = Open-StellaDictationSettings $script:appProc.Id
      $setHwnd2 = $script:foundSettingsHwnd
      if ($null -ne $setWin2) { Select-SettingsTab $setWin2 'Clean up' $setHwnd2 'settings-tab-clean-readback' | Out-Null }

      if (-not $changedCleanupPlace) {
        Record-Step 'settings-cleanup-place' 'NOT RUN' 'Runs on is hidden without a signed-in Claude Code on the runner'
      } else {
        $placeText = if ($null -ne $setWin2) { Get-SelectTriggerText $setWin2 'Runs on' } else { '' }
        $persistedCloud = ($placeText -ceq 'Cloud')
        if ($null -ne $setWin2) { Select-SettingsOption $setWin2 'Runs on' 'Automatic' 'settings-cleanup-place-restore' $false | Out-Null }
        if ($persistedCloud) {
          Record-Step 'settings-cleanup-place' 'PASS' 'Runs on Cloud saved across restart and restored Automatic'
        } else {
          Dump-WindowControls $setWin2 'settings-cleanup-place-fail'
          Record-Step 'settings-cleanup-place' 'FAIL' "Runs on Cloud did not persist (readback='$placeText')"
        }
      }

      $instrVal = if ($null -ne $setWin2) { Get-TextareaValue $setWin2 'Your instructions' } else { '' }
      $persistedInstr = $changedCleanupInstr -and ($instrVal.Trim() -ceq 'Use British spelling.')
      if ($persistedInstr) {
        Set-TextareaAndBlur $setWin2 'Your instructions' '' 'settings-cleanup-instr-restore' | Out-Null
        Record-Step 'settings-cleanup-instructions' 'PASS' 'Your instructions saved across restart and restored empty (AI cleanup effect requires signed-in provider)'
      } else {
        Dump-WindowControls $setWin2 'settings-cleanup-instructions-fail'
        $instrErrPrefix = if (-not [string]::IsNullOrEmpty($instrSetErr)) { "$instrSetErr; " } else { '' }
        Record-Step 'settings-cleanup-instructions' 'FAIL' "${instrErrPrefix}changed=$changedCleanupInstr readback='$instrVal'"
      }

      $voiceVal = if ($null -ne $setWin2) { Get-TextareaValue $setWin2 'Phrases that start an instruction' } else { '' }
      $persistedInstrPhrase = $changedInstrPhrase -and ($voiceVal.Trim() -ceq 'proof note')
      # Restore Clean up with AI OFF (install default); split_instruction runs with cleanup off too (dictation_engine.rs:1194-1202).
      if ($null -ne $setWin2) {
        Set-SettingsSwitch $setWin2 'Clean up with AI' $false 'settings-cleanup-off-for-instr-phrase' $false | Out-Null
      }
      $instrPhraseEffectOk = $false
      $instrPhraseGot = ''
      $ipLock = $null
      if ($persistedInstrPhrase) {
        Set-Content -Path $proofTextFile -Value 'hello world proof note make it formal' -NoNewline -Encoding UTF8
        $hwndIp = Start-FreshNotepad
        if ($hwndIp -ne [IntPtr]::Zero -and (Ensure-ForegroundWindow $hwndIp 'settings-ip-focus')) {
          $ipLock = Start-HandsFreeLocked 'settings-ip-rec'
          if ($ipLock.Locked) {
            [WinProofNative]::PressCtrlAltSpace()
            $ipRead = Wait-ForExpectedText { Read-NotepadText $hwndIp } 'hello world' 8000 'settings-ip-text'
            $instrPhraseGot = $ipRead.Text.Trim()
            $instrPhraseEffectOk = $ipRead.Matched
          }
        }
        Remove-Item $proofTextFile -Force -ErrorAction SilentlyContinue
        # Restore instruction phrases default and leave Clean up with AI OFF as install configured it
        $setWinRestoreCl = Open-StellaDictationSettings $script:appProc.Id
        $setHwndRestoreCl = $script:foundSettingsHwnd
        if ($null -ne $setWinRestoreCl) {
          Select-SettingsTab $setWinRestoreCl 'Clean up' $setHwndRestoreCl 'settings-tab-clean-restore' | Out-Null
          Set-TextareaAndBlur $setWinRestoreCl 'Phrases that start an instruction' '' 'settings-instr-phrase-restore' | Out-Null
        }
      }
      if ($persistedInstrPhrase -and $instrPhraseEffectOk) {
        $ipPass = Resolve-PassStatus $ipLock "Instruction phrase saved across restart; with cleanup off typed '$instrPhraseGot' (instruction stripped); restored defaults"
        Record-Step 'settings-instruction-phrases' $ipPass.Status $ipPass.Reason
      } else {
        Dump-WindowControls $setWin2 'settings-instruction-phrases-fail'
        $ipErrPrefix = if (-not [string]::IsNullOrEmpty($instrPhraseSetErr)) { "$instrPhraseSetErr; " } else { '' }
        $ipLockPrefix = if ($null -ne $ipLock -and -not $ipLock.Locked) { "$($ipLock.FailReason); " } else { '' }
        Record-Step 'settings-instruction-phrases' 'FAIL' "${ipErrPrefix}${ipLockPrefix}changed=$changedInstrPhrase persisted=$persistedInstrPhrase readback='$voiceVal' effect=$instrPhraseEffectOk got='$instrPhraseGot'"
      }

      Record-Step 'settings-cleanup-models' 'NOT RUN' 'Needs sign-in and network to fetch organization cleanup models'
      Record-Step 'settings-cleanup-model' 'NOT RUN' 'Needs sign-in and network for cleanup model list'
      }
    }
  }
  Remove-Item $proofTextFile -Force -ErrorAction SilentlyContinue
  Remove-Item Env:STELLA_DICTATION_PROOF_TEXT_FILE -ErrorAction SilentlyContinue

  # Activity window browser question (activity_set_app_detail_capture)
  Record-Step 'settings-activity-browser-question' 'NOT RUN' 'Activity recording and its browser question require a signed-in account with Activity enabled'
  }

  # Pass 3: Choose "Type it" in the real settings window ("Insert text" Select), restart, read back, verify typing mode, then restore "Paste it"
  if (-not (Test-PassEnabled 'pass3')) {
    Record-Step 'pass3-type-mode' 'NOT RUN' 'left out on purpose'
  } elseif (-not $script:setupFinishedOk) {
    Record-Step 'pass3-type-mode' 'NOT RUN' 'setup not finished'
  } else {
  $setWinType = Open-StellaDictationSettings $script:appProc.Id
  $setHwndType = $script:foundSettingsHwnd
  $pickedType = $false
  $p3Err = $script:lastSettingsOpenError
  if ($null -ne $setWinType) {
    $basicsP3Ok = Select-SettingsTab $setWinType 'Basics' $setHwndType 'pass3-tab-basics'
    if ($basicsP3Ok) {
      $pickedType = Select-SettingsOption $setWinType 'Insert text' 'Type it' 'pass3-select-type-it' $true
      if (-not $pickedType) { $p3Err = $script:lastClickError }
    } else {
      $p3Err = $script:lastClickError
    }
  }
  if (-not $pickedType) {
    Dump-WindowControls $setWinType 'pass3-type-mode-select-fail'
    $p3Prefix = if (-not [string]::IsNullOrEmpty($p3Err)) { "$p3Err; " } else { '' }
    Record-Step 'pass3-type-mode' 'FAIL' "${p3Prefix}Could not choose `"Type it`" in Insert text select in Settings -> Dictation"
  } else {
    Start-Sleep -Milliseconds 500
    Stop-Process -Id $script:appProc.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
    if (Test-Path $script:proofLogPath) { Move-Item $script:proofLogPath (Join-Path $script:proofLogDir 'dictation-proof-paste.log') -Force }
    $restartDesktopStart = @(Get-DesktopLogLines).Count
    $script:appProc = Start-Process -FilePath $exe -PassThru
    $reboot = Wait-AppStartedAndMinimized $restartDesktopStart
    if (-not $reboot.Ok) {
      Record-Step 'pass3-type-mode' 'FAIL' "Restart failed: $($reboot.Reason)"
    } else {
      $setWinVerify = Open-StellaDictationSettings $script:appProc.Id
      $setHwndVerify = $script:foundSettingsHwnd
      if ($null -ne $setWinVerify) { Select-SettingsTab $setWinVerify 'Basics' $setHwndVerify 'pass3-tab-basics-verify' | Out-Null }
      $insertTextVal = if ($null -ne $setWinVerify) { Get-SelectTriggerText $setWinVerify 'Insert text' } else { '' }
      $persistedType = ($insertTextVal -ceq 'Type it')
      $p3TypedOk = $false
      $p3TypedSummary = ''
      $p3FailReason = ''
      $p3Lock = $null
      if (-not $persistedType) {
        Dump-WindowControls $setWinVerify 'pass3-type-mode-readback-fail'
        $p3vPrefix = if ($null -eq $setWinVerify -and -not [string]::IsNullOrEmpty($script:lastSettingsOpenError)) { "$($script:lastSettingsOpenError); " } else { '' }
        $p3FailReason = "${p3vPrefix}`"Type it`" (dictation_set_insert_text) did not persist after restart (readback='$insertTextVal')"
      } else {
        $hwnd = Start-FreshNotepad
        if ($hwnd -eq [IntPtr]::Zero -or (-not (Ensure-ForegroundWindow $hwnd 'pass3-notepad-focus'))) {
          $p3FailReason = 'Notepad did not hold foreground focus before pass3'
        } else {
          Start-FocusWatch $hwnd 'pass3-type-setup'
          [System.Windows.Forms.Clipboard]::SetText('Untouched clipboard text')
          Start-Sleep -Milliseconds 200
          $seqBefore = [WinProofNative]::GetClipboardSequenceNumber()
          $logStart = @(Get-ProofLogLines).Count
          $deskStart = @(Get-DesktopLogLines).Count
          $p3Lock = Start-HandsFreeLocked 'pass3-type-record'
          if (-not $p3Lock.Locked) {
            $v = @(Stop-FocusWatch)
            $p3FailReason = "$($p3Lock.FailReason); open_streams=$(Get-LatestOpenStreamCount), focus_violations=$($v.Count)"
          } else {
            Set-FocusStep 'pass3-type-finish'
            [WinProofNative]::PressCtrlAltSpace()
            $expected = ''
            Wait-Until 8000 'pass3-type-transcribed' {
              $e = Get-TranscribedSince $logStart
              if (-not [string]::IsNullOrEmpty($e)) { $script:p3Expected = $e; return $true }
              return $false
            } | Out-Null
            $expected = [string]$script:p3Expected
            $p3Read = Wait-ForExpectedText { Read-NotepadText $hwnd } $expected 10000 'pass3-type-readback'
            $gotText = $p3Read.Text
            $cmp = Compare-ExactDictatedText $gotText $expected
            $seqAfter = [WinProofNative]::GetClipboardSequenceNumber()
            $logOk = Wait-Until 6000 'pass3-type-log' {
              $null -ne (Find-DesktopLogMatchSince $deskStart @('method=typed', 'reason=Preference'))
            }
            $v = @(Stop-FocusWatch)
            if (-not $p3Read.Matched -or -not $cmp.Ok) {
              $p3FailReason = $cmp.Detail
            } elseif ($seqAfter -ne $seqBefore -or -not $logOk -or $v.Count -gt 0) {
              $p3FailReason = "seq_before=$seqBefore seq_after=$seqAfter desktop_log_preference=$logOk focus_violations=$($v.Count)"
            } else {
              $p3TypedOk = $true
              $p3TypedSummary = "$($cmp.Detail); Type it saved via real settings window; GetClipboardSequenceNumber unchanged ($seqBefore); method=typed reason=Preference; focus held"
            }
          }
        }
      }
      # Restore "Paste it" cleanly before remaining passes
      $restoredPasteIt = $false
      $restorePasteErr = ''
      $setWinRestore = Open-StellaDictationSettings $script:appProc.Id
      $setHwndRestore = $script:foundSettingsHwnd
      if ($null -ne $setWinRestore) {
        $basicsP3ROk = Select-SettingsTab $setWinRestore 'Basics' $setHwndRestore 'pass3-restore-basics'
        if ($basicsP3ROk) {
          $restoredPasteIt = Select-SettingsOption $setWinRestore 'Insert text' 'Paste it' 'pass3-restore-paste-it' $false
          if (-not $restoredPasteIt) { $restorePasteErr = $script:lastClickError }
        } else {
          $restorePasteErr = $script:lastClickError
        }
      } else {
        $restorePasteErr = $script:lastSettingsOpenError
      }
      if ($p3TypedOk -and $restoredPasteIt) {
        $p3Pass = Resolve-PassStatus $p3Lock "$p3TypedSummary; restored Paste it"
        Record-Step 'pass3-type-mode' $p3Pass.Status $p3Pass.Reason
      } elseif (-not $p3TypedOk) {
        Record-Step 'pass3-type-mode' 'FAIL' $p3FailReason
      } else {
        Dump-WindowControls $setWinRestore 'pass3-restore-paste-it-fail'
        Record-Step 'pass3-type-mode' 'FAIL' "Typed mode passed ($p3TypedSummary), but restoring Paste it failed: $restorePasteErr"
      }
    }
  }
  }

  # Pass 4: 3-run formatted dictation into own test window ignoring Ctrl+V -> clipboard holds whole text, manual paste inserts once, prior clipboard returns
  if (-not (Test-PassEnabled 'pass4')) {
    Record-Step 'pass4-unread-three-runs' 'NOT RUN' 'left out on purpose'
  } else {
  Close-TrackedNotepad
  Stop-Process -Id $script:appProc.Id -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 500
  $env:STELLA_DICTATION_PROOF_FORMATTED = '1'
  $restartDesktopStart = @(Get-DesktopLogLines).Count
  $script:appProc = Start-Process -FilePath $exe -PassThru
  $reboot4 = Wait-AppStartedAndMinimized $restartDesktopStart
  if (-not $reboot4.Ok) {
    Record-Step 'pass4-unread-three-runs' 'FAIL' "Restart failed: $($reboot4.Reason)"
  } else {
    $flag4 = Join-Path $script:proofLogDir 'pass4-allow-paste.flag'
    $out4 = Join-Path $script:proofLogDir 'pass4-window-text.txt'
    Remove-Item $flag4, $out4 -Force -ErrorAction SilentlyContinue
    $target4 = Start-ProofTargetWindow 'ignore-then-allow' 0 $flag4 $out4
    try {
      [System.Windows.Forms.Clipboard]::SetText('Prior pass4 clipboard')
      Start-Sleep -Milliseconds 200
      if ($target4.Hwnd -eq [IntPtr]::Zero) {
        Record-Step 'pass4-unread-three-runs' 'FAIL' "Target window did not open within 25s (exited=$($target4.Exited) exit_code=$($target4.ExitCode) $($target4.Output))"
      } elseif (-not (Ensure-ForegroundWindow $target4.Hwnd 'pass4-target-focus')) {
        Record-Step 'pass4-unread-three-runs' 'FAIL' "Target window did not hold foreground focus (fg=$([WinProofNative]::GetForegroundWindow()) want=$($target4.Hwnd))"
      } else {
        $deskStart = @(Get-DesktopLogLines).Count
        $p4Lock = Start-HandsFreeLocked 'pass4-record'
        if (-not $p4Lock.Locked) {
          Record-Step 'pass4-unread-three-runs' 'FAIL' $p4Lock.FailReason
        } else {
          [WinProofNative]::PressCtrlAltSpace()
          $unreadLogged = Wait-Until 10000 'pass4-unread-notice' {
            $null -ne (Find-DesktopLogMatchSince $deskStart @('PasteUnread'))
          }
          $clipText = ''
          if ([System.Windows.Forms.Clipboard]::ContainsText()) {
            $clipText = [System.Windows.Forms.Clipboard]::GetText()
          }
          $marksUnread = Test-ClipboardDeviceOnlyMarks
          # Now allow paste in the test window and press Ctrl+V once
          Set-Content -Path $flag4 -Value '1'
          if (-not (Ensure-ForegroundWindow $target4.Hwnd 'pass4-manual-paste-focus')) {
            Record-Step 'pass4-unread-three-runs' 'FAIL' 'Target window did not regain foreground focus for manual paste'
          } else {
            [WinProofNative]::PressCtrlV()
            $p4Read = Wait-ForExpectedText { if (Test-Path $out4) { Get-Content -Path $out4 -Raw } else { '' } } 'alpha beta gamma' 6000 'pass4-manual-paste'
            $windowText = $p4Read.Text
            $priorReturned = Wait-Until 8000 'pass4-prior-restore' {
              [System.Windows.Forms.Clipboard]::ContainsText() -and
              ([System.Windows.Forms.Clipboard]::GetText() -ceq 'Prior pass4 clipboard')
            }
            $marksAfter = Test-ClipboardDeviceOnlyMarks
            if (-not $unreadLogged) {
              Record-Step 'pass4-unread-three-runs' 'FAIL' 'PasteUnread not logged'
            } elseif ($clipText.Trim() -cne 'alpha beta gamma' -or -not $marksUnread.Ok) {
              Record-Step 'pass4-unread-three-runs' 'FAIL' "Clipboard after unread='$clipText' marks=$($marksUnread.Ok)"
            } elseif ($windowText.Trim() -cne 'alpha beta gamma') {
              Record-Step 'pass4-unread-three-runs' 'FAIL' "Window after manual paste='$windowText'"
            } elseif (-not $priorReturned -or -not $marksAfter.Ok) {
              Record-Step 'pass4-unread-three-runs' 'FAIL' "prior_returned=$priorReturned marks_after=$($marksAfter.Ok)"
            } else {
              $p4Pass = Resolve-PassStatus $p4Lock '3-run unread clipboard held whole text with device-only marks; manual paste inserted once; prior clipboard restored'
              Record-Step 'pass4-unread-three-runs' $p4Pass.Status $p4Pass.Reason
            }
          }
        }
      }
    } finally {
      if ($null -ne $target4.Proc -and -not $target4.Proc.HasExited) {
        Stop-Process -Id $target4.Proc.Id -Force -ErrorAction SilentlyContinue
      }
    }
  }
  Remove-Item Env:STELLA_DICTATION_PROOF_FORMATTED -ErrorAction SilentlyContinue
  }

  # Pass 5: Early clipboard reader takes text before shortcut, test window reads 2s after shortcut -> exact text, then old clipboard returns after 3s hold
  if (-not (Test-PassEnabled 'pass5')) {
    Record-Step 'pass5-early-reader-hold' 'NOT RUN' 'left out on purpose'
  } else {
  Close-TrackedNotepad
  Stop-Process -Id $script:appProc.Id -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 500
  $restartDesktopStart = @(Get-DesktopLogLines).Count
  $script:appProc = Start-Process -FilePath $exe -PassThru
  $reboot5 = Wait-AppStartedAndMinimized $restartDesktopStart
  if (-not $reboot5.Ok) {
    Record-Step 'pass5-early-reader-hold' 'FAIL' "Restart failed: $($reboot5.Reason)"
  } else {
    $out5 = Join-Path $script:proofLogDir 'pass5-window-text.txt'
    $readerOut5 = Join-Path $script:proofLogDir 'pass5-early-reader.txt'
    $readerReady5 = Join-Path $script:proofLogDir 'pass5-early-reader.ready'
    Remove-Item $out5, $readerOut5, $readerReady5 -Force -ErrorAction SilentlyContinue
    $target5 = $null
    $reader5 = $null
    try {
      [System.Windows.Forms.Clipboard]::SetText('Prior pass5 clipboard')
      Start-Sleep -Milliseconds 200
      $seqBefore5 = [WinProofNative]::GetClipboardSequenceNumber()
      # Start hidden early reader and wait until it is polling BEFORE bringing target5 to the front.
      $reader5 = Start-EarlyClipboardReader $seqBefore5 $readerOut5 $readerReady5
      $readerReadyOk = Wait-Until 10000 'pass5-reader-ready' {
        $reader5.Proc.Refresh()
        (Test-Path $readerReady5) -or $reader5.Proc.HasExited
      }
      $readerReadyOk = Test-Path $readerReady5
      $target5 = Start-ProofTargetWindow 'delayed-read' 2000 '' $out5
      if (-not $readerReadyOk) {
        $reader5.Proc.Refresh()
        $rExit = if ($reader5.Proc.HasExited) { $reader5.Proc.ExitCode } else { 'running' }
        $rIo = Format-ChildProcessOutput $reader5.StdoutPath $reader5.StderrPath
        Record-Step 'pass5-early-reader-hold' 'FAIL' "Early clipboard reader did not become ready (exited=$($reader5.Proc.HasExited) exit_code=$rExit $rIo)"
      } elseif ($target5.Hwnd -eq [IntPtr]::Zero) {
        Record-Step 'pass5-early-reader-hold' 'FAIL' "Target window did not open within 25s (exited=$($target5.Exited) exit_code=$($target5.ExitCode) $($target5.Output))"
      } elseif (-not (Ensure-ForegroundWindow $target5.Hwnd 'pass5-target-focus')) {
        Record-Step 'pass5-early-reader-hold' 'FAIL' "Target window did not hold foreground focus (fg=$([WinProofNative]::GetForegroundWindow()) want=$($target5.Hwnd))"
      } else {
        $logStart5 = @(Get-ProofLogLines).Count
        $deskStart5 = @(Get-DesktopLogLines).Count
        $p5Lock = Start-HandsFreeLocked 'pass5-record'
        if (-not $p5Lock.Locked) {
          Record-Step 'pass5-early-reader-hold' 'FAIL' $p5Lock.FailReason
        } else {
          [WinProofNative]::PressCtrlAltSpace()
          $expected5 = ''
          Wait-Until 8000 'pass5-transcribed' {
            $e = Get-TranscribedSince $logStart5
            if (-not [string]::IsNullOrEmpty($e)) { $script:p5Expected = $e; return $true }
            return $false
          } | Out-Null
          $expected5 = [string]$script:p5Expected
          $p5Read = Wait-ForExpectedText { if (Test-Path $out5) { Get-Content -Path $out5 -Raw } else { '' } } $expected5 12000 'pass5-delayed-read'
          $got5 = $p5Read.Text
          $cmp5 = Compare-ExactDictatedText $got5 $expected5
          $priorReturned5 = Wait-Until 8000 'pass5-prior-restore' {
            [System.Windows.Forms.Clipboard]::ContainsText() -and
            ([System.Windows.Forms.Clipboard]::GetText() -ceq 'Prior pass5 clipboard')
          }
          $marks5 = Test-ClipboardDeviceOnlyMarks
          $readerSaw = Test-Path $readerOut5
          if (-not $p5Read.Matched -or -not $cmp5.Ok) {
            Record-Step 'pass5-early-reader-hold' 'FAIL' "matched=$($p5Read.Matched) $($cmp5.Detail) reader_saw=$readerSaw"
          } elseif (-not $priorReturned5 -or -not $marks5.Ok) {
            Record-Step 'pass5-early-reader-hold' 'FAIL' "prior_returned=$priorReturned5 marks=$($marks5.Ok) reader_saw=$readerSaw"
          } else {
            $p5Pass = Resolve-PassStatus $p5Lock "$($cmp5.Detail); early_reader_saw=$readerSaw; 2s delayed window received exact text; prior clipboard restored after 3s hold with device-only marks"
            Record-Step 'pass5-early-reader-hold' $p5Pass.Status $p5Pass.Reason
          }
        }
      }
    } finally {
      if ($null -ne $reader5 -and $null -ne $reader5.Proc -and -not $reader5.Proc.HasExited) {
        Stop-Process -Id $reader5.Proc.Id -Force -ErrorAction SilentlyContinue
      }
      if ($null -ne $target5 -and $null -ne $target5.Proc -and -not $target5.Proc.HasExited) {
        Stop-Process -Id $target5.Proc.Id -Force -ErrorAction SilentlyContinue
      }
    }
  }
  }

  $updaters = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'stella desktop-*installer*' })
  if ((Get-FileHash $exe).Hash -eq $builtHash -and $updaters.Count -eq 0) {
    Record-Step 'same-build-throughout' 'PASS' 'The installed build under test was not replaced'
  } else {
    Record-Step 'same-build-throughout' 'FAIL' "The build changed or an updater ran ($($updaters.Count))"
  }
} catch {
  Stop-FocusWatch | Out-Null
  Record-Step 'unhandled-error' 'FAIL' $_.Exception.Message
} finally {
  Stop-FocusWatch | Out-Null
  if ($null -ne $script:stallWatcher) {
    $script:stallEvents = @($script:stallWatcher.StopAndCollect())
    $script:stallWatcher = $null
  }
  Copy-Item -Path (Join-Path $script:proofLogDir '*') -Destination $OutDir -ErrorAction SilentlyContinue
  if ($null -ne $script:notepadProc -and -not $script:notepadProc.HasExited) {
    Stop-Process -Id $script:notepadProc.Id -Force -ErrorAction SilentlyContinue
  }
  if ($null -ne $script:appProc -and -not $script:appProc.HasExited) {
    Stop-Process -Id $script:appProc.Id -Force -ErrorAction SilentlyContinue
  }
}

Write-Host ''
Write-Host '=== Summary ==='
if (-not [string]::IsNullOrEmpty($script:reusedInstallerBanner)) {
  Write-Host $script:reusedInstallerBanner
}
$bad = 0
$passCount = 0
$passStallCount = 0
$failCount = 0
$notDrivenCount = 0
$notRunCount = 0
foreach ($r in $script:stepResults) {
  Write-Host ("{0,-10} {1} -- {2}" -f $r.Status, $r.Name, $r.Reason)
  switch ($r.Status) {
    'PASS' { $passCount++ }
    'PASS after a measured stall' { $passStallCount++ }
    'FAIL' { $failCount++; $bad++ }
    'NOT DRIVEN' { $notDrivenCount++; $bad++ }
    'NOT RUN' { $notRunCount++ }
  }
}
Write-Host ("Counts: PASS={0}, PASS after a measured stall={1}, FAIL={2}, NOT DRIVEN={3}, NOT RUN={4}" -f $passCount, $passStallCount, $failCount, $notDrivenCount, $notRunCount)
$stallsOver50 = @($script:stallEvents | Where-Object { $_.GapMs -gt 50 }).Count
$stallsOver100 = @($script:stallEvents | Where-Object { $_.GapMs -gt 100 }).Count
$stallsOver200 = @($script:stallEvents | Where-Object { $_.GapMs -gt 200 }).Count
$longestStallGap = [long]0
$longestStallStep = 'none'
foreach ($se in $script:stallEvents) {
  if ($se.GapMs -gt $longestStallGap) {
    $longestStallGap = $se.GapMs
    $longestStallStep = if ([string]::IsNullOrEmpty($se.Step)) { 'unknown' } else { $se.Step }
  }
}
Write-Host ("Stalls: >50ms={0}, >100ms={1}, >200ms={2}, longest={3}ms (step={4})" -f $stallsOver50, $stallsOver100, $stallsOver200, $longestStallGap, $longestStallStep)
if ($bad -gt 0) { exit 1 }
exit 0
