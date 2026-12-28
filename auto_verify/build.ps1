param(
    [ValidateRange(1,64)][int]$Jobs = 16,
    [switch]$Published,
    [switch]$StateDiff,
    [switch]$Test
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$build = Join-Path $PSScriptRoot 'build'
$engine = ''
if ($Published) {
    $build = Join-Path $PSScriptRoot 'build-published'
    $engine = Join-Path $root 'engine'
    foreach ($file in 'native/lib/cmake/devirus/devirusConfig.cmake','native/lib/virus_abi.lib','boot.c','virus_abi.c') {
        if (!(Test-Path -LiteralPath (Join-Path $engine $file))) {
            throw "Missing engine/$file. Publish the engine first or omit -Published."
        }
    }
}

Push-Location -LiteralPath $root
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
                [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
            }
        }
    }
    $clang = (Get-Command clang-cl.exe -ErrorAction SilentlyContinue).Source
    if (!$clang) {
        $clang = @('D:/Program Files/LLVM/bin/clang-cl.exe','C:/Program Files/LLVM/bin/clang-cl.exe') |
            Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    }
    if (!$clang) { throw 'clang-cl not found' }
    if (!(Test-Path sd88me_route/dsp56300/source/asmjit/CMakeLists.txt)) {
        throw 'Missing DSP56300 or AsmJit checkout. See StandardBench.md.'
    }
    if (!(Test-Path sd88me_route/.upstream/sources.cmake)) {
        $python = Join-Path $env:USERPROFILE 'AppData/Local/Programs/Python/Python312/python.exe'
        if (!(Test-Path $python)) {
            $python = if (Get-Command py -ErrorAction SilentlyContinue) { 'py' } else { 'python' }
        }
        & $python -c "import sys; sys.path.insert(0, 'sd88me_route'); import generate; generate.prepare()"
        if ($LASTEXITCODE) { throw 'DSP56300 source preparation failed' }
    }

    # Ninja tracks generator inputs. Avoid regenerating all AOT sources on every build.
    $cache = Join-Path $build 'CMakeCache.txt'
    $settings = @()
    if (Test-Path -LiteralPath $cache) { $settings = Get-Content -LiteralPath $cache }
    if (!(Test-Path -LiteralPath (Join-Path $build 'build.ninja')) -or
        $settings -notcontains "SNOW_ENGINE:PATH=$($engine.Replace('\','/'))" -or
        $settings -notcontains 'CMAKE_BUILD_TYPE:STRING=Release' -or
        $settings -notcontains 'BUILD_TESTING:BOOL=ON' -or
        ($Published -and $settings -notcontains 'SNOW_PC_HIT_TEST:BOOL=OFF')) {
        $profileOptions = @()
        if ($Published) { $profileOptions += '-DSNOW_PC_HIT_TEST:BOOL=OFF' }
        cmake -S $PSScriptRoot -B $build -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING:BOOL=ON `
            "-DSNOW_ENGINE:PATH=$engine" "-DCMAKE_C_COMPILER=$clang" "-DCMAKE_CXX_COMPILER=$clang" @profileOptions
        if ($LASTEXITCODE) { throw 'auto_verify configure failed' }
    }
    $targets = @('auto_verify')
    if (!$Published -and (Select-String -LiteralPath $cache -Pattern '^SNOW_PC_HIT_TEST:BOOL=ON$' -Quiet)) {
        $targets += 'auto_train'
    }
    if ($StateDiff) { $targets += 'state_diff' }
    cmake --build $build --parallel $Jobs --target $targets
    if ($LASTEXITCODE) { throw 'auto_verify build failed' }
    if ($Test) {
        ctest --test-dir $build --output-on-failure --no-tests=error
        if ($LASTEXITCODE) { throw 'auto_verify tests failed' }
    }
    Write-Host "Built $build\auto_verify.exe"
    if ($targets -contains 'auto_train') { Write-Host "Built $build\auto_train.exe" }
} finally {
    Pop-Location
}
