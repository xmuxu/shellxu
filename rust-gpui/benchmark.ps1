param(
  [Parameter(Mandatory)][string]$Executable,
  [ValidateRange(12, 7200)][int]$Seconds = 120,
  [string]$Output = 'test-results/gpui-benchmark'
)

$ErrorActionPreference = 'Stop'
$exe = (Resolve-Path -LiteralPath $Executable).Path
$outputDir = (New-Item -ItemType Directory -Force -Path $Output).FullName
$report = Join-Path $outputDir 'session-checks.txt'
if (Test-Path -LiteralPath $report) { throw "Choose a fresh output directory: $outputDir" }

$clock = [Diagnostics.Stopwatch]::StartNew()
$process = Start-Process -FilePath $exe -ArgumentList @('--benchmark', $Seconds, ('"' + $report + '"')) -PassThru
$samples = [Collections.Generic.List[object]]::new()
$windowMs = $null
$latestCpu = 0.0
$latestSeconds = 0.0
try {
  while ($clock.Elapsed.TotalSeconds -le ($Seconds + 30)) {
    $process.Refresh()
    if ($process.HasExited) { break }
    if ($null -eq $windowMs -and $process.MainWindowTitle) { $windowMs = $clock.ElapsedMilliseconds }
    $secondsElapsed = $clock.Elapsed.TotalSeconds
    if ($secondsElapsed - $latestSeconds -ge 5) {
      $cpuSeconds = $process.TotalProcessorTime.TotalSeconds
      $samples.Add([pscustomobject]@{
        Seconds = [math]::Round($secondsElapsed, 2)
        PrivateMiB = [math]::Round($process.PrivateMemorySize64 / 1MB, 1)
        WorkingSetMiB = [math]::Round($process.WorkingSet64 / 1MB, 1)
        MachineCpuPercent = [math]::Round(100 * ($cpuSeconds - $latestCpu) / ($secondsElapsed - $latestSeconds) / [Environment]::ProcessorCount, 2)
      })
      $latestCpu = $cpuSeconds
      $latestSeconds = $secondsElapsed
    }
    Start-Sleep -Milliseconds 75
  }
} finally {
  if (!$process.HasExited) { $process.Kill(); $process.WaitForExit() }
  $samples | Export-Csv -LiteralPath (Join-Path $outputDir 'samples.csv') -NoTypeInformation
  Write-Output "Visible window: $windowMs ms"
}

if (Test-Path -LiteralPath $report) { Get-Content -LiteralPath $report }
if ($process.ExitCode -ne 0 -or !(Test-Path -LiteralPath $report)) {
  throw "Benchmark failed or timed out (exit code $($process.ExitCode))."
}
