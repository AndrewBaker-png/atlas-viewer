$ErrorActionPreference = 'Stop'
Set-Location "$PSScriptRoot/.."
if (!(Test-Path target/stage/runtime/tessdata/eng.traineddata)) { throw 'Run prepare.ps1 first' }
Copy-Item target/release/atlas-viewer.exe 'target/stage/Atlas Viewer.exe' -Force
Copy-Item WebView2Loader.dll, LICENSE, README.md target/stage -Force
$metadata = cargo metadata --locked --offline --format-version 1 --filter-platform x86_64-pc-windows-msvc | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Unable to enumerate Rust dependency notices' }
foreach ($pkg in $metadata.packages | Where-Object source) {
    $notices = Get-ChildItem (Split-Path $pkg.manifest_path) -File |
        Where-Object Name -Match '^(LICENSE|LICENCE|COPYING|NOTICE|UNLICENSE)'
    if ($notices) {
        $dest = New-Item -ItemType Directory "target/stage/licenses/$($pkg.name)-$($pkg.version)" -Force
        $notices | Copy-Item -Destination $dest.FullName -Force
    }
}
& target/inno/tools/ISCC.exe /Q installer/setup.iss
if ($LASTEXITCODE) { throw 'Installer compilation failed' }
