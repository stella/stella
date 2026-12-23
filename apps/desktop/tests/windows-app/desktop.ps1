# What a person at the computer does and sees, for the Windows app check:
# reads one JSON request per line, answers each with one JSON line. It takes
# pictures of the screen, moves the mouse, presses keys, and reads windows,
# the notification area and native menus through UI Automation.
$ErrorActionPreference = 'Stop'
$AppProcess = 'stella-desktop'
# The installer leaves it on the desktop, where a person opens the app.
$Shortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) 'stella desktop.lnk'
Add-Type -AssemblyName System.Drawing, UIAutomationClient, UIAutomationTypes

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class Native {
  [StructLayout(LayoutKind.Sequential)]
  public struct Rect { public int Left, Top, Right, Bottom; }
  public class Window { public string Title, ClassName; public int Left, Top, Right, Bottom, Pid; public long Handle; }
  delegate bool EnumProc(IntPtr window, IntPtr state);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr state);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int length);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder text, int length);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out Rect value, int size);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, int x, int y, uint data, UIntPtr extra);
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, UIntPtr wide, string text, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")] static extern IntPtr AskWindow(IntPtr window, uint message, UIntPtr wide, IntPtr value, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll")] static extern int GetMenuItemCount(IntPtr menu);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetMenuStringW(IntPtr menu, uint item, StringBuilder text, int length, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SystemParametersInfoW(uint action, uint value, out Rect area, uint update);

  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint kind);
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }

  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr window, ref Point point);
  /// Where a window's own content starts on the screen, below its title bar.
  public static Point Client(long window) { var point = new Point(); ClientToScreen((IntPtr)window, ref point); return point; }

  /// The window that gets the keys a person presses, visible or not.
  public static Window Foreground() {
    var window = GetForegroundWindow();
    uint pid; GetWindowThreadProcessId(window, out pid);
    var title = new StringBuilder(256); GetWindowTextW(window, title, 256);
    var name = new StringBuilder(256); GetClassNameW(window, name, 256);
    return new Window { Title = title.ToString(), ClassName = name.ToString(), Pid = (int)pid, Handle = window.ToInt64() };
  }
  public static bool Visible(long window) { return IsWindowVisible((IntPtr)window); }

  /// What an open native menu holds, a separator as an empty text; null when
  /// the menu behind the window no longer exists.
  public static string[] MenuEntries(long window) {
    UIntPtr menu;
    if (AskWindow((IntPtr)window, 0x01E1, UIntPtr.Zero, IntPtr.Zero, 2, 2000, out menu) == IntPtr.Zero) return null;
    var handle = new IntPtr(unchecked((long)menu.ToUInt64()));
    var count = GetMenuItemCount(handle);
    if (count < 0) return null;
    var entries = new string[count];
    for (var item = 0; item < count; item++) {
      var text = new StringBuilder(256);
      GetMenuStringW(handle, (uint)item, text, 256, 0x400);
      entries[item] = text.ToString();
    }
    return entries;
  }

  /// The top-level window a person sees at a place on the screen.
  public static long WindowAt(int x, int y) { return GetAncestor(WindowFromPoint(new Point { X = x, Y = y }), 2).ToInt64(); }

  /// The screen without the taskbar.
  public static Rect WorkArea() { Rect area; SystemParametersInfoW(0x30, 0, out area, 0); return area; }

  /// The visible top-level windows, front to back.
  public static List<Window> Windows() {
    var found = new List<Window>();
    EnumWindows((window, state) => {
      if (!IsWindowVisible(window)) return true;
      int cloaked; DwmGetWindowAttribute(window, 14, out cloaked, 4);
      if (cloaked != 0) return true;
      Rect frame;
      if (DwmGetWindowAttribute(window, 9, out frame, 16) != 0) return true;
      if (frame.Right <= frame.Left || frame.Bottom <= frame.Top) return true;
      uint pid; GetWindowThreadProcessId(window, out pid);
      var title = new StringBuilder(256); GetWindowTextW(window, title, 256);
      var name = new StringBuilder(256); GetClassNameW(window, name, 256);
      found.Add(new Window { Title = title.ToString(), ClassName = name.ToString(), Pid = (int)pid, Handle = window.ToInt64(), Left = frame.Left, Top = frame.Top, Right = frame.Right, Bottom = frame.Bottom });
      return true;
    }, IntPtr.Zero);
    return found;
  }

  public static void Click(int x, int y, bool right) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(80);
    mouse_event(right ? 0x0008u : 0x0002u, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(40);
    mouse_event(right ? 0x0010u : 0x0004u, 0, 0, 0, UIntPtr.Zero);
  }
  public static void Key(byte key, bool down) { keybd_event(key, 0, down ? 0u : 2u, UIntPtr.Zero); }

  /// Tells open windows that a setting such as the colour mode changed.
  public static void SettingChanged(string name) {
    UIntPtr result;
    SendMessageTimeoutW((IntPtr)0xffff, 0x001A, UIntPtr.Zero, name, 2, 2000, out result);
  }
}
'@
[void][Native]::SetProcessDpiAwarenessContext([IntPtr]-4)

