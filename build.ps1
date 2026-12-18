param([switch]$Test, [switch]$Offline, [switch]$BuildOnly)
$ErrorActionPreference = 'Stop'
$savedEnvironment = @{}
foreach ($name in 'CARGO_HOME','RUSTUP_HOME','PATH','CC_x86_64_pc_windows_gnu','AR_x86_64_pc_windows_gnu','CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER','CARGO_ENCODED_RUSTFLAGS') {
    $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
Push-Location -LiteralPath $PSScriptRoot
try {
    $cargo = 'cargo'
    $local = Join-Path $PSScriptRoot '.build-tools'
    if ($env:ATLAS_BUILD_TOOLS) { $local = (Resolve-Path -LiteralPath $env:ATLAS_BUILD_TOOLS).Path }
    if (Test-Path -LiteralPath "$local/cargo/bin/cargo.exe") {
        $env:CARGO_HOME = "$local/cargo"
        $env:RUSTUP_HOME = "$local/rustup"
        $cargo = "$local/cargo/bin/cargo.exe"
        $compiler = Get-ChildItem -LiteralPath $local -Directory -Filter 'llvm-mingw-*' | Select-Object -First 1
        if ($compiler) {
            $bin = Join-Path $compiler.FullName 'bin'
            $env:PATH = "$bin;$env:PATH"
            $env:CC_x86_64_pc_windows_gnu = "$bin/x86_64-w64-mingw32-clang.exe"
            $env:AR_x86_64_pc_windows_gnu = "$bin/llvm-ar.exe"
            $sysroot = (& "$local/cargo/bin/rustc.exe" --print sysroot).Trim()
            $gnuLibs = Join-Path $sysroot 'lib/rustlib/x86_64-pc-windows-gnu/lib/self-contained'
            $gccRuntime = Join-Path $local 'gcc-runtime'
            $null = New-Item -Path $gccRuntime -ItemType Directory -Force
            foreach ($archive in 'libgcc.a', 'libgcc_eh.a') {
                Copy-Item -LiteralPath (Join-Path $gnuLibs $archive) -Destination $gccRuntime -Force
            }
            $env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = "$bin/x86_64-w64-mingw32-clang.exe"
            $env:CARGO_ENCODED_RUSTFLAGS = @('-L', "native=$gccRuntime") -join [char]31
        }
    }
    $flags = @('--release', '--locked')
    if ($Offline) { $flags += '--offline' }
    if ($Test) {
        & $cargo test @flags
        if ($LASTEXITCODE) { exit $LASTEXITCODE }
        if ($env:ATLAS_TEST_COLLECTION) {
            & $cargo test @flags -- --ignored --exact parcel_review::tests::manual_queue_round_trip
            if ($LASTEXITCODE) { exit $LASTEXITCODE }
        }
    }
    & $cargo build @flags
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    $loader = Get-ChildItem -LiteralPath 'target/release/build' -Recurse -Filter 'WebView2Loader.dll' |
        Where-Object { $_.Directory.Name -eq 'x64' } | Select-Object -First 1
    if ($loader) {
        Copy-Item -LiteralPath $loader.FullName -Destination 'target/release/WebView2Loader.dll' -Force
        if (!$BuildOnly -and (!(Test-Path -LiteralPath 'WebView2Loader.dll') -or
            (Get-FileHash -LiteralPath $loader.FullName).Hash -ne (Get-FileHash -LiteralPath 'WebView2Loader.dll').Hash)) {
            Copy-Item -LiteralPath $loader.FullName -Destination 'WebView2Loader.dll' -Force
        }
    }
    if (!$BuildOnly) {
        Copy-Item -LiteralPath 'target/release/atlas-viewer.exe' -Destination 'Atlas Viewer.exe' -Force
    }
} finally {
    foreach ($name in $savedEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name], 'Process')
    }
    Pop-Location
}
