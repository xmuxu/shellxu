import { t } from '../shared/uiLanguage';
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import type { LocalShellInfo } from '../shared/model';

const exists = async (file: string) => {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
};

const runBuffer = (file: string, args: string[]) =>
  new Promise<Buffer>((resolve, reject) => {
    execFile(
      file,
      args,
      { windowsHide: true, encoding: 'buffer', timeout: 5000 },
      (error, stdout) => (error ? reject(error) : resolve(stdout as Buffer)),
    );
  });

const where = async (name: string) => {
  try {
    const output = await runBuffer(
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe'),
      [name],
    );
    return output
      .toString('utf8')
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find(Boolean);
  } catch {
    return undefined;
  }
};

export function parseWslDistributions(output: Buffer) {
  const text = output.includes(0) ? output.toString('utf16le') : output.toString('utf8');
  return text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((item) => item.replace(/\0/g, '').trim())
    .filter(Boolean);
}

export async function detectLocalShells(): Promise<LocalShellInfo[]> {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const cmd = process.env.ComSpec || path.join(systemRoot, 'System32', 'cmd.exe');
  const powershell = path.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const wsl = path.join(systemRoot, 'System32', 'wsl.exe');
  const pwsh = await where('pwsh.exe');
  const git = await where('git.exe');
  const gitCandidates = [
    git && path.resolve(path.dirname(git), '..', 'bin', 'bash.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe'),
    process.env['ProgramFiles(x86)'] &&
      path.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe'),
    'D:\\ProgramFiles\\Git\\bin\\bash.exe',
  ].filter((item): item is string => Boolean(item));
  let gitBash: string | undefined;
  for (const candidate of gitCandidates) {
    if (await exists(candidate)) {
      gitBash = candidate;
      break;
    }
  }
  let distributions: string[] = [];
  if (await exists(wsl)) {
    try {
      distributions = parseWslDistributions(await runBuffer(wsl, ['--list', '--quiet']));
    } catch {}
  }
  return [
    {
      kind: 'pwsh',
      label: 'PowerShell 7',
      available: Boolean(pwsh),
      executable: pwsh,
      reason: pwsh ? undefined : t('未在 PATH 中发现 pwsh.exe'),
    },
    {
      kind: 'powershell',
      label: 'Windows PowerShell',
      available: await exists(powershell),
      executable: powershell,
      reason: (await exists(powershell)) ? undefined : t('系统未提供 Windows PowerShell'),
    },
    {
      kind: 'cmd',
      label: t('命令提示符'),
      available: await exists(cmd),
      executable: cmd,
      reason: (await exists(cmd)) ? undefined : t('系统未提供 cmd.exe'),
    },
    {
      kind: 'wsl',
      label: 'WSL',
      available: distributions.length > 0,
      executable: (await exists(wsl)) ? wsl : undefined,
      distributions,
      reason: distributions.length ? undefined : t('未发现已安装的 WSL 发行版'),
    },
    {
      kind: 'gitBash',
      label: 'Git Bash',
      available: Boolean(gitBash),
      executable: gitBash,
      reason: gitBash ? undefined : t('未发现 Git Bash'),
    },
  ];
}