$automation = [System.Windows.Automation.AutomationElement]
$descendants = [System.Windows.Automation.TreeScope]::Descendants
$children = [System.Windows.Automation.TreeScope]::Children
$anything = [System.Windows.Automation.Condition]::TrueCondition

$NativeMenu = '#32768'

function Get-AllAppWindows {
  $pids = @(Get-Process -Name $AppProcess -ErrorAction SilentlyContinue | ForEach-Object Id)
  @([Native]::Windows() | Where-Object { $pids -contains $_.Pid })
}

function Get-AppWindows { @(Get-AllAppWindows | Where-Object ClassName -NE $NativeMenu) }

# The app's own menu while it is open.
function Get-AppMenu {
  $window = Get-AllAppWindows | Where-Object ClassName -EQ $NativeMenu | Select-Object -First 1
  if ($null -eq $window) { return $null }
  @{
    entries = [Native]::MenuEntries($window.Handle)
    left = $window.Left
    top = $window.Top
    width = $window.Right - $window.Left
    height = $window.Bottom - $window.Top
  }
}

# Whether nothing lies over the window: its middle and a point inside each
# corner are its own.
function Test-Shown($window) {
  $inset = 24
  $places = @(
    @((($window.Left + $window.Right) / 2), (($window.Top + $window.Bottom) / 2)),
    @(($window.Left + $inset), ($window.Top + $inset)), @(($window.Right - $inset), ($window.Top + $inset)),
    @(($window.Left + $inset), ($window.Bottom - $inset)), @(($window.Right - $inset), ($window.Bottom - $inset)))
  @($places | Where-Object { [Native]::WindowAt([int]$_[0], [int]$_[1]) -ne $window.Handle }).Count -eq 0
}

