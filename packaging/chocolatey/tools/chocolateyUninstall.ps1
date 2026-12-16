$ErrorActionPreference = 'Stop'
$toolsDir = Split-Path -Parent $MyInvocation.MyCommand.Definition

# Unregisters tabdeputy from the browsers and removes its copy. Not run on an
# upgrade, whose install registers the new version over the old one.
$exe = Join-Path $toolsDir 'tabdeputy-{{version}}-x86_64-pc-windows-msvc\tabdeputy.exe'
& $exe uninstall
if ($LASTEXITCODE -ne 0) { throw "tabdeputy uninstall failed ($LASTEXITCODE)" }
