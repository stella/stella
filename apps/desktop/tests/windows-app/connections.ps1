# Lists the connections the app and its web view opened, from the audit
# `install.ps1` turned on, and fails when one reached beyond this computer.
param([Parameter(Mandatory = $true)][string]$Report)
$ErrorActionPreference = 'Stop'
$local = '^(127\.|::1$|0\.0\.0\.0$|::$)'
$events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 5156, 5157 } -ErrorAction Stop)
$connections = @(foreach ($event in $events) {
    $fields = @{}
    foreach ($data in ([xml]$event.ToXml()).Event.EventData.Data) { $fields[$data.Name] = $data.'#text' }
    [pscustomobject]@{
      program = ("$($fields.Application)" -split '\\')[-1]
      # %%14593 is outbound.
      outbound = $fields.Direction -eq '%%14593'
      allowed = $event.Id -eq 5156
      address = $fields.DestAddress
      port = $fields.DestPort
    }
  })
if ($connections.Count -eq 0) { throw 'no connection was recorded, so the audit was not on' }
$programs = 'stella-desktop.exe', 'msedgewebview2.exe'
$app = @($connections | Where-Object { $_.program -in $programs -and $_.outbound })
$summary = @($connections | Where-Object { $_.program -in $programs } |
    Group-Object program, outbound, allowed, address, port |
    ForEach-Object { "$($_.Count)`t$($_.Name)" })
[void](New-Item -ItemType Directory -Force (Split-Path $Report))
Set-Content -LiteralPath $Report -Value $summary
Write-Output "$($connections.Count) connections recorded; the app opened $($app.Count)"
$summary | Write-Output
# Setup signs in to the server on this computer, so an audit that sees the app
# has that connection.
if (@($app | Where-Object { $_.program -eq 'stella-desktop.exe' -and $_.allowed -and $_.port -eq '8443' }).Count -eq 0) {
  throw 'the sign-in to this computer was not recorded, so the audit does not see the app'
}
$beyond = @($app | Where-Object { $_.allowed -and $_.address -notmatch $local })
if ($beyond.Count -gt 0) { throw "the app reached $(($beyond.address | Sort-Object -Unique) -join ', ')" }