function Save-Picture([int]$left, [int]$top, [int]$width, [int]$height, [string]$path) {
  $bitmap = [System.Drawing.Bitmap]::new($width, $height)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  try {
    $graphics.CopyFromScreen($left, $top, 0, 0, $bitmap.Size)
    [void](New-Item -ItemType Directory -Force (Split-Path $path))
    $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally { $graphics.Dispose(); $bitmap.Dispose() }
}

function New-ServerCertificate([string]$name) {
  $key = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new("CN=$name", $key, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $names = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
  $names.AddDnsName($name)
  $request.CertificateExtensions.Add($names.Build())
  $usage = [System.Security.Cryptography.OidCollection]::new()
  [void]$usage.Add([System.Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
  $request.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usage, $false))
  $certificate = $request.CreateSelfSigned([DateTimeOffset]::Now.AddDays(-1), [DateTimeOffset]::Now.AddDays(2))
  $trusted = [System.Security.Cryptography.X509Certificates.X509Store]::new('Root', 'LocalMachine')
  $trusted.Open('ReadWrite')
  $trusted.Add([System.Security.Cryptography.X509Certificates.X509Certificate2]::new($certificate.Export('Cert')))
  $trusted.Close()
  @{ certificate = $certificate.ExportCertificatePem(); key = $key.ExportPkcs8PrivateKeyPem() }
}

function Get-ScreenSize {
  $work = [Native]::WorkArea()
  @{
    width = [Native]::GetSystemMetrics(0)
    height = [Native]::GetSystemMetrics(1)
    work = @{ left = $work.Left; top = $work.Top; width = $work.Right - $work.Left; height = $work.Bottom - $work.Top }
  }
}

function Get-Element($element) {
  $current = $element.Current
  $box = $current.BoundingRectangle
  $placed = -not $box.IsEmpty
  @{
    name = $current.Name
    id = $current.AutomationId
    className = $current.ClassName
    type = $current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
    enabled = $current.IsEnabled
    left = $(if ($placed) { [int]$box.Left } else { 0 })
    top = $(if ($placed) { [int]$box.Top } else { 0 })
    width = $(if ($placed) { [int]$box.Width } else { 0 })
    height = $(if ($placed) { [int]$box.Height } else { 0 })
  }
}

# The buttons of a shell window such as the taskbar or the hidden-icons panel.
function Get-ShellButtons([string]$className) {
  $condition = [System.Windows.Automation.PropertyCondition]::new($automation::ClassNameProperty, $className)
  $buttons = [System.Windows.Automation.PropertyCondition]::new($automation::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
  @(foreach ($window in $automation::RootElement.FindAll($children, $condition)) {
      foreach ($button in $window.FindAll($descendants, $buttons)) { Get-Element $button }
    })
}

function Invoke-Request($request) {
  switch ($request.op) {
    'start' { Start-Process -FilePath $Shortcut; return @{} }
    'processes' { return @{ count = @(Get-Process -Name $AppProcess -ErrorAction SilentlyContinue).Count } }
    'stop' {
      # The app and the WebView2 processes it started.
      & taskkill.exe /F /T /IM "$AppProcess.exe" 2>&1 | Out-Null
      return @{}
    }
    'closeBrowser' { & taskkill.exe /F /T /IM msedge.exe 2>&1 | Out-Null; return @{} }
    'clear' {
      # Windows opens its Start menu after the first sign-in; Escape closes
      # it. What the runner has open goes to the taskbar.
      $menus = 'StartMenuExperienceHost', 'SearchHost', 'ShellExperienceHost'
      $deadline = (Get-Date).AddSeconds(10)
      while ((Get-Process -Id ([Native]::Foreground().Pid) -ErrorAction SilentlyContinue).ProcessName -in $menus) {
        if ((Get-Date) -gt $deadline) { throw 'the Start menu stays open' }
        [Native]::Key(0x1B, $true); [Native]::Key(0x1B, $false)
        Start-Sleep -Milliseconds 400
      }
      (New-Object -ComObject Shell.Application).MinimizeAll()
      return @{}
    }
    'screen' { return Get-ScreenSize }
    'windows' {
      $front = [Native]::Foreground()
      return @{ at = [Environment]::TickCount64; front = @{ title = $front.Title; className = $front.ClassName; visible = [Native]::Visible($front.Handle); process = (Get-Process -Id $front.Pid -ErrorAction SilentlyContinue).ProcessName }; windows = @(Get-AppWindows | ForEach-Object {
            $client = [Native]::Client($_.Handle)
            @{ title = $_.Title; className = $_.ClassName; client = @{ left = $client.X; top = $client.Y }; left = $_.Left; top = $_.Top; width = $_.Right - $_.Left; height = $_.Bottom - $_.Top; dpi = [Native]::GetDpiForWindow([IntPtr]$_.Handle); shown = Test-Shown $_; foreground = ([Native]::GetForegroundWindow().ToInt64() -eq $_.Handle) }
          })
      }
    }
    'accountServer' {
      # The server an administrator names for the app, and a certificate for
      # it that only this computer trusts.
      $app = 'HKLM:\SOFTWARE\Policies\stella\Desktop'
      $edge = 'HKLM:\SOFTWARE\Policies\Microsoft\Edge'
      foreach ($key in $app, $edge) { if (-not (Test-Path $key)) { [void](New-Item $key -Force) } }
      Set-ItemProperty $app ServerWebOrigin $request.origin
      Set-ItemProperty $app ServerApiURL $request.origin
      # The browser shows the page at once and hands the answer to the app.
      Set-ItemProperty $edge HideFirstRunExperience 1 -Type DWord
      Set-ItemProperty $edge AutoLaunchProtocolsFromOrigins (ConvertTo-Json -Compress -Depth 4 @(@{ protocol = 'stella'; allowed_origins = @($request.origin) }))
      return New-ServerCertificate ([uri]$request.origin).Host
    }
    'forgetAccount' {
      foreach ($line in (& cmdkey.exe /list)) {
        if ($line -match 'target=(.*stella-desktop.*)$') { [void](& cmdkey.exe "/delete:$($Matches[1].Trim())") }
      }
      return @{}
    }
    'allWindows' { return @{ windows = @([Native]::Windows() | ForEach-Object { @{ title = $_.Title; className = $_.ClassName; left = $_.Left; top = $_.Top; width = $_.Right - $_.Left; height = $_.Bottom - $_.Top; process = (Get-Process -Id $_.Pid -ErrorAction SilentlyContinue).ProcessName } }) } }
    'pictureScreen' {
      $screen = Get-ScreenSize
      Save-Picture 0 0 $screen.width $screen.height $request.path
      return $screen
    }
    'picture' {
      # Only what is on the screen: the rest of a window that runs off it
      # cannot be seen, and the picture says so by its size.
      $screen = Get-ScreenSize
      $left = [Math]::Max(0, $request.left); $top = [Math]::Max(0, $request.top)
      $right = [Math]::Min($screen.width, $request.left + $request.width)
      $bottom = [Math]::Min($screen.height, $request.top + $request.height)
      Save-Picture $left $top ($right - $left) ($bottom - $top) $request.path
      return @{ width = $right - $left; height = $bottom - $top }
    }
    'click' { [Native]::Click($request.x, $request.y, [bool]$request.right); return @{} }
    'keys' {
      foreach ($key in $request.down) { [Native]::Key([byte]$key, $true); Start-Sleep -Milliseconds 40 }
      foreach ($key in $request.up) { [Native]::Key([byte]$key, $false); Start-Sleep -Milliseconds 40 }
      return @{}
    }
    'shellButtons' { return @{ buttons = @(Get-ShellButtons $request.className) } }
    'appMenu' { return @{ menu = Get-AppMenu } }
    'openAppMenu' {
      # A right click, then every change the menu goes through, each with its
      # picture.
      $states = @()
      $last = ''
      $clicked = [Environment]::TickCount64
      [Native]::Click($request.x, $request.y, $true)
      while ([Environment]::TickCount64 - $clicked -lt $request.milliseconds) {
        $menu = Get-AppMenu
        $state = "$(ConvertTo-Json $menu -Compress -Depth 3)"
        if ($state -ne $last) {
          $last = $state
          $states += @{ after = [Environment]::TickCount64 - $clicked; menu = $menu }
          $screen = Get-ScreenSize
          Save-Picture 0 0 $screen.width $screen.height "$($request.path)-$($states.Count).png"
        }
        Start-Sleep -Milliseconds 30
      }
      return @{ states = $states }
    }
    'colorMode' {
      $personalize = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'
      $light = [int]($request.mode -eq 'light')
      if (-not (Test-Path $personalize)) { [void](New-Item $personalize -Force) }
      Set-ItemProperty $personalize AppsUseLightTheme $light -Type DWord
      Set-ItemProperty $personalize SystemUsesLightTheme $light -Type DWord
      [Native]::SettingChanged('ImmersiveColorSet')
      return @{}
    }
    default { throw "unknown request: $($request.op)" }
  }
}

[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::Out.WriteLine('{"ready":true}')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line.Trim() -eq '') { continue }
  try {
    $answer = @{ ok = $true; value = Invoke-Request ($line | ConvertFrom-Json) }
  } catch {
    $answer = @{ ok = $false; error = "$_" }
  }
  [Console]::Out.WriteLine(($answer | ConvertTo-Json -Compress -Depth 6))
}
