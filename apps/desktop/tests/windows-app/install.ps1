# Installs the desktop app the way a person gets it, on a computer that keeps
# it off the network: updates off by managed policy, and every connection the
# app opens beyond this computer blocked and recorded.
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $true)][int]$DebuggingPort
)
$ErrorActionPreference = 'Stop'
$app = Join-Path $env:LOCALAPPDATA 'stella desktop\stella-desktop.exe'

function Set-MachinePolicy([string]$key, [string]$name, $value, [string]$type) {
  if (-not (Test-Path $key)) { [void](New-Item $key -Force) }
  [void](New-ItemProperty $key -Name $name -Value $value -PropertyType $type -Force)
}

function Block-Outbound([string]$program, [string]$rule) {
  [void](New-NetFirewallRule -DisplayName $rule -Direction Outbound -Program $program -Action Block -Profile Any)
}

function Test-Reachable {
  $probe = '$c = [Net.Sockets.TcpClient]::new(); try { if ($c.ConnectAsync("github.com", 443).Wait(5000) -and $c.Connected) { exit 0 } } catch {}; exit 9'
  & (Get-Process -Id $PID).Path -NoProfile -Command $probe
  $LASTEXITCODE -eq 0
}

# The firewall has to act on a rule before the app is trusted to one: the
# same kind of rule, on this shell, must stop a connection that works without
# it.
Set-NetFirewallProfile -All -Enabled True -DefaultOutboundAction Allow
if (-not (Test-Reachable)) { throw 'the network is not reachable, so blocking it proves nothing' }
$control = 'stella check: control'
Block-Outbound (Get-Process -Id $PID).Path $control
$blocked = -not (Test-Reachable)
Remove-NetFirewallRule -DisplayName $control
if (-not $blocked) { throw 'the firewall does not enforce outbound rules here' }
if (-not (Test-Reachable)) { throw 'the network did not come back after the control rule' }

# The app's own process, and the WebView2 processes that show its pages.
$webView = @(Get-ChildItem "${env:ProgramFiles(x86)}\Microsoft\EdgeWebView\Application" -Recurse -Filter msedgewebview2.exe | ForEach-Object FullName)
if ($webView.Count -eq 0) { throw 'WebView2 is not installed' }
foreach ($program in @($app) + $webView) { Block-Outbound $program 'stella check: app' }
# Security events 5156 and 5157 name each connection's program and address.
& auditpol.exe /set '/subcategory:{0CCE9226-69AE-11D9-BED3-505054503030}' /success:enable /failure:enable
if ($LASTEXITCODE -ne 0) { throw 'connection auditing could not be turned on' }

Set-MachinePolicy 'HKLM:\SOFTWARE\Policies\stella\Desktop' 'DisableUpdates' 1 'DWord'
# WebView2 takes these arguments from machine policy for an app with full
# rights too, which is how a runner starts it.
Set-MachinePolicy 'HKLM:\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments' 'stella-desktop.exe' "--remote-debugging-port=$DebuggingPort" 'String'

$setup = Start-Process -FilePath $Installer -ArgumentList '/S' -Wait -PassThru
if ($setup.ExitCode -ne 0) { throw "the installer ended with $($setup.ExitCode)" }
if (-not (Test-Path -LiteralPath $app)) { throw "the installer left no $app" }

$os = Get-CimInstance Win32_OperatingSystem
Write-Output "installed on $($os.Caption) $($os.Version) $env:PROCESSOR_ARCHITECTURE"
