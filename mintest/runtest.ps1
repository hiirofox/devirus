param(
    [Parameter(Position = 0)]
    [ValidateRange(1, 2147483647)]
    [int]$ProcessCount = [Environment]::ProcessorCount,

    [Parameter(Position = 1)]
    [string]$ExePath = (Join-Path $PSScriptRoot "test.exe")
)

$ErrorActionPreference = "Stop"
function Write-RuntestStdoutLine {
    param([string]$Line)
    Write-Host $Line
}

if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
    throw "Executable not found: $ExePath"
}

$ExePath = (Resolve-Path -LiteralPath $ExePath).Path
$workers = @()

for ($id = 0; $id -lt $ProcessCount; $id++) {
    $stdoutPath = Join-Path $PSScriptRoot ("runtest_p{0}_id{1}.stdout.log" -f $ProcessCount, $id)
    $stderrPath = Join-Path $PSScriptRoot ("runtest_p{0}_id{1}.stderr.log" -f $ProcessCount, $id)

    $process = Start-Process `
        -FilePath $ExePath `
        -ArgumentList @([string]$ProcessCount, [string]$id) `
        -WorkingDirectory $PSScriptRoot `
        -PassThru `
        -NoNewWindow `
        -RedirectStandardOutput $stdoutPath `
        -RedirectStandardError $stderrPath

    $stdoutStream = [System.IO.File]::Open($stdoutPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    $stderrStream = [System.IO.File]::Open($stderrPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)

    $workers += [pscustomobject]@{
        WorkerId = $id
        Process = $process
        Stdout = $stdoutPath
        Stderr = $stderrPath
        StdoutReader = [System.IO.StreamReader]::new($stdoutStream, [System.Text.Encoding]::Default, $true)
        StderrReader = [System.IO.StreamReader]::new($stderrStream, [System.Text.Encoding]::Default, $true)
    }

}

while ($true) {
    $runningCount = 0

    foreach ($worker in $workers) {
        while ($null -ne ($line = $worker.StdoutReader.ReadLine())) {
            Write-RuntestStdoutLine $line
        }

        while ($null -ne ($line = $worker.StderrReader.ReadLine())) {
            Write-Host ("[W{0:D2} stderr] {1}" -f $worker.WorkerId, $line) -ForegroundColor Red
        }

        $worker.Process.Refresh()
        if (-not $worker.Process.HasExited) {
            $runningCount++
        }
    }

    if ($runningCount -eq 0) {
        break
    }

    Start-Sleep -Milliseconds 100
}

$failedWorkers = @()
foreach ($worker in $workers) {
    $worker.Process.WaitForExit()

    while ($null -ne ($line = $worker.StdoutReader.ReadLine())) {
        Write-RuntestStdoutLine $line
    }

    while ($null -ne ($line = $worker.StderrReader.ReadLine())) {
        Write-Host ("[W{0:D2} stderr] {1}" -f $worker.WorkerId, $line) -ForegroundColor Red
    }

    $exitCode = $worker.Process.ExitCode
    if ($exitCode -ne 0) {
        $failedWorkers += $worker.WorkerId
        Write-Warning ("Worker {0} failed with exit code {1}. stderr: {2}" -f $worker.WorkerId, $exitCode, $worker.Stderr)
    }

    $worker.StdoutReader.Dispose()
    $worker.StderrReader.Dispose()
    $worker.Process.Dispose()
}

if ($failedWorkers.Count -gt 0) {
    Write-Host ("Failed workers: {0}" -f ($failedWorkers -join ", ")) -ForegroundColor Red
    exit 1
}

exit 0
