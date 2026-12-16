# Builds the Chocolatey package for a release from packaging/chocolatey,
# filling in the version, the Windows zip's URL and its SHA-256. The URL is
# the release's unless -Url gives another, such as the local zip's file: URL
# to test a build that is not released.
#
#   pwsh scripts/pack-chocolatey.ps1 -Version 0.2.26 -Zip dist/tabdeputy-0.2.26-x86_64-pc-windows-msvc.zip -Out out
param(
  [Parameter(Mandatory)] [string] $Version,
  [Parameter(Mandatory)] [string] $Zip,
  [string] $Out = 'out',
  [string] $Url
)
$ErrorActionPreference = 'Stop'
$checksum = (Get-FileHash $Zip -Algorithm SHA256).Hash.ToLowerInvariant()
if (-not $Url) {
  $Url = "https://github.com/zompinc/tabdeputy/releases/download/v$Version/$(Split-Path -Leaf $Zip)"
}
$work = Join-Path ([IO.Path]::GetTempPath()) "tabdeputy-choco-$Version"
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
Copy-Item -Recurse (Join-Path $PSScriptRoot '..\packaging\chocolatey') $work
Get-ChildItem $work -Recurse -File | ForEach-Object {
  $text = [IO.File]::ReadAllText($_.FullName)
  $text = $text.Replace('{{version}}', $Version).Replace('{{checksum}}', $checksum).Replace('{{url}}', $Url)
  [IO.File]::WriteAllText($_.FullName, $text)
}
New-Item -ItemType Directory -Force $Out | Out-Null
choco pack (Join-Path $work 'tabdeputy.nuspec') --outputdirectory $Out
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Remove-Item -Recurse -Force $work
