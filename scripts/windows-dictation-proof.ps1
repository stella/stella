param(
  [string]$OutDir = (Join-Path $env:RUNNER_TEMP 'dictation-proof'),
  [string]$InsertModePreferenceFile = 'dictation-insert-text'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$env:NO_COLOR = '1'

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$shotsDir = Join-Path $OutDir 'screenshots'
New-Item -ItemType Directory -Path $shotsDir -Force | Out-Null

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase

Add-Type @'
using System;
using System.Collections.Generic;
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
  public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
  public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

  public const int SM_XVIRTUALSCREEN = 76;
  public const int SM_YVIRTUALSCREEN = 77;
  public const int SM_CXVIRTUALSCREEN = 78;
  public const int SM_CYVIRTUALSCREEN = 79;

  public const int SW_MAXIMIZE = 3;
  public const uint WM_SETTEXT = 0x000C;
  public const uint WM_GETTEXT = 0x000D;
  public const uint WM_GETTEXTLENGTH = 0x000E;
  public const uint EM_GETSEL = 0x00B0;
  public const uint EM_SETSEL = 0x00B1;

  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr childAfter, string className, string windowTitle);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, StringBuilder lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  public static string GetTitle(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return "";
    var sb = new StringBuilder(512);
    GetWindowText(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }

  public static uint GetPid(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return 0;
    uint pid;
    GetWindowThreadProcessId(hWnd, out pid);
    return pid;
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

  public static List<IntPtr> VisibleWindowsForPid(uint targetPid) {
    var list = new List<IntPtr>();
    EnumWindows((hwnd, _) => {
      if (!IsWindowVisible(hwnd)) return true;
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      if (pid == targetPid) list.Add(hwnd);
      return true;
    }, IntPtr.Zero);
    return list;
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
'@

$script:stepResults = [System.Collections.Generic.List[object]]::new()
$script:shotIndex = 0
$script:focusLogPath = Join-Path $OutDir 'focus.log'
# In the user's own data folder, beside the app's other files.
$script:proofLogDir = Join-Path $env:LOCALAPPDATA 'dictation-proof'
New-Item -ItemType Directory -Path $script:proofLogDir -Force | Out-Null
$script:proofLogPath = Join-Path $script:proofLogDir 'dictation-proof.log'
$script:watcher = $null
$script:appProc = $null
$script:notepadProc = $null
$script:proofBaseText = 'Sample dictation text for verification.'

function Save-Screenshot([string]$Label) {
  $script:shotIndex++
  $safe = ($Label -replace '[^a-zA-Z0-9_-]+', '-').Trim('-').ToLowerInvariant()
  $path = Join-Path $shotsDir ("{0:D2}-{1}.png" -f $script:shotIndex, $safe)
  try {
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bmp = [System.Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
    try {
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      try {
        $g.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bounds.Size)
      } finally {
        $g.Dispose()
      }
      $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    } finally {
      $bmp.Dispose()
    }
  } catch {
    Write-Host "  (screenshot failed for $Label : $($_.Exception.Message))"
  }
}

function Record-Step([string]$Name, [ValidateSet('PASS', 'FAIL', 'NOT DRIVEN')][string]$Status, [string]$Reason) {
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
}

function Start-FocusWatch([IntPtr]$ExpectedHwnd, [string]$InitialStep) {
  Stop-FocusWatch | Out-Null
  $script:watcher = [FocusWatcher]::new($ExpectedHwnd, $script:focusLogPath)
  $script:watcher.SetStep($InitialStep)
  $script:watcher.Start()
}

function Stop-FocusWatch {
  if ($null -eq $script:watcher) { return @() }
  $v = $script:watcher.StopAndCollect()
  $script:watcher = $null
  return $v
}

function Get-ProofLogLines {
  if (-not (Test-Path $script:proofLogPath)) { return @() }
  return @(Get-Content -Path $script:proofLogPath -ErrorAction SilentlyContinue)
}

function Get-LatestOpenStreamCount {
  $lines = Get-ProofLogLines
  for ($i = $lines.Count - 1; $i -ge 0; $i--) {
    if ($lines[$i] -match 'open_streams=(\d+)') {
      return [int]$Matches[1]
    }
  }
  return -1
}

function Get-TranscribedSince([int]$StartLine) {
  $lines = Get-ProofLogLines
  $parts = [System.Collections.Generic.List[string]]::new()
  for ($i = $StartLine; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match 'worker_transcribe samples=\d+ text=(.+)$') {
      $parts.Add($Matches[1])
    }
  }
  return ($parts -join ' ')
}

function Get-LatestPreviewRegions {
  $lines = Get-ProofLogLines
  for ($i = $lines.Count - 1; $i -ge 0; $i--) {
    if ($lines[$i] -match 'preview_regions origin=([^ ]+) regions=(.*)$') {
      return [pscustomobject]@{
        Origin = $Matches[1]
        Regions = $Matches[2]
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
  foreach ($win in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCond)) {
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

function Get-AllAppButtonRects([IntPtr]$BarHwnd) {
  $rects = [System.Collections.Generic.List[object]]::new()
  try {
    $win = [System.Windows.Automation.AutomationElement]::FromHandle($BarHwnd)
    $btnCond = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Button)
    foreach ($btn in $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)) {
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
  return $rects
}

function Click-ScreenPoint([int]$X, [int]$Y, [string]$StepLabel) {
  Set-FocusStep $StepLabel
  [WinProofNative]::MoveMouseAbsolute($X, $Y)
  Start-Sleep -Milliseconds 180
  [WinProofNative]::ClickLeft()
  Start-Sleep -Milliseconds 120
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
  [void][WinProofNative]::SetForegroundWindow($hwnd)
  $fgDeadline = [DateTime]::UtcNow.AddSeconds(3)
  while ([DateTime]::UtcNow -lt $fgDeadline) {
    if ([WinProofNative]::GetForegroundWindow() -eq $hwnd) {
      Start-Sleep -Milliseconds 250
      if ([WinProofNative]::GetForegroundWindow() -eq $hwnd) {
        return $hwnd
      }
    }
    [void][WinProofNative]::SetForegroundWindow($hwnd)
    Start-Sleep -Milliseconds 100
  }
  return [IntPtr]::Zero
}

function Convert-LoggedRegionsToScreen([WinProofNative+RECT]$BarRect, [object]$LoggedRegions) {
  $result = [System.Collections.Generic.List[object]]::new()
  if ($null -eq $LoggedRegions -or [string]::IsNullOrWhiteSpace($LoggedRegions.Regions)) {
    return $result
  }
  $scale = 1.0
  if ($LoggedRegions.Origin -match '^([0-9.\-]+),([0-9.\-]+),([0-9.\-]+)$') {
    $scale = [double]$Matches[3]
  }
  foreach ($part in ($LoggedRegions.Regions -split ';')) {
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
  return $result
}

function Point-InRect([int]$X, [int]$Y, [int]$L, [int]$T, [int]$R, [int]$B) {
  return ($X -ge $L -and $X -le $R -and $Y -ge $T -and $Y -le $B)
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
  $exe = Join-Path $env:LOCALAPPDATA 'stella desktop\stella-desktop.exe'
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

  $script:appProc = Start-Process -FilePath $exe -PassThru
  $started = Wait-Until 20000 'startup' {
    (Test-Path $script:proofLogPath) -and ((Get-Content $script:proofLogPath -Raw -ErrorAction SilentlyContinue) -match 'proof_enabled')
  }
  if (-not $started) {
    Record-Step 'install' 'FAIL' "Installed app did not signal proof_enabled within 20s (exited=$($script:appProc.HasExited), log_exists=$(Test-Path $script:proofLogPath))"
    throw 'app startup failed'
  }
  Record-Step 'install' 'PASS' "Installed and started $exe (pid=$($script:appProc.Id))"

  # Pass 1: Full bar lifecycle + paste with plain text + HTML + RTF clipboard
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
    $pass1LogStart = (Get-ProofLogLines).Count
    Record-Step 'pass1-setup' 'PASS' "Maximized foreground Notepad; seeded plain+HTML+RTF clipboard (seq=$pass1SeqBefore)"

    # Start hands-free dictation via Ctrl+Alt+Space double-tap
    Set-FocusStep 'pass1-start'
    [WinProofNative]::PressCtrlAltSpace()
    Start-Sleep -Milliseconds 120
    [WinProofNative]::PressCtrlAltSpace()
    $opened = Wait-Until 8000 'pass1-start' { (Get-LatestOpenStreamCount) -eq 1 }
    $pauseHit = $null
    if ($opened) {
      $null = Wait-Until 8000 'pass1-bar' {
        $script:foundPause = Find-AppButtonByName $script:appProc.Id 'Pause dictation'
        $null -ne $script:foundPause
      }
      $pauseHit = $script:foundPause
    }
    if ($opened -and $null -ne $pauseHit) {
      Record-Step 'pass1-start-and-bar' 'PASS' 'Bar visible with Pause button and open_streams=1'
    } else {
      Record-Step 'pass1-start-and-bar' 'FAIL' "opened=$opened, pause_button=$($null -ne $pauseHit), open_streams=$(Get-LatestOpenStreamCount)"
    }

    # Pause via real SendInput click and prove open_streams drops to 0 and stays 0
    $resumeHit = $null
    if ($null -ne $pauseHit) {
      $px = [int]($pauseHit.Rect.Left + $pauseHit.Rect.Width / 2)
      $py = [int]($pauseHit.Rect.Top + $pauseHit.Rect.Height / 2)
      Click-ScreenPoint $px $py 'pass1-pause'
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
      $resumeFound = Wait-Until 3000 'pass1-pause' {
        $script:foundResume = Find-AppButtonByName $script:appProc.Id 'Resume dictation'
        $null -ne $script:foundResume
      }
      $resumeHit = $script:foundResume
      if ($dropped -and $stayedClosed -and $resumeFound) {
        Record-Step 'pass1-pause-stream-closed' 'PASS' 'Clicked Pause via SendInput; open_streams=0 sustained 1.5s; Resume shown'
      } else {
        Record-Step 'pass1-pause-stream-closed' 'FAIL' "dropped=$dropped stayed_closed=$stayedClosed resume_shown=$resumeFound open_streams=$(Get-LatestOpenStreamCount)"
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
      $loggedRegions = Get-LatestPreviewRegions
      $screenRegions = Convert-LoggedRegionsToScreen $barRect $loggedRegions
      $regionsDesc = ($screenRegions | ForEach-Object { "($($_.Left),$($_.Top),$($_.Right),$($_.Bottom))" }) -join ' '
      $barDesc = "($($barRect.Left),$($barRect.Top),$($barRect.Right),$($barRect.Bottom))"
      $btnCx = [int]($resumeHit.Rect.Left + $resumeHit.Rect.Width / 2)
      $btnCy = [int]($resumeHit.Rect.Top + $resumeHit.Rect.Height / 2)

      # Cross-check coordinate conversion: Resume/Pause UIA button center must lie inside a region
      $btnInRegion = $false
      foreach ($rg in $screenRegions) {
        if (Point-InRect $btnCx $btnCy $rg.Left $rg.Top $rg.Right $rg.Bottom) { $btnInRegion = $true; break }
      }
      if (-not $gotBarRect -or $screenRegions.Count -eq 0) {
        Record-Step 'pass1-click-beside-bar' 'NOT DRIVEN' "Missing bar rect ($gotBarRect) or logged regions ($($screenRegions.Count)); bar=$barDesc"
        Record-Step 'pass1-click-on-bar-nonbutton' 'NOT DRIVEN' 'Missing bar rect or logged regions'
      } elseif (-not $btnInRegion) {
        Record-Step 'pass1-click-beside-bar' 'FAIL' "Coordinate mismatch: UIA button center ($btnCx,$btnCy) not inside regions [$regionsDesc] for bar=$barDesc"
        Record-Step 'pass1-click-on-bar-nonbutton' 'NOT DRIVEN' 'Coordinate conversion failed'
      } else {
        # Find a point INSIDE barRect, OUTSIDE every region (8px margin), and INSIDE Notepad client rect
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

        # Click ON the bar where there is no button: inside a region, outside every UIA button rect
        $allButtons = Get-AllAppButtonRects $barHwnd
        $onBarPt = $null
        foreach ($rg in $screenRegions) {
          for ($y = $rg.Top + 6; $y -le $rg.Bottom - 6 -and $null -eq $onBarPt; $y += 4) {
            for ($x = $rg.Left + 6; $x -le $rg.Right - 6 -and $null -eq $onBarPt; $x += 4) {
              $onBtn = $false
              foreach ($br in $allButtons) {
                if (Point-InRect $x $y ([int]$br.Left - 3) ([int]$br.Top - 3) ([int]$br.Right + 3) ([int]$br.Bottom + 3)) { $onBtn = $true; break }
              }
              if (-not $onBtn) { $onBarPt = [pscustomobject]@{ X = $x; Y = $y } }
            }
          }
        }
        if ($null -eq $onBarPt -or -not $seededEdit) {
          Record-Step 'pass1-click-on-bar-nonbutton' 'NOT DRIVEN' "No non-button point found inside regions=[$regionsDesc] (buttons=$($allButtons.Count))"
        } else {
          [void][WinProofNative]::SetClassicEditText($hwnd, $filler)
          $caretBeforeBar = [WinProofNative]::GetEditCaretIndex($hwnd)
          Click-ScreenPoint $onBarPt.X $onBarPt.Y 'pass1-click-on-bar'
          $caretAfterBar = [WinProofNative]::GetEditCaretIndex($hwnd)
          if ($caretAfterBar -eq $caretBeforeBar) {
            Record-Step 'pass1-click-on-bar-nonbutton' 'PASS' "Clicked non-button point ($($onBarPt.X),$($onBarPt.Y)) inside bar region; Notepad caret stayed at $caretBeforeBar"
          } else {
            Record-Step 'pass1-click-on-bar-nonbutton' 'FAIL' "Click on bar at ($($onBarPt.X),$($onBarPt.Y)) leaked to Notepad (caret $caretBeforeBar->$caretAfterBar)"
          }
        }
        if ($seededEdit) { [void][WinProofNative]::SetClassicEditText($hwnd, '') }
      }
    } else {
      Record-Step 'pass1-click-beside-bar' 'NOT DRIVEN' 'Bar not in paused state'
      Record-Step 'pass1-click-on-bar-nonbutton' 'NOT DRIVEN' 'Bar not in paused state'
    }

    # Resume via real SendInput click
    if ($null -ne $resumeHit) {
      $rx = [int]($resumeHit.Rect.Left + $resumeHit.Rect.Width / 2)
      $ry = [int]($resumeHit.Rect.Top + $resumeHit.Rect.Height / 2)
      Click-ScreenPoint $rx $ry 'pass1-resume'
      $reopened = Wait-Until 5000 'pass1-resume' { (Get-LatestOpenStreamCount) -eq 1 }
      if ($reopened) {
        Record-Step 'pass1-resume' 'PASS' 'Clicked Resume via SendInput; open_streams=1'
      } else {
        Record-Step 'pass1-resume' 'FAIL' "open_streams=$(Get-LatestOpenStreamCount) after clicking Resume"
      }
    } else {
      Record-Step 'pass1-resume' 'NOT DRIVEN' 'Resume button not located'
    }

    # Finish dictation and verify exact Notepad text + clipboard sequence changed + rich restore
    $finishHit = Find-AppButtonByName $script:appProc.Id 'Finish dictation'
    if ($null -ne $finishHit) {
      $fx = [int]($finishHit.Rect.Left + $finishHit.Rect.Width / 2)
      $fy = [int]($finishHit.Rect.Top + $finishHit.Rect.Height / 2)
      Click-ScreenPoint $fx $fy 'pass1-finish'
    } else {
      Set-FocusStep 'pass1-finish'
      [WinProofNative]::PressCtrlAltSpace()
    }
    $textArrived = Wait-Until 10000 'pass1-paste' {
      $t = Read-NotepadText $hwnd
      -not [string]::IsNullOrEmpty($t)
    }
    Start-Sleep -Milliseconds 300
    $gotText = Read-NotepadText $hwnd
    $expectedText = Get-TranscribedSince $pass1LogStart
    $pass1SeqAfter = [WinProofNative]::GetClipboardSequenceNumber()
    $cmp = Compare-ExactDictatedText $gotText $expectedText
    if (-not $textArrived -or -not $cmp.Ok) {
      Record-Step 'pass1-paste-readback' 'FAIL' $cmp.Detail
    } elseif ($pass1SeqAfter -eq $pass1SeqBefore) {
      Record-Step 'pass1-paste-readback' 'FAIL' "typed instead of pasted (GetClipboardSequenceNumber unchanged at $pass1SeqBefore)"
    } else {
      Record-Step 'pass1-paste-readback' 'PASS' "$($cmp.Detail); clipboard seq $pass1SeqBefore->$pass1SeqAfter"
    }

    # Wait for clipboard restore and compare plain, HTML, and RTF formats
    $restoredRich = Wait-Until 6000 'pass1-clipboard-restore' {
      $d = [System.Windows.Forms.Clipboard]::GetDataObject()
      if ($null -eq $d) { return $false }
      $p = $d.GetData([System.Windows.Forms.DataFormats]::UnicodeText)
      $h = $d.GetData([System.Windows.Forms.DataFormats]::Html)
      $r = $d.GetData([System.Windows.Forms.DataFormats]::Rtf)
      ($p -ceq $priorPlain) -and ($h -ceq $priorHtml) -and ($r -ceq $priorRtf)
    }
    if ($restoredRich) {
      Record-Step 'pass1-clipboard-rich-restore' 'PASS' 'Plain text, HTML, and RTF formats all restored identically'
    } else {
      $d = [System.Windows.Forms.Clipboard]::GetDataObject()
      $pOk = ($null -ne $d) -and ($d.GetData([System.Windows.Forms.DataFormats]::UnicodeText) -ceq $priorPlain)
      $hOk = ($null -ne $d) -and ($d.GetData([System.Windows.Forms.DataFormats]::Html) -ceq $priorHtml)
      $rOk = ($null -ne $d) -and ($d.GetData([System.Windows.Forms.DataFormats]::Rtf) -ceq $priorRtf)
      Record-Step 'pass1-clipboard-rich-restore' 'FAIL' "Mismatch after restore: plain=$pOk html=$hOk rtf=$rOk"
    }

    $v1 = Stop-FocusWatch
    if ($v1.Count -eq 0) {
      Record-Step 'pass1-focus-invariant' 'PASS' 'Notepad kept foreground focus at every 5ms poll'
    } else {
      Record-Step 'pass1-focus-invariant' 'FAIL' "$($v1.Count) non-Notepad poll(s); first: $($v1[0])"
    }
  }

  # Pass 2a: Clipboard image restore
  $hwnd = Start-FreshNotepad
  if ($hwnd -eq [IntPtr]::Zero) {
    Record-Step 'pass2-clipboard-image-restore' 'NOT DRIVEN' 'Notepad did not become foreground window'
  } else {
    Start-FocusWatch $hwnd 'pass2-img-setup'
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
    $logStart = (Get-ProofLogLines).Count
    Set-FocusStep 'pass2-img-start'
    [WinProofNative]::PressCtrlAltSpace()
    Start-Sleep -Milliseconds 120
    [WinProofNative]::PressCtrlAltSpace()
    $startedRec = Wait-Until 8000 'pass2-img-record' { (Get-LatestOpenStreamCount) -eq 1 }
    if (-not $startedRec) {
      $v = Stop-FocusWatch
      Record-Step 'pass2-clipboard-image-restore' 'FAIL' "Recording did not start (open_streams=$(Get-LatestOpenStreamCount), focus_violations=$($v.Count))"
    } else {
      Start-Sleep -Milliseconds 700
      Set-FocusStep 'pass2-img-finish'
      [WinProofNative]::PressCtrlAltSpace()
      $arrived = Wait-Until 10000 'pass2-img-paste' { -not [string]::IsNullOrEmpty((Read-NotepadText $hwnd)) }
      Start-Sleep -Milliseconds 300
      $gotText = Read-NotepadText $hwnd
      $expected = Get-TranscribedSince $logStart
      $cmp = Compare-ExactDictatedText $gotText $expected
      $seqAfter = [WinProofNative]::GetClipboardSequenceNumber()
      $imgRestored = Wait-Until 6000 'pass2-img-restore' {
        if (-not [System.Windows.Forms.Clipboard]::ContainsImage()) { return $false }
        $gotImg = [System.Windows.Forms.Clipboard]::GetImage()
        if ($null -eq $gotImg) { return $false }
        try { (Get-BitmapPixelHash $gotImg) -eq $wantImgHash } finally { $gotImg.Dispose() }
      }
      $v = Stop-FocusWatch
      if (-not $arrived -or -not $cmp.Ok) {
        Record-Step 'pass2-clipboard-image-restore' 'FAIL' $cmp.Detail
      } elseif ($seqAfter -eq $seqBefore) {
        Record-Step 'pass2-clipboard-image-restore' 'FAIL' "typed instead of pasted (GetClipboardSequenceNumber unchanged at $seqBefore)"
      } elseif (-not $imgRestored -or $v.Count -gt 0) {
        Record-Step 'pass2-clipboard-image-restore' 'FAIL' "image_restored=$imgRestored focus_violations=$($v.Count)"
      } else {
        Record-Step 'pass2-clipboard-image-restore' 'PASS' "$($cmp.Detail); seq $seqBefore->$seqAfter; 16x16 bitmap restored; focus held"
      }
    }
  }

  # Pass 2b: Clipboard file-drop restore
  $hwnd = Start-FreshNotepad
  if ($hwnd -eq [IntPtr]::Zero) {
    Record-Step 'pass2-clipboard-files-restore' 'NOT DRIVEN' 'Notepad did not become foreground window'
  } else {
    Start-FocusWatch $hwnd 'pass2-files-setup'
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
    $logStart = (Get-ProofLogLines).Count
    Set-FocusStep 'pass2-files-start'
    [WinProofNative]::PressCtrlAltSpace()
    Start-Sleep -Milliseconds 120
    [WinProofNative]::PressCtrlAltSpace()
    $startedRec = Wait-Until 8000 'pass2-files-record' { (Get-LatestOpenStreamCount) -eq 1 }
    if (-not $startedRec) {
      $v = Stop-FocusWatch
      Record-Step 'pass2-clipboard-files-restore' 'FAIL' "Recording did not start (open_streams=$(Get-LatestOpenStreamCount), focus_violations=$($v.Count))"
    } else {
      Start-Sleep -Milliseconds 700
      Set-FocusStep 'pass2-files-finish'
      [WinProofNative]::PressCtrlAltSpace()
      $arrived = Wait-Until 10000 'pass2-files-paste' { -not [string]::IsNullOrEmpty((Read-NotepadText $hwnd)) }
      Start-Sleep -Milliseconds 300
      $gotText = Read-NotepadText $hwnd
      $expected = Get-TranscribedSince $logStart
      $cmp = Compare-ExactDictatedText $gotText $expected
      $seqAfter = [WinProofNative]::GetClipboardSequenceNumber()
      $filesRestored = Wait-Until 6000 'pass2-files-restore' {
        if (-not [System.Windows.Forms.Clipboard]::ContainsFileDropList()) { return $false }
        $got = [System.Windows.Forms.Clipboard]::GetFileDropList()
        ($got.Count -eq 2) -and ($got[0] -eq $f1) -and ($got[1] -eq $f2)
      }
      $v = Stop-FocusWatch
      if (-not $arrived -or -not $cmp.Ok) {
        Record-Step 'pass2-clipboard-files-restore' 'FAIL' $cmp.Detail
      } elseif ($seqAfter -eq $seqBefore) {
        Record-Step 'pass2-clipboard-files-restore' 'FAIL' "typed instead of pasted (GetClipboardSequenceNumber unchanged at $seqBefore)"
      } elseif (-not $filesRestored -or $v.Count -gt 0) {
        Record-Step 'pass2-clipboard-files-restore' 'FAIL' "files_restored=$filesRestored focus_violations=$($v.Count)"
      } else {
        Record-Step 'pass2-clipboard-files-restore' 'PASS' "$($cmp.Detail); seq $seqBefore->$seqAfter; file drop list restored; focus held"
      }
    }
  }

  # Pass 3: Type insertion mode (clipboard sequence number must not change)
  if ([string]::IsNullOrWhiteSpace($InsertModePreferenceFile)) {
    Record-Step 'pass3-type-mode' 'NOT DRIVEN' 'Insert-mode preference file not configured'
  } else {
    Stop-Process -Id $script:appProc.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
    Set-Content -Path (Join-Path $appData $InsertModePreferenceFile) -Value '"type"' -NoNewline
    if (Test-Path $script:proofLogPath) { Move-Item $script:proofLogPath (Join-Path $script:proofLogDir 'dictation-proof-paste.log') -Force }
    $script:appProc = Start-Process -FilePath $exe -PassThru
    $restarted = Wait-Until 20000 'pass3-startup' {
      (Test-Path $script:proofLogPath) -and ((Get-Content $script:proofLogPath -Raw -ErrorAction SilentlyContinue) -match 'proof_enabled')
    }
    if (-not $restarted) {
      Record-Step 'pass3-type-mode' 'FAIL' 'App did not restart with type insertion mode'
    } else {
      $hwnd = Start-FreshNotepad
      if ($hwnd -eq [IntPtr]::Zero) {
        Record-Step 'pass3-type-mode' 'NOT DRIVEN' 'Notepad did not become foreground window'
      } else {
        Start-FocusWatch $hwnd 'pass3-type-setup'
        [System.Windows.Forms.Clipboard]::SetText('Untouched clipboard text')
        Start-Sleep -Milliseconds 200
        $seqBefore = [WinProofNative]::GetClipboardSequenceNumber()
        $logStart = (Get-ProofLogLines).Count
        Set-FocusStep 'pass3-type-start'
        [WinProofNative]::PressCtrlAltSpace()
        Start-Sleep -Milliseconds 120
        [WinProofNative]::PressCtrlAltSpace()
        $startedRec = Wait-Until 8000 'pass3-type-record' { (Get-LatestOpenStreamCount) -eq 1 }
        if (-not $startedRec) {
          $v = Stop-FocusWatch
          Record-Step 'pass3-type-mode' 'FAIL' "Recording did not start (open_streams=$(Get-LatestOpenStreamCount), focus_violations=$($v.Count))"
        } else {
          Start-Sleep -Milliseconds 700
          Set-FocusStep 'pass3-type-finish'
          [WinProofNative]::PressCtrlAltSpace()
          $arrived = Wait-Until 10000 'pass3-type-readback' { -not [string]::IsNullOrEmpty((Read-NotepadText $hwnd)) }
          Start-Sleep -Milliseconds 500
          $gotText = Read-NotepadText $hwnd
          $expected = Get-TranscribedSince $logStart
          $cmp = Compare-ExactDictatedText $gotText $expected
          $seqAfter = [WinProofNative]::GetClipboardSequenceNumber()
          $v = Stop-FocusWatch
          if (-not $arrived -or -not $cmp.Ok) {
            Record-Step 'pass3-type-mode' 'FAIL' $cmp.Detail
          } elseif ($seqAfter -ne $seqBefore -or $v.Count -gt 0) {
            Record-Step 'pass3-type-mode' 'FAIL' "seq_before=$seqBefore seq_after=$seqAfter focus_violations=$($v.Count)"
          } else {
            Record-Step 'pass3-type-mode' 'PASS' "$($cmp.Detail); GetClipboardSequenceNumber unchanged ($seqBefore); focus held"
          }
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
$bad = 0
foreach ($r in $script:stepResults) {
  Write-Host ("{0,-10} {1} -- {2}" -f $r.Status, $r.Name, $r.Reason)
  if ($r.Status -ne 'PASS') { $bad++ }
}
if ($bad -gt 0) { exit 1 }
exit 0
