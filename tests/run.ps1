param([string]$Python = 'python', [switch]$Offline, [switch]$Screenshot)
$ErrorActionPreference = 'Stop'
$previous = $env:ATLAS_TEST_COLLECTION
Push-Location -LiteralPath "$PSScriptRoot/.."
try {
    $base = [IO.Path]::GetTempPath()
    $scratch = Join-Path $base ('atlas-test-' + [guid]::NewGuid())
    $env:ATLAS_TEST_COLLECTION = Join-Path $scratch 'collection'
    & $Python examples/create_collection.py $env:ATLAS_TEST_COLLECTION
    if ($LASTEXITCODE) { throw 'Example generation failed' }
    .\build.ps1 -Test -BuildOnly -Offline:$Offline
    if ($LASTEXITCODE) { throw 'Build or Rust tests failed' }

    $exe = 'target/release/atlas-viewer.exe'
    $options = @('--collection', $env:ATLAS_TEST_COLLECTION, '--cache', (Join-Path $scratch 'cache'))
    & $exe @options --check | Out-Host
    if ($LASTEXITCODE) { throw 'Collection check failed' }
    & $exe @options --benchmark | Out-Host
    if ($LASTEXITCODE) { throw 'Parcel benchmark failed' }
    $archive = Join-Path $scratch 'example.zip'
    & $exe @options --export $archive | Out-Host
    if ($LASTEXITCODE) { throw 'Export failed' }
    & $Python -c @'
import sys, zipfile
from pathlib import Path
root = Path(sys.argv[1])
with zipfile.ZipFile(sys.argv[2]) as z:
    assert len(z.namelist()) == 2
    assert z.read('Documents/Survey/001.pdf') == (root / 'source_pdfs/received/Example/Plot_001.pdf').read_bytes()
    assert z.read('Maps/001.png') == (root / 'maps_archive/maps/example-grid.png').read_bytes()
print('Archive matches the original PDF and map.')
'@ $env:ATLAS_TEST_COLLECTION $archive
    if ($LASTEXITCODE) { throw 'Archive verification failed' }
    $nodeArgs = @('tests/desktop.mjs')
    if ($Screenshot) { $nodeArgs += '--screenshot' }
    & node @nodeArgs
    if ($LASTEXITCODE) { throw 'Desktop checks failed' }
    $map = Join-Path $env:ATLAS_TEST_COLLECTION 'maps_archive/maps/example-grid.png'
    [IO.File]::AppendAllText($map, 'changed')
    $rejected = Join-Path $scratch 'rejected.zip'
    $failure = & $exe @options --export $rejected 2>&1 | Out-String
    if (!$LASTEXITCODE -or (Test-Path -LiteralPath $rejected) -or
        $failure -notmatch 'differs from its verified catalog copy|hash mismatch') {
        throw "Expected rejection of modified map. $failure"
    }
    Write-Host 'Altered map rejected without publishing an archive.'
} finally {
    $env:ATLAS_TEST_COLLECTION = $previous
    Pop-Location
    if ($scratch -and (Test-Path -LiteralPath $scratch)) {
        $resolved = (Resolve-Path -LiteralPath $scratch).Path
        if ($resolved -eq [IO.Path]::GetFullPath($scratch) -and
            (Split-Path $resolved -Parent) -eq [IO.Path]::GetFullPath($base).TrimEnd('\') -and
            (Split-Path $resolved -Leaf) -match '^atlas-test-[a-f0-9-]{36}$') {
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
}
