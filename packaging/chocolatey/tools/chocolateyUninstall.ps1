$ErrorActionPreference = 'Stop'
$toolsDir = Split-Path -Parent $MyInvocation.MyCommand.Definition

# Unregisters tabhand from the browsers and removes its copy. Not run on an
# upgrade, whose install registers the new version over the old one.
$exe = Join-Path $toolsDir 'tabhand-{{version}}-x86_64-pc-windows-msvc\tabhand.exe'
& $exe uninstall
if ($LASTEXITCODE -ne 0) { throw "tabhand uninstall failed ($LASTEXITCODE)" }
