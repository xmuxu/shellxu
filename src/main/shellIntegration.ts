import { randomBytes } from 'node:crypto';
import { writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { LocalSessionMetadata, LocalShellKind } from '../shared/model';

const marker = '\x1b]633;SH;';
const decode = (value: string) =>
  JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as Record<string, unknown>;

export class ShellIntegrationParser {
  private pending = '';
  constructor(
    private nonce: string,
    private emit: (metadata: LocalSessionMetadata) => void,
  ) {}
  push(value: string) {
    this.pending += value;
    let clean = '';
    while (this.pending) {
      const start = this.pending.indexOf(marker);
      if (start < 0) {
        let keep = 0;
        for (let length = 1; length < marker.length && length <= this.pending.length; length++)
          if (this.pending.endsWith(marker.slice(0, length))) keep = length;
        clean += this.pending.slice(0, this.pending.length - keep);
        this.pending = keep ? this.pending.slice(-keep) : '';
        break;
      }
      clean += this.pending.slice(0, start);
      const end = this.pending.indexOf('\x07', start);
      if (end < 0) {
        this.pending = this.pending.slice(start);
        break;
      }
      const parts = this.pending.slice(start + marker.length, end).split(';');
      this.pending = this.pending.slice(end + 1);
      if (parts[0] !== this.nonce || parts.length !== 3) continue;
      try {
        const data = decode(parts[2]);
        if (parts[1] === 'P' && typeof data.cwd === 'string')
          this.emit({ type: 'cwd', cwd: data.cwd, integration: 'rich' });
        else if (
          parts[1] === 'C' &&
          typeof data.command === 'string' &&
          typeof data.cwd === 'string'
        )
          this.emit({
            type: 'commandStart',
            command: data.command,
            cwd: data.cwd,
            startedAt: new Date().toISOString(),
            accuracy: 'exact',
          });
        else if (parts[1] === 'D')
          this.emit({
            type: 'commandEnd',
            exitCode: typeof data.exitCode === 'number' ? data.exitCode : undefined,
            endedAt: new Date().toISOString(),
          });
      } catch {}
    }
    return clean;
  }
  flush() {
    const value = this.pending.startsWith(marker) ? '' : this.pending;
    this.pending = '';
    return value;
  }
}

const psScript = (nonce: string) => `
$script:ShellXuNonce='${nonce}'
function global:__ShellXuEmit([string]$Kind,[hashtable]$Data) {
  $json=$Data | ConvertTo-Json -Compress
  $payload=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
  [Console]::Write("$([char]27)]633;SH;$script:ShellXuNonce;$Kind;$payload$([char]7)")
}
$script:ShellXuOriginalPrompt=$function:prompt
function global:prompt {
  if($script:ShellXuCommandActive) { __ShellXuEmit 'D' @{exitCode=$global:LASTEXITCODE}; $script:ShellXuCommandActive=$false }
  __ShellXuEmit 'P' @{cwd=(Get-Location).Path}
  if($script:ShellXuOriginalPrompt) { & $script:ShellXuOriginalPrompt } else { 'PS> ' }
}
if(Get-Module PSReadLine) {
  Set-PSReadLineKeyHandler -Key Enter -ScriptBlock {
    $line=''; $cursor=0
    [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line,[ref]$cursor)
    if($line.Trim()) { __ShellXuEmit 'C' @{command=$line;cwd=(Get-Location).Path}; $script:ShellXuCommandActive=$true }
    [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
  }
}
`;

const bashScript = (nonce: string) => `
[[ -f ~/.bashrc ]] && source ~/.bashrc
__shh_nonce='${nonce}'
__shh_active=0
__shh_emit() { local p; p=$(printf '%s' "$2" | base64 | tr -d '\\r\\n'); printf '\\033]633;SH;%s;%s;%s\\007' "$__shh_nonce" "$1" "$p"; }
__shh_preexec() {
  [[ $__shh_active == 1 ]] && return
  __shh_active=1
  local cmd=$(HISTTIMEFORMAT= builtin history 1); cmd="${'${cmd#* }'}"; cmd="${'${cmd#* }'}"
  __shh_emit C "{\\"command\\":$(printf '%s' "$cmd" | sed 's/\\\\/\\\\\\\\/g;s/"/\\\\"/g;s/^/"/;s/$/"/'),\\"cwd\\":$(printf '%s' "$PWD" | sed 's/\\\\/\\\\\\\\/g;s/"/\\\\"/g;s/^/"/;s/$/"/')}"
}
__shh_prompt() {
  local ec=$?
  if [[ $__shh_active == 1 ]]; then __shh_emit D "{\\"exitCode\\":$ec}"; fi
  __shh_emit P "{\\"cwd\\":$(printf '%s' "$PWD" | sed 's/\\\\/\\\\\\\\/g;s/"/\\\\"/g;s/^/"/;s/$/"/')}"
  __shh_active=0
}
PROMPT_COMMAND="__shh_prompt${'${PROMPT_COMMAND:+;$PROMPT_COMMAND}'}"
trap '__shh_preexec' DEBUG
`;

export async function createShellIntegration(shell: LocalShellKind, temporaryDirectory: string) {
  if (shell === 'cmd') return undefined;
  const nonce = randomBytes(24).toString('hex');
  const extension = shell === 'pwsh' || shell === 'powershell' ? 'ps1' : 'bash';
  const file = path.join(temporaryDirectory, `integration-${nonce}.${extension}`);
  await writeFile(file, extension === 'ps1' ? psScript(nonce) : bashScript(nonce), 'utf8');
  return { nonce, file, cleanup: () => unlink(file).catch(() => {}) };
}

export const windowsToWslPath = (value: string) => {
  const match = /^([A-Za-z]):\\(.*)$/.exec(value);
  return match ? `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/')}` : value;
};
