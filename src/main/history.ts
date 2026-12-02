import { t } from '../shared/uiLanguage';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { access } from 'node:fs/promises';
import { commandHistoryEntrySchema, type CommandHistoryEntry } from '../shared/model';
import { z } from 'zod';

export interface HistoryProtector {
  load(): Promise<string | undefined>;
  save(value: string): Promise<void>;
}

const script = `
$ErrorActionPreference='Stop'
[Console]::InputEncoding=New-Object System.Text.UTF8Encoding
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding
Add-Type -AssemblyName System.Security
$request=[Console]::In.ReadToEnd() | ConvertFrom-Json
if($request.operation -eq 'load') {
  if(-not [IO.File]::Exists($request.file)) { [Console]::Write('null'); exit }
  $encrypted=[IO.File]::ReadAllBytes($request.file)
  $plain=[Security.Cryptography.ProtectedData]::Unprotect($encrypted,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
  try { [Console]::Write((ConvertTo-Json ([Convert]::ToBase64String($plain)) -Compress)) } finally { [Array]::Clear($plain,0,$plain.Length) }
} else {
  $plain=[Convert]::FromBase64String($request.value)
  try {
    $encrypted=[Security.Cryptography.ProtectedData]::Protect($plain,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    $temporary=$request.file+'.tmp'
    [IO.File]::WriteAllBytes($temporary,$encrypted)
    if([IO.File]::Exists($request.file)) {
      $backup=$request.file+'.bak'
      [IO.File]::Replace($temporary,$request.file,$backup)
      [IO.File]::Delete($backup)
    } else {
      [IO.File]::Move($temporary,$request.file)
    }
  } finally { [Array]::Clear($plain,0,$plain.Length) }
  [Console]::Write('null')
}
`;

export class WindowsHistoryProtector implements HistoryProtector {
  readonly file: string;
  constructor(
    directory: string,
    private temporaryDirectory?: string,
    filename = 'history.dat',
  ) {
    this.file = path.join(directory, filename);
  }
  private run(operation: 'load' | 'save', value?: string) {
    return new Promise<string | undefined>((resolve, reject) => {
      const executable =
        (process.env.SystemRoot || 'C:\\Windows') +
        '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
      const child = spawn(
        executable,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64'),
        ],
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: this.temporaryDirectory
            ? { ...process.env, TEMP: this.temporaryDirectory, TMP: this.temporaryDirectory }
            : process.env,
        },
      );
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
      child.stderr.resume();
      child.on('error', () => reject(new Error(t('无法启动 Windows 数据保护服务'))));
      child.on('close', (code) => {
        if (code !== 0)
          return reject(
            new Error(t('加密数据{0}失败', operation === 'load' ? t('读取') : t('保存'))),
          );
        try {
          const result = JSON.parse(output.replace(/^\uFEFF/, '')) as string | null;
          resolve(result ? Buffer.from(result, 'base64').toString('utf8') : undefined);
        } catch {
          reject(new Error(t('命令历史加密服务返回无效结果')));
        }
      });
      child.stdin.end(
        JSON.stringify({
          operation,
          file: this.file,
          value: value === undefined ? undefined : Buffer.from(value, 'utf8').toString('base64'),
        }),
      );
    });
  }
  load() {
    return access(this.file)
      .then(() => this.run('load'))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
  }
  async save(value: string) {
    await this.run('save', value);
  }
}

const historySchema = z.array(commandHistoryEntrySchema);
export class CommandHistoryStore {
  private entries: CommandHistoryEntry[] = [];
  private pending = Promise.resolve();
  constructor(
    private protector: HistoryProtector,
    private limit = 10000,
  ) {}
  async load() {
    const value = await this.protector.load();
    this.entries = value ? historySchema.parse(JSON.parse(value)) : [];
  }
  configure(limit: number) {
    this.limit = Math.max(100, Math.min(10000, limit));
    this.entries = this.entries.slice(-this.limit);
  }
  list() {
    return structuredClone(this.entries).reverse();
  }
  add(
    input: Omit<CommandHistoryEntry, 'id' | 'timestamp' | 'favorite'> & {
      timestamp?: string;
    },
  ) {
    const previous = this.entries.at(-1);
    const entry = commandHistoryEntrySchema.parse({
      ...input,
      id: randomUUID(),
      timestamp: input.timestamp || new Date().toISOString(),
      favorite: false,
    });
    if (
      previous &&
      previous.command === entry.command &&
      previous.shell === entry.shell &&
      previous.cwd === entry.cwd
    ) {
      entry.id = previous.id;
      entry.favorite = previous.favorite;
      this.entries[this.entries.length - 1] = entry;
    } else this.entries.push(entry);
    if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
    return this.persist().then(() => structuredClone(entry));
  }
  favorite(id: string, favorite: boolean) {
    const entry = this.entries.find((item) => item.id === id);
    if (entry) entry.favorite = favorite;
    return this.persist();
  }
  delete(id: string) {
    this.entries = this.entries.filter((entry) => entry.id !== id);
    return this.persist();
  }
  clear() {
    this.entries = [];
    return this.persist();
  }
  flush() {
    return this.pending;
  }
  private persist() {
    const value = JSON.stringify(this.entries);
    this.pending = this.pending.then(() => this.protector.save(value));
    return this.pending;
  }
}
