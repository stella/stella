# The Vulkan loader comes with the graphics driver, not with Windows: imported
# at load time, a computer without one could not start stella at all. The
# desktop executable must delay-load it (apps/desktop/src-tauri/build.rs).
param(
  [Parameter(Mandatory = $true)][string]$Executable
)
$ErrorActionPreference = 'Stop'
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products '*' -property installationPath
$dumpbin = Get-ChildItem (Join-Path $vs 'VC\Tools\MSVC') -Recurse -Filter dumpbin.exe |
  Where-Object { $_.FullName -match '\\bin\\Hostx64\\x64\\' } |
  Select-Object -First 1
if (-not $dumpbin) { throw "dumpbin.exe not found under $vs" }
$imports = (& $dumpbin.FullName /dependents $Executable) -join "`n"
if ($LASTEXITCODE -ne 0) { throw "dumpbin could not read $Executable" }
$parts = $imports -split 'delay load dependencies'
if ($parts[0] -match 'vulkan-1\.dll') {
  throw "$Executable imports vulkan-1.dll at load time instead of delay-loading it"
}
if ($parts.Count -lt 2 -or $parts[1] -notmatch 'vulkan-1\.dll') {
  throw "$Executable does not delay-load vulkan-1.dll: the speech engine was built without Vulkan"
}
Write-Output "$Executable delay-loads vulkan-1.dll"
