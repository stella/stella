param([string]$Action, [string]$Target, [string]$Label)
$ErrorActionPreference = 'Stop'
if ($env:DESKTOP_RUNNER -ne 'github-hosted' -or $env:GITHUB_REF -ne 'refs/heads/proof/desktop-starts-run') { exit 1 }
if ($Action -eq 'verify') {
    if ((Get-AuthenticodeSignature -LiteralPath $Target).Status -ne 'Valid') { exit 1 }
    exit 0
}
if ($Action -eq 'version') {
    if ((Get-AuthenticodeSignature -LiteralPath $Target).Status -ne 'Valid') { exit 1 }
    $file = (Get-Item -LiteralPath $Target).VersionInfo
    if ("$($file.FileMajorPart).$($file.FileMinorPart).$($file.FileBuildPart)" -ne $Label) { exit 1 }
    exit 0
}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
Add-Type @'
using System.Runtime.InteropServices;
public static class Pointer {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, System.UIntPtr extra);
}
'@
$root = [System.Windows.Automation.AutomationElement]::RootElement
$owned = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$Target)
$deadline = [DateTime]::UtcNow.AddSeconds(20)
while ([DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 400
    foreach ($window in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $owned)) {
        try {
            $bounds = $window.Current.BoundingRectangle
            if ($window.Current.IsOffscreen -or $bounds.Width -lt 180 -or $bounds.Height -lt 100) { continue }
            if ($Action -eq 'window') { exit 0 }
            $buttons = @{}
            $sampleAccount = $false
            $nodes = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
            foreach ($node in $nodes) {
                if ($node.Current.IsOffscreen) { continue }
                $name = $node.Current.Name
                if (!$name) { continue }
                if ($name.Contains('reader@example.com')) { $sampleAccount = $true }
                if ($node.Current.IsEnabled -and $node.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button) {
                    $buttons[$name] = $node
                }
            }
            if ($Action -ne 'click' -or $Label -ne 'Connect' -or !$sampleAccount) { continue }
            $button = $buttons[$Label]
            if (!$button) { continue }
            [void][Pointer]::SetForegroundWindow($window.Current.NativeWindowHandle)
            Start-Sleep -Milliseconds 300
            $point = $button.GetClickablePoint()
            if (![Pointer]::SetCursorPos($point.X, $point.Y)) { continue }
            $hit = [System.Windows.Automation.AutomationElement]::FromPoint($point)
            if (!$button.Equals($hit)) { continue }
            $when = ([DateTime]::UtcNow - [DateTime]::UnixEpoch).TotalSeconds
            [Pointer]::mouse_event(2, 0, 0, 0, 0)
            [Pointer]::mouse_event(4, 0, 0, 0, 0)
            Write-Output $when.ToString('R', [CultureInfo]::InvariantCulture)
            exit 0
        } catch [System.Windows.Automation.ElementNotAvailableException] {
            continue
        }
    }
}
exit 2
