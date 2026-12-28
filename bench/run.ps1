param([ValidateRange(1,2147483647)][int]$Seconds = 10)
$ErrorActionPreference = 'Stop'
Push-Location "$PSScriptRoot/.."
try {
    if (!$env:VCToolsInstallDir -or $env:VSCMD_ARG_TGT_ARCH -ne 'x64') {
        $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
        $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if (!$vs) { throw 'No Visual Studio x64 toolchain found' }
        $vcvars = Join-Path $vs 'VC/Auxiliary/Build/vcvars64.bat'
        $sdk = & cmd /d /c ('call "' + $vcvars + '" >nul && set')
        if ($LASTEXITCODE) { throw 'vcvars64.bat failed' }
        foreach ($line in $sdk) {
            if ($line -match '^([^=]+)=(.*)$') {
                [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
            }
        }
    }
    $clang = (Get-Command clang-cl -ErrorAction SilentlyContinue).Source
    if (!$clang) {
        $clang = @('D:/Program Files/LLVM/bin/clang-cl.exe','C:/Program Files/LLVM/bin/clang-cl.exe') |
            Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    }
    if (!$clang) { throw 'clang-cl not found' }
    $embedded = Get-Item sd88me_route/build/generated/firmware.inl -ErrorAction SilentlyContinue
    if (!(Test-Path sd88me_route/.upstream/sources.cmake) -or !$embedded -or
        $embedded.LastWriteTimeUtc -lt (Get-Item firmware/snow_command_stream_be.bin).LastWriteTimeUtc) {
        $python = Join-Path $env:USERPROFILE 'AppData/Local/Programs/Python/Python312/python.exe'
        if (!(Test-Path $python)) {
            $python = if (Get-Command py -ErrorAction SilentlyContinue) { 'py' } else { 'python' }
        }
        & $python -c "import sys; sys.path.insert(0, 'sd88me_route'); import generate; generate.prepare(); generate.embed(generate.DEFAULT_FIRMWARE)"
        if ($LASTEXITCODE) { throw 'Cannot prepare DSP56300 sources or firmware' }
    }
    cmake -S bench -B bench/build -G Ninja -DCMAKE_BUILD_TYPE=Release "-DCMAKE_C_COMPILER=$clang" "-DCMAKE_CXX_COMPILER=$clang" `
        "-DSNOW_NATIVE_PACKAGE=$((Resolve-Path engine).ProviderPath)"
    if ($LASTEXITCODE) { throw 'Configure failed' }
    cmake --build bench/build --parallel 16
    if ($LASTEXITCODE) { throw 'Build failed' }
    node bench/bench.mjs $Seconds
    if ($LASTEXITCODE) { throw 'Benchmark failed' }
} finally {
    Pop-Location
}
