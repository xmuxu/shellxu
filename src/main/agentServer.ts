import { t } from '../shared/uiLanguage';
import net, { type Socket, type Server } from 'node:net';
import { existsSync } from 'node:fs';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, writeFile, unlink, chmod } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { AgentController } from './agentController';
import { agentMethods, type AgentStatus } from '../shared/agent';
import type { SessionManager } from './sessions';
import { agentLauncherScript, agentStdioExample } from './agentStdio';

const execute = promisify(execFile);
export async function secureAgentDirectory(directory: string) {
  await mkdir(directory, { recursive: true });
  if (process.platform === 'win32') {
    const { stdout } = await execute('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
      windowsHide: true,
    });
    const sid = /S-1-\d+(?:-\d+)+/.exec(stdout)?.[0];
    if (!sid) throw new Error(t('无法确定当前 Windows 用户，未启用智能体控制'));
    await execute('icacls.exe', [directory, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`], {
      windowsHide: true,
    });
  } else await chmod(directory, 0o700);
}
const requestSchema = z.strictObject({
  id: z.union([z.string().max(100), z.number().int()]),
  method: z.string().max(40),
  params: z.unknown().optional(),
  token: z.string().max(128).optional(),
  clientName: z.string().min(1).max(80).optional(),
});

export class AgentServer {
  private pendingChanges = 0;
  readonly controller: AgentController;
  readonly discovery: string;
  private server?: Server;
  private sockets = new Set<Socket>();
  private token = '';
  private lastError?: string;
  private changes = Promise.resolve();
  private launcher: string;
  private generatedLauncher: boolean;
  constructor(
    private directory: string,
    sessions: SessionManager,
    busy: (id: string) => boolean,
    private executable: string,
    private launchArgs: string[],
    private changed: (status: AgentStatus) => void,
  ) {
    this.discovery = path.join(directory, 'agent-control', 'runtime.json');
    const packagedLauncher = path.join(path.dirname(executable), 'ShellXuAgent.cmd');
    this.generatedLauncher = !existsSync(packagedLauncher);
    this.launcher = this.generatedLauncher
      ? path.join(directory, 'agent-control', 'stdio-launcher.cmd')
      : packagedLauncher;
    this.controller = new AgentController(sessions, busy, () => this.publish());
  }
  private publish() {
    this.changed(this.status());
  }
  status(): AgentStatus {
    const args = [...this.launchArgs, '--agent-mcp', '--agent-data-dir', this.directory];
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const tomlString = (value: string) =>
      value.includes("'")
        ? `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`
        : `'${value}'`;
    const mcpConfig = [
      '[mcp_servers.shellxu]',
      `command = ${tomlString(this.executable)}`,
      'args = [',
      ...args.map((arg, index) => `  ${tomlString(arg)}${index < args.length - 1 ? ',' : ''}`),
      ']',
      'env = { ELECTRON_RUN_AS_NODE = "1" }',
      'enabled = true',
      'default_tools_approval_mode = "writes"',
    ].join('\n');
    const mcpConfigJson = JSON.stringify(
      {
        mcpServers: {
          shellxu: {
            command: this.executable,
            args: [...this.launchArgs, '--agent-mcp', '--agent-data-dir', this.directory],
            env: { ELECTRON_RUN_AS_NODE: '1' },
          },
        },
      },
      null,
      2,
    );
    return {
      ...this.controller.status(),
      pending: this.pendingChanges > 0,
      error: this.lastError,
      mcpConfig,
      mcpConfigJson,
      mcpStdio: agentStdioExample(this.launcher, this.directory),
    };
  }
  async cleanupStale() {
    await unlink(this.discovery).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  setEnabled(enabled: boolean): Promise<AgentStatus> {
    this.pendingChanges++;
    this.publish();
    const action = this.changes
      .catch(() => {})
      .then(async () => {
        this.lastError = undefined;
        if (enabled) await this.start();
        else await this.stop();
      })
      .catch((error) => {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.publish();
        throw error;
      })
      .finally(() => {
        this.pendingChanges--;
        this.publish();
      });
    this.changes = action;
    return action.then(() => this.status());
  }
  private async start() {
    if (this.server) return;
    await secureAgentDirectory(path.dirname(this.discovery));
    if (this.generatedLauncher)
      await writeFile(this.launcher, agentLauncherScript(this.executable, this.launchArgs), 'utf8');
    await this.cleanupStale();
    this.token = randomBytes(32).toString('hex');
    const address =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\ShellXuAgent-${randomUUID()}`
        : path.join(path.dirname(this.discovery), 'agent.sock');
    const server = net.createServer((socket) => this.accept(socket));
    server.on('error', () => {
      if (this.server === server) void this.setEnabled(false);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(address, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      await writeFile(
        this.discovery,
        JSON.stringify({ version: 1, address, token: this.token, pid: process.pid }),
        { mode: 0o600 },
      );
      this.server = server;
      this.controller.enable();
      this.publish();
    } catch (error) {
      server.close();
      this.token = '';
      await this.cleanupStale();
      throw error;
    }
  }
  private accept(socket: Socket) {
    this.sockets.add(socket);
    const decoder = new StringDecoder('utf8');
    let pending = '';
    let client: string | undefined;
    let inFlight = 0;
    const handshakeTimer = setTimeout(() => socket.destroy(), 5000);
    handshakeTimer.unref();
    const respond = (value: unknown) => {
      if (!socket.destroyed) {
        socket.write(JSON.stringify(value) + '\n');
        if (socket.writableLength > 2 * 1024 * 1024) socket.destroy();
      }
    };
    socket.on('data', (bytes) => {
      pending += decoder.write(bytes);
      if (Buffer.byteLength(pending) > 1024 * 1024) {
        socket.destroy();
        return;
      }
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        let request: z.infer<typeof requestSchema>;
        try {
          request = requestSchema.parse(JSON.parse(line));
        } catch {
          respond({ id: null, ok: false, error: t('INVALID_REQUEST: 无效 JSON 请求') });
          socket.destroy();
          return;
        }
        if (!client) {
          const supplied = Buffer.from(request.token || '');
          const expected = Buffer.from(this.token);
          if (
            request.method !== 'hello' ||
            !expected.length ||
            supplied.length !== expected.length ||
            !timingSafeEqual(supplied, expected) ||
            !request.clientName ||
            !this.controller.enabled
          ) {
            respond({ id: request.id, ok: false, error: t('UNAUTHORIZED: 认证失败或服务已关闭') });
            socket.end();
            return;
          }
          client = this.controller.addClient(request.clientName);
          clearTimeout(handshakeTimer);
          respond({ id: request.id, ok: true, result: { clientId: client } });
          continue;
        }
        if (!agentMethods.includes(request.method as (typeof agentMethods)[number])) {
          respond({ id: request.id, ok: false, error: t('UNKNOWN_METHOD: 不支持此操作') });
          continue;
        }
        if (++inFlight > 32) {
          socket.destroy();
          return;
        }
        void this.controller
          .dispatch(client, request.method as (typeof agentMethods)[number], request.params ?? {})
          .then(
            (result) => respond({ id: request.id, ok: true, result }),
            (error) =>
              respond({
                id: request.id,
                ok: false,
                error:
                  error instanceof z.ZodError
                    ? t('INVALID_ARGUMENT: 参数无效')
                    : String(error instanceof Error ? error.message : error),
              }),
          )
          .finally(() => {
            inFlight--;
          });
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(handshakeTimer);
      this.sockets.delete(socket);
      if (client) this.controller.removeClient(client);
    });
  }
  async stop() {
    const server = this.server;
    this.server = undefined;
    this.token = '';
    this.controller.disable();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await this.cleanupStale();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    this.publish();
  }
}
