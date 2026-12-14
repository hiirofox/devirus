$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
    function Invoke-BuildStep($Program, [string[]]$Arguments) {
        & $Program @Arguments
        if ($LASTEXITCODE) { throw "$Program exited with $LASTEXITCODE" }
    }
    Invoke-BuildStep cmake @('-S','.','-B','build-train','-G','Ninja','-DCMAKE_BUILD_TYPE=Release','-DSNOW_TRAIN=ON')
    Invoke-BuildStep cmake @('--build','build-train','--parallel','20')
    $compiler = ((Select-String -Path build-train/CMakeCache.txt -Pattern '^CMAKE_C_COMPILER:[^=]+=(.+)$').Matches[0].Groups[1].Value)
    $profdata = Join-Path (Split-Path $compiler) llvm-profdata.exe
    $raw = "$PSScriptRoot/build-train/snow.profraw"
    $profile = "$PSScriptRoot/build-train/snow.profdata"
    $previous = $env:LLVM_PROFILE_FILE
    try {
        $env:LLVM_PROFILE_FILE = $raw
        Invoke-BuildStep "$PSScriptRoot/build-train/test.exe" @()
    } finally { $env:LLVM_PROFILE_FILE = $previous }
    Invoke-BuildStep $profdata @('merge','-o',$profile,$raw)
    Invoke-BuildStep cmake @('-S','.','-B','build-clang','-G','Ninja','-DCMAKE_BUILD_TYPE=Release',"-DSNOW_PROFILE=$profile")
    Invoke-BuildStep cmake @('--build','build-clang','--parallel','10')
} finally { Pop-Location }
