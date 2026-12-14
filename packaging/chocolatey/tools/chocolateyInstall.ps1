$ErrorActionPreference = 'Stop'
$toolsDir = Split-Path -Parent $MyInvocation.MyCommand.Definition

Install-ChocolateyZipPackage -PackageName $env:ChocolateyPackageName `
  -Url64bit 'https://github.com/zompinc/tabhand/releases/download/v{{version}}/tabhand-{{version}}-x86_64-pc-windows-msvc.zip' `
  -Checksum64 '{{checksum}}' -ChecksumType64 'sha256' `
  -UnzipLocation $toolsDir

# Copies tabhand into the user's data folder and registers it with every
# browser, as a manual install does, and records that Chocolatey updates it.
$exe = Join-Path $toolsDir 'tabhand-{{version}}-x86_64-pc-windows-msvc\tabhand.exe'
& $exe install --managed-by chocolatey
if ($LASTEXITCODE -ne 0) { throw "tabhand install failed ($LASTEXITCODE)" }
