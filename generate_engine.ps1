
param(
    [string]$Output = 'EngineGenerator/work/engine-monolithic',
    [ValidateRange(1, 64)][int]$Jobs = 20,
    [string]$Clang,
    [string]$SmcProfile
)

$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    $package = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Output)
    if (!$SmcProfile) { $SmcProfile = 'EngineGenerator/work/smc-profile.json' }
    $env:SNOW_SMC_PROFILE = (Resolve-Path -LiteralPath $SmcProfile).ProviderPath

    if ($env:VSCMD_ARG_TGT_ARCH -ne 'x64' -or !(Get-Command rc.exe -ErrorAction SilentlyContinue)) {
        $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
        $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if ($LASTEXITCODE -or !$vs) { throw 'Visual Studio x64 C++ tools not found' }
        $vcvars = Join-Path $vs 'VC/Auxiliary/Build/vcvars64.bat'
        $sdk = & cmd.exe /d /c ('call "' + $vcvars + '" >nul && set')
        if ($LASTEXITCODE) { throw 'vcvars64.bat failed' }
        foreach ($line in $sdk) {
            if ($line -match '^([^=]+)=(.*)$') {
                [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
            }
        }
    }

    $rc = (Get-Command rc.exe -ErrorAction SilentlyContinue).Source
    if (!$rc) { throw 'Windows SDK resource compiler rc.exe not found' }

    if (!$Clang) { $Clang = (Get-Command clang.exe -ErrorAction SilentlyContinue).Source }
    if (!$Clang) {
        $Clang = @('D:/Program Files/LLVM/bin/clang.exe', 'C:/Program Files/LLVM/bin/clang.exe') |
            Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    }
    if (!$Clang) { throw 'clang.exe not found. Specify -Clang with its path.' }

    $rc = (Resolve-Path -LiteralPath $rc).ProviderPath -replace '\\+', '/'
    $Clang = (Resolve-Path -LiteralPath $Clang).ProviderPath -replace '\\+', '/'

    $env:RC = $rc
    $env:CC = $Clang

    node EngineGenerator/generate.mjs release $package
    if ($LASTEXITCODE) { throw 'Engine source generation failed' }

    $build = Join-Path $package 'build'
    $native = Join-Path $package 'native'

    if (Test-Path -LiteralPath $build) {
        Remove-Item -LiteralPath $build -Recurse -Force
    }

    cmake -S $package -B $build -G Ninja -DCMAKE_BUILD_TYPE=Release `
        "-DCMAKE_C_COMPILER:FILEPATH=$Clang" `
        "-DCMAKE_RC_COMPILER:FILEPATH=$rc"
    if ($LASTEXITCODE) { throw 'Engine configuration failed' }

    cmake --build $build --target virus_abi --parallel $Jobs
    if ($LASTEXITCODE) { throw 'Virus ABI build failed' }

    cmake --install $build --prefix $native
    if ($LASTEXITCODE) { throw 'Virus ABI installation failed' }

    Write-Host "Engine package: $package"
} finally {
    Pop-Location
}
