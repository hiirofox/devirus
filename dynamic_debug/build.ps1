[CmdletBinding()]
param(
    [ValidateRange(1, 64)][int]$Jobs = 16,
    [string]$Engine,
    [ValidatePattern('^(?:0x)?[0-9a-fA-F]{1,6}(?:,(?:0x)?[0-9a-fA-F]{1,6})*$')]
    [string]$WatchPcs,
    [switch]$Test
)
$ErrorActionPreference = 'Stop'
$build = Join-Path $PSScriptRoot 'build'
if (!$Engine) {
    $Engine = Join-Path $build 'gen'
    $generator = Join-Path $PSScriptRoot '../EngineGenerator'
    node (Join-Path $generator 'generate.mjs') reference $Engine
    if ($LASTEXITCODE) { throw 'Reference generation failed' }
    node (Join-Path $generator 'split/split.mjs') (Join-Path $Engine 'snow.c') $Engine 16
    if ($LASTEXITCODE) { throw 'Reference split failed' }
}
$enginePath = (Resolve-Path -LiteralPath $Engine).ProviderPath
foreach ($file in 'sources.cmake', 'cfg.json', 'boot.c', 'virus_abi.c') {
    if (!(Test-Path -LiteralPath (Join-Path $enginePath $file) -PathType Leaf)) {
        throw "Missing $enginePath/$file. Generate the engine first or use -Engine with a split source directory."
    }
}

# Load the x64 SDK and compiler paths for Ninja launched from plain PowerShell.
$previous = @{}
try {
    if (!$env:VCToolsInstallDir -or $env:VSCMD_ARG_TGT_ARCH -ne 'x64') {
        $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
        $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if (!$vs) { throw 'Visual Studio x64 C++ tools not found' }
        $vcvars = Join-Path $vs 'VC/Auxiliary/Build/vcvars64.bat'
        $sdk = & cmd.exe /d /c ('call "' + $vcvars + '" >nul && set')
        if ($LASTEXITCODE) { throw 'vcvars64.bat failed' }
        foreach ($line in $sdk) {
            if ($line -match '^([^=]+)=(.*)$') {
                $name = $Matches[1]
                $old = [Environment]::GetEnvironmentVariable($name, 'Process')
                if ($old -cne $Matches[2]) {
                    $previous[$name] = $old
                    [Environment]::SetEnvironmentVariable($name, $Matches[2], 'Process')
                }
            }
        }
    }
    $clang = (Get-Command clang-cl.exe -ErrorAction SilentlyContinue).Source
    if (!$clang) {
        $clang = @('D:/Program Files/LLVM/bin/clang-cl.exe', 'C:/Program Files/LLVM/bin/clang-cl.exe') |
            Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    }
    if (!$clang) { throw 'clang-cl not found' }

    # Reconfigure to discover new recordings and reset any previous probe override.
    $watch = if ($WatchPcs) { "-DSNOW_WATCH_PCS:STRING=$WatchPcs" } else { '-USNOW_WATCH_PCS' }
    Write-Host "Engine sources: $enginePath"
    cmake -S $PSScriptRoot -B $build -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING:BOOL=ON `
        "-DCMAKE_C_COMPILER=$clang" "-DSNOW_ENGINE:PATH=$enginePath" $watch
    if ($LASTEXITCODE) { throw 'dynamic_debug configure failed' }
    cmake --build $build --parallel $Jobs --target dynamic_debug
    if ($LASTEXITCODE) { throw 'dynamic_debug build failed' }
    if ($Test) {
        $parallel = [Math]::Min($Jobs, 8)
        ctest --test-dir $build -j $parallel --output-on-failure --no-tests=error
        if ($LASTEXITCODE) { throw 'dynamic_debug regression tests failed' }
    }
    Write-Host "Built $(Join-Path $build 'dynamic_debug.exe')"
} finally {
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}
