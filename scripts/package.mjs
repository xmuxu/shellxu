import { access, cp, mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

const toolsRoot = 'D:/ProgramFiles/ShellXuDev';
await mkdir(`${toolsRoot}/temp`, { recursive: true });

await rm(path.resolve('assets/python'), { recursive: true, force: true });
const outputData = path.resolve('release/win-unpacked/ShellXuData');
const legacyOutputData = path.resolve('release/win-unpacked/ShellHubData');
await rm(path.resolve('release/win-unpacked/python'), { recursive: true, force: true });
let backupRoot;
for (const candidate of [outputData, legacyOutputData]) {
  try {
    await access(candidate);
    backupRoot = await mkdtemp(`${toolsRoot}/temp/shellxu-package-`);
    await cp(candidate, path.join(backupRoot, 'ShellXuData'), { recursive: true });
    console.log('  • preserved ShellXuData before packaging');
    break;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

const exitCode = await new Promise((resolve) => {
  const child = spawn(
    process.execPath,
    ['node_modules/electron-builder/cli.js', '--win', 'dir', 'zip', '--x64'],
    {
      stdio: 'inherit',
      windowsHide: true,
      env: {
        ...process.env,
        TEMP: `${toolsRoot}/temp`,
        TMP: `${toolsRoot}/temp`,
        ELECTRON_BUILDER_CACHE: `${toolsRoot}/builder-cache`,
        electron_config_cache: `${toolsRoot}/electron-cache`,
      },
    },
  );
  child.on('error', (error) => {
    console.error(error.message);
    resolve(1);
  });
  child.on('exit', (code) => resolve(code ?? 1));
});

if (backupRoot) {
  await cp(path.join(backupRoot, 'ShellXuData'), outputData, { recursive: true });
  await rm(backupRoot, { recursive: true, force: true });
  console.log('  • restored ShellXuData after packaging');
}

if (exitCode === 0) {
  const { version } = JSON.parse(await readFile('package.json', 'utf8'));
  const zipPath = path.resolve(`release/ShellXu-${version}-win-x64-portable.zip`);
  const wrappedPath = `${zipPath}.wrapped`;
  const backupPath = `${zipPath}.unwrapped`;
  const psQuote = (value) => `'${value.replaceAll("'", "''")}'`;
  const wrapScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$sourcePath = ${psQuote(zipPath)}
$wrappedPath = ${psQuote(wrappedPath)}
$source = [IO.Compression.ZipFile]::OpenRead($sourcePath)
$targetStream = [IO.File]::Open($wrappedPath, [IO.FileMode]::CreateNew)
$target = [IO.Compression.ZipArchive]::new($targetStream, [IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($entry in $source.Entries) {
    $newEntry = $target.CreateEntry(('ShellXu/' + $entry.FullName), [IO.Compression.CompressionLevel]::Optimal)
    if (-not $entry.FullName.EndsWith('/')) {
      $inputStream = $entry.Open()
      $outputStream = $newEntry.Open()
      try { $inputStream.CopyTo($outputStream) }
      finally { $outputStream.Dispose(); $inputStream.Dispose() }
    }
  }
} finally {
  $target.Dispose()
  $targetStream.Dispose()
  $source.Dispose()
}
`;
  const wrapResult = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', wrapScript],
    { encoding: 'utf8', windowsHide: true },
  );
  if (wrapResult.status !== 0) {
    console.error(wrapResult.stderr || wrapResult.stdout || '无法为绿色包添加顶层目录');
    process.exitCode = 1;
  } else {
    const replaceScript = `
$ErrorActionPreference = 'Stop'
$sourcePath = ${psQuote(zipPath)}
$wrappedPath = ${psQuote(wrappedPath)}
$backupPath = ${psQuote(backupPath)}
Move-Item -LiteralPath $sourcePath -Destination $backupPath
try { Move-Item -LiteralPath $wrappedPath -Destination $sourcePath }
catch { Move-Item -LiteralPath $backupPath -Destination $sourcePath; throw }
Remove-Item -LiteralPath $backupPath
`;
    const replaceResult = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', replaceScript],
      { encoding: 'utf8', windowsHide: true },
    );
    if (replaceResult.status !== 0) {
      console.error(replaceResult.stderr || replaceResult.stdout || '无法替换为目录结构绿色包');
      process.exitCode = 1;
    } else {
      console.log('  • portable ZIP now extracts into a single ShellXu folder');
    }
  }
  try {
    await rm(wrappedPath, { force: true });
  } catch {}
}
if (exitCode !== 0) process.exitCode = exitCode;
