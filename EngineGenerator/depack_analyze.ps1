param([ValidateSet("prepare","reference","profile","release","pgo","validate","publish","all")][string]$Stage = "all",
      [ValidateRange(1,64)][int]$Jobs = 2,
      [ValidateRange(1,10800)][int]$Timeout = 1800,
      [string]$Clang)
$ErrorActionPreference = 'Stop'
if (!$Clang) {
    $cmd = Get-Command clang -ErrorAction SilentlyContinue
    if ($cmd) { $Clang = $cmd.Source }
    else {
        $Clang = @('D:/Program Files/LLVM/bin/clang.exe','C:/Program Files/LLVM/bin/clang.exe') |
            Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    }
}
if ($Stage -ne 'prepare' -and $env:OS -eq 'Windows_NT' -and !$env:VCToolsInstallDir) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (!$vs) { throw 'No Visual Studio x64 C toolchain found' }
    $vcvars = Join-Path $vs 'VC/Auxiliary/Build/vcvars64.bat'
    $sdk = & cmd /d /c ('call "' + $vcvars + '" >nul && set')
    if ($LASTEXITCODE) { throw 'vcvars64.bat failed' }
    foreach ($line in $sdk) {
        if ($line -match '^([^=]+)=(.*)$') {
            [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
        }
    }
}
if ($Clang) { $env:CC = $Clang }
& node "$PSScriptRoot/depack_analyze.mjs" $Stage $Jobs $Timeout
exit $LASTEXITCODE

