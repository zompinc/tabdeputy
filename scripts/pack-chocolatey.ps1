# Builds the Chocolatey package for a release from packaging/chocolatey,
# filling in the version and the Windows zip's SHA-256.
#
#   pwsh scripts/pack-chocolatey.ps1 -Version 0.2.26 -Zip dist/tabhand-0.2.26-x86_64-pc-windows-msvc.zip -Out out
param(
  [Parameter(Mandatory)] [string] $Version,
  [Parameter(Mandatory)] [string] $Zip,
  [string] $Out = 'out'
)
$ErrorActionPreference = 'Stop'
$checksum = (Get-FileHash $Zip -Algorithm SHA256).Hash.ToLowerInvariant()
$work = Join-Path ([IO.Path]::GetTempPath()) "tabhand-choco-$Version"
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
Copy-Item -Recurse (Join-Path $PSScriptRoot '..\packaging\chocolatey') $work
Get-ChildItem $work -Recurse -File | ForEach-Object {
  $text = [IO.File]::ReadAllText($_.FullName)
  $text = $text.Replace('{{version}}', $Version).Replace('{{checksum}}', $checksum)
  [IO.File]::WriteAllText($_.FullName, $text)
}
New-Item -ItemType Directory -Force $Out | Out-Null
choco pack (Join-Path $work 'tabhand.nuspec') --outputdirectory $Out
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Remove-Item -Recurse -Force $work
