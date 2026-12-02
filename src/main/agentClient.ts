import { t } from '../shared/uiLanguage';
import net, { type Socket } from 'node:net';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export class AgentPipeClient {
  private socket?: Socket;
  private ready = false;
  private serial = 0;
  private waiting = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void }
  >();
  get isConnected() {
    return this.ready && Boolean(this.socket && !this.socket.destroyed);
  }
  async connect(directory: string, name: string) {
    if (this.isConnected) return;
    let discoveryText: string;
    try {
      discoveryText = await readFile(path.join(directory, 'agent-control', 'runtime.json'), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new Error(t('ShellXu 控制服务尚未启用或正在重启，请稍后重试。'));
      throw error;
    }
    const discovery = JSON.parse(discoveryText);
    if (
      discovery.version !== 1 ||
      typeof discovery.address !== 'string' ||
      typeof discovery.token !== 'string'
    )
      throw new Error(t('无效的控制服务发现文件'));
    const socket = net.createConnection(discovery.address);
    this.socket = socket;
    this.ready = false;
    const connectionTimer = setTimeout(
      () => socket.destroy(new Error(t('控制服务连接超时'))),
      5000,
    );
    socket.once('close', () => {
      clearTimeout(connectionTimer);
      if (this.socket === socket) {
        this.socket = undefined;
        this.ready = false;
      }
    });
    const decoder = new StringDecoder('utf8');
    let pending = '';
    socket.on('data', (bytes) => {
      pending += decoder.write(bytes);
      if (Buffer.byteLength(pending) > 2 * 1024 * 1024) {
        socket.destroy(new Error(t('响应过大')));
        return;
      }
      let end;
      while ((end = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        try {
          const reply = JSON.parse(line);
          const request = this.waiting.get(reply.id);
          if (!request) continue;
          this.waiting.delete(reply.id);
          if (reply.ok) request.resolve(reply.result);
          else request.reject(new Error(reply.error || t('请求失败')));
        } catch {
          socket.destroy(new Error(t('控制服务响应无效')));
        }
      }
    });
    const fail = (error: Error) => {
      for (const request of this.waiting.values()) request.reject(error);
      this.waiting.clear();
    };
    socket.on('error', fail);
    socket.on('close', () => fail(new Error(t('控制服务连接已关闭'))));
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      await this.request('hello', {}, { token: discovery.token, clientName: name });
      this.ready = true;
    } catch (error) {
      if (this.socket === socket) this.socket = undefined;
      socket.destroy();
      throw error;
    } finally {
      clearTimeout(connectionTimer);
    }
  }
  request(method: string, params: unknown = {}, extra: Record<string, string> = {}): Promise<any> {
    if (!this.socket || this.socket.destroyed)
      return Promise.reject(new Error(t('控制服务未连接')));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.socket!.write(JSON.stringify({ id, method, params, ...extra }) + '\n');
    });
  }
  close() {
    this.ready = false;
    this.socket?.destroy();
    this.socket = undefined;
  }
}

export function createAgentConnector(client: AgentPipeClient, directory: string) {
  let connecting: Promise<void> | undefined;
  return (name: string) => {
    if (client.isConnected) return Promise.resolve();
    if (!connecting) {
      let attempt: Promise<void>;
      attempt = client.connect(directory, name).finally(() => {
        if (connecting === attempt) connecting = undefined;
      });
      connecting = attempt;
    }
    return connecting;
  };
}
