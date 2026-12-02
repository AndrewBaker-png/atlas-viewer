$ErrorActionPreference = 'Stop'
Set-Location "$PSScriptRoot/.."
$stage = 'target/stage'
if (Test-Path $stage) { throw "Use a clean target/stage directory." }
New-Item -ItemType Directory "$stage/runtime/tessdata", target/packages -Force | Out-Null
foreach ($pkg in Get-Content "$PSScriptRoot/packages.json" -Raw | ConvertFrom-Json) {
    $file = "target/packages/$($pkg.name).zip"
    if (!(Test-Path $file)) { Invoke-WebRequest $pkg.url -OutFile $file }
    if ((Get-FileHash $file).Hash -ne $pkg.sha256) { throw "Invalid hash for $file" }
    switch ($pkg.name) {
        'inno' { Expand-Archive $file target/inno -Force }
        'english' { Copy-Item $file "$stage/runtime/tessdata/eng.traineddata" }
        'license' { Copy-Item $file "$stage/runtime/tessdata/LICENSE.txt" }
        default { Expand-Archive $file "$stage/runtime" -Force }
    }
}
& "$stage/runtime/python.exe" -IB -c "import pypdfium2, PIL.Image, tesserocr; print(tesserocr.tesseract_version())"
if ($LASTEXITCODE) { throw 'Incomplete OCR runtime' }
