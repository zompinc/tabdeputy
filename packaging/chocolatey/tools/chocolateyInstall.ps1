$ErrorActionPreference = 'Stop'
$toolsDir = Split-Path -Parent $MyInvocation.MyCommand.Definition

Install-ChocolateyZipPackage -PackageName $env:ChocolateyPackageName `
  -Url64bit '{{url}}' `
  -Checksum64 '{{checksum}}' -ChecksumType64 'sha256' `
  -UnzipLocation $toolsDir

# Copies tabdeputy into the user's data folder and registers it with every
# browser, as a manual install does, and records that Chocolatey updates it.
$exe = Join-Path $toolsDir 'tabdeputy-{{version}}-x86_64-pc-windows-msvc\tabdeputy.exe'
& $exe install --managed-by chocolatey
if ($LASTEXITCODE -ne 0) { throw "tabdeputy install failed ($LASTEXITCODE)" }
