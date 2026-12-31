param([string]$Binary = "$PSScriptRoot\target\release\shellxu-gpui.exe")
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$release = Join-Path $root 'release'
$version = (Get-Item -LiteralPath $Binary).VersionInfo.ProductVersion
if (!$version -or !(Select-String -LiteralPath "$PSScriptRoot\Cargo.toml" -SimpleMatch "version = `"$version`"")) {
    throw 'Binary and Cargo versions must match.'
}
$destination = Join-Path $release 'win-unpacked'
$archive = Join-Path $release "ShellXu-$version-win-x64-portable.zip"
$stage = Join-Path $release ([guid]::NewGuid().ToString())
$app = New-Item -ItemType Directory -Path "$stage\ShellXu" -Force
Copy-Item -LiteralPath $Binary -Destination "$app\ShellXu.exe"
$shellxu = [IO.File]::ReadAllText("$root\LICENSE")
$lucide = [IO.File]::ReadAllText("$PSScriptRoot\LUCIDE-LICENSE")
[IO.File]::WriteAllText("$app\LICENSE", "ShellXu`r`n`r`n$shellxu`r`n`r`nThird-party notices: Lucide icons`r`n`r`n$lucide")
Compress-Archive -LiteralPath $app.FullName -DestinationPath "$stage\portable.zip"
New-Item -ItemType Directory -Path $destination -Force | Out-Null
foreach ($file in Get-ChildItem -LiteralPath $app.FullName) {
    # Repack notices without disturbing an already running copy of the same binary.
    if ($file.Name -eq 'ShellXu.exe' -and (Test-Path -LiteralPath "$destination\ShellXu.exe") -and
        (Get-FileHash -LiteralPath $file.FullName).Hash -eq (Get-FileHash -LiteralPath "$destination\ShellXu.exe").Hash) {
        Remove-Item -LiteralPath $file.FullName
        continue
    }
    Move-Item -LiteralPath $file.FullName -Destination $destination -Force
}
if (Test-Path -LiteralPath "$destination\LUCIDE-LICENSE") {
    Remove-Item -LiteralPath "$destination\LUCIDE-LICENSE"
}
Move-Item -LiteralPath "$stage\portable.zip" -Destination $archive -Force
[IO.Directory]::Delete($app.FullName)
[IO.Directory]::Delete($stage)
Write-Output $archive
