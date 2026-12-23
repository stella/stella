# Ends Windows' own first sign-in screens, so the desktop is the one a person
# works on: a fresh runner still shows them over every window.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Shell {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowW(string className, string title);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  public static bool Shows(string className) { var window = FindWindowW(className, null); return window != IntPtr.Zero && IsWindowVisible(window); }
}
'@
$signIn = 'Shell_OOBEProxy'
$taskbar = 'Shell_TrayWnd'

$policy = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE'
if (-not (Test-Path $policy)) { [void](New-Item $policy -Force) }
[void](New-ItemProperty $policy -Name DisablePrivacyExperience -Value 1 -PropertyType DWord -Force)
# The runner asks for the Windows Subsystem for Linux twice a minute. It is not
# installed, so Windows answers each time with a console window that takes the
# keyboard; a program without a window answers instead.
$console = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options\wsl.exe'
if (-not (Test-Path $console)) { [void](New-Item $console -Force) }
Set-ItemProperty $console Debugger "$env:SystemRoot\System32\systray.exe"
Get-Process wsl -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

Write-Output "sign-in screens before: $([Shell]::Shows($signIn))"

Get-Process WWAHost, UserOOBEBroker, WebExperienceHostApp, CloudExperienceHostBroker, SystemPropertiesPerformance -ErrorAction SilentlyContinue |
  ForEach-Object { Write-Output "ending $($_.ProcessName)"; Stop-Process -InputObject $_ -Force -ErrorAction SilentlyContinue }
# Windows starts the shell again by itself, now with the policy.
Stop-Process -Name explorer -Force -ErrorAction SilentlyContinue
$deadline = (Get-Date).AddSeconds(60)
do {
  Start-Sleep -Seconds 1
  $ready = [Shell]::Shows($taskbar) -and -not [Shell]::Shows($signIn)
} until ($ready -or (Get-Date) -gt $deadline)
if (-not $ready) {
  Get-Process | Where-Object SessionId -EQ (Get-Process -Id $PID).SessionId | Sort-Object ProcessName | Format-Table ProcessName, Id, MainWindowTitle | Out-String | Write-Output
  throw "the desktop did not appear (taskbar $([Shell]::Shows($taskbar)), sign-in screens $([Shell]::Shows($signIn)))"
}
Write-Output 'the desktop is up'
