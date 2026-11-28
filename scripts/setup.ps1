$ErrorActionPreference = 'Stop'
$toolsRoot = 'D:\ProgramFiles\ShellXuDev'
New-Item -ItemType Directory -Force -Path "$toolsRoot\temp", "$toolsRoot\electron-cache", "$toolsRoot\builder-cache", "$toolsRoot\playwright" | Out-Null
$env:TEMP = "$toolsRoot\temp"
$env:TMP = "$toolsRoot\temp"
$env:electron_config_cache = "$toolsRoot\electron-cache"
$env:ELECTRON_BUILDER_CACHE = "$toolsRoot\builder-cache"
$env:PLAYWRIGHT_BROWSERS_PATH = "$toolsRoot\playwright"
$env:ELECTRON_GET_USE_PROXY = 'true'
pnpm.cmd install
if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed' }
node node_modules/electron/install.js
if ($LASTEXITCODE -ne 0) { throw 'Electron installation failed' }
