import { t } from '../../shared/uiLanguage';
import os from 'node:os';
import path from 'node:path';
import { access } from 'node:fs/promises';
import * as pty from 'node-pty';
import type { LocalProfile, Profile } from '../../shared/model';
import { detectLocalShells } from '../localShells';
import {
  createShellIntegration,
  ShellIntegrationParser,
  windowsToWslPath,
} from '../shellIntegration';
import type { Transport, TransportAdapter, TransportContext } from './types';

const ensureDirectory = async (directory: string) => {
  try {
    await access(directory);
  } catch {
    throw new Error(t('起始目录不存在：{0}', directory));
  }
};

export class LocalPtyAdapter implements TransportAdapter {
  readonly kind = 'local' as const;
  constructor(private temporaryDirectory: string) {}

  async open(input: Profile, ctx: TransportContext): Promise<Transport> {
    if (input.kind !== 'local') throw new Error(t('本地终端配置无效'));
    const profile: LocalProfile = input;
    const shell = (await detectLocalShells()).find((item) => item.kind === profile.shell);
    if (!shell?.available || !shell.executable)
      throw new Error(shell?.reason || t('本地 Shell 不可用：{0}', profile.shell));
    if (profile.shell === 'wsl' && !shell.distributions?.includes(profile.distribution))
      throw new Error(t('WSL 发行版不存在：{0}', profile.distribution || t('未选择')));

    const windowsCwd = profile.shell === 'wsl' ? os.homedir() : profile.cwd || os.homedir();
    await ensureDirectory(windowsCwd);
    const integration = await createShellIntegration(profile.shell, this.temporaryDirectory);
    const args = this.arguments(profile, integration?.file);
    const environment = {
      ...process.env,
      ...profile.environment,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      TERM_PROGRAM: 'ShellXu',
    } as Record<string, string>;
    let closed = false;
    const processPty = pty.spawn(shell.executable, args, {
      name: 'xterm-256color',
      cols: ctx.cols,
      rows: ctx.rows,
      cwd: windowsCwd,
      env: environment,
      useConptyDll: false,
    });
    const parser = integration
      ? new ShellIntegrationParser(integration.nonce, (metadata) => ctx.onMetadata?.(metadata))
      : undefined;
    if (!integration)
      ctx.onMetadata?.({ type: 'cwd', cwd: profile.cwd, integration: 'bestEffort' });
    let commandBuffer = '';
    const data = processPty.onData((value) => {
      const output = parser ? parser.push(value) : value;
      if (output) ctx.onData(Buffer.from(output, 'utf8'));
    });
    const exit = processPty.onExit(({ exitCode }) => {
      if (closed) return;
      closed = true;
      ctx.signal.removeEventListener('abort', abort);
      data.dispose();
      exit.dispose();
      const tail = parser?.flush();
      if (tail) ctx.onData(Buffer.from(tail, 'utf8'));
      void integration?.cleanup();
      ctx.onClose(undefined, { exitCode });
    });
    function abort() {
      if (!closed) processPty.kill();
    }
    ctx.signal.addEventListener('abort', abort, { once: true });
    if (profile.startupCommand)
      setTimeout(() => {
        if (!closed && !ctx.signal.aborted) processPty.write(profile.startupCommand + '\r');
      }, 200);
    return {
      write: async (value) => {
        if (closed) throw new Error(t('本地命令行已经退出'));
        const text = value.toString('utf8');
        if (profile.shell === 'cmd') {
          for (const character of text) {
            if (character === '\r' || character === '\n') {
              const command = commandBuffer.trim();
              if (command) {
                ctx.onMetadata?.({
                  type: 'commandStart',
                  command,
                  cwd: profile.cwd,
                  startedAt: new Date().toISOString(),
                  accuracy: 'bestEffort',
                });
                ctx.onMetadata?.({ type: 'commandEnd', endedAt: new Date().toISOString() });
              }
              commandBuffer = '';
            } else if (character === '\x7f' || character === '\b')
              commandBuffer = commandBuffer.slice(0, -1);
            else if (character >= ' ') commandBuffer += character;
          }
        }
        processPty.write(text);
      },
      close: () => {
        if (closed) return;
        closed = true;
        ctx.signal.removeEventListener('abort', abort);
        data.dispose();
        exit.dispose();
        void integration?.cleanup();
        processPty.kill();
      },
      resize: (cols, rows) => {
        if (!closed) processPty.resize(cols, rows);
      },
      pause: () => processPty.pause(),
      resume: () => processPty.resume(),
    };
  }

  private arguments(profile: LocalProfile, integrationFile?: string) {
    if (profile.shell === 'wsl') {
      const args = ['-d', profile.distribution, '--cd', profile.cwd || '~'];
      if (integrationFile)
        args.push('--exec', 'bash', '--rcfile', windowsToWslPath(integrationFile), '-i');
      return [...args, ...profile.args];
    }
    if (profile.shell === 'gitBash')
      return integrationFile
        ? ['--rcfile', integrationFile.replaceAll('\\', '/'), '-i', ...profile.args]
        : ['--login', '-i', ...profile.args];
    if ((profile.shell === 'pwsh' || profile.shell === 'powershell') && integrationFile)
      return [
        ...profile.args,
        '-NoLogo',
        '-ExecutionPolicy',
        'Bypass',
        '-NoExit',
        '-File',
        integrationFile,
      ];
    return profile.args;
  }
}
