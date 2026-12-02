import { t } from '../shared/uiLanguage';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { AnsiTextFilter } from './logger';
import { rebootIntoUboot } from './agentBoot';
import { Utf8RingBuffer } from './utf8RingBuffer';
import type { SessionManager } from './sessions';
import type { SessionView } from '../shared/model';
import type { AgentMethod, AgentStatus } from '../shared/agent';

const sessionId = z.uuid();
const leaseId = z.uuid();
const ttlSeconds = z.number().int().min(1).max(300).default(60);
const cursor = z.string().max(100).optional();
const maxBytes = z.number().int().min(4).max(65536).default(65536);
const bootMarker = z
  .string()
  .min(1)
  .max(4096)
  .refine((text) => Boolean(text.trim()));
export const agentSchemas = {
  list_sessions: z.strictObject({}),
  acquire_session: z.strictObject({ sessionId, ttlSeconds }),
  renew_session: z.strictObject({ sessionId, leaseId, ttlSeconds }),
  release_session: z.strictObject({ sessionId, leaseId }),
  send_command: z.strictObject({
    sessionId,
    leaseId,
    text: z.string().max(65536),
    appendEnter: z.boolean().default(true),
  }),
  send_key: z.strictObject({
    sessionId,
    leaseId,
    key: z.enum([
      'Enter',
      'Tab',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'Backspace',
      'Escape',
      'Ctrl+C',
    ]),
  }),
  read_output: z.strictObject({
    sessionId,
    cursor,
    maxBytes,
    waitMs: z.number().int().min(0).max(20000).default(0),
    leaseId: leaseId.optional(),
  }),
  wait_for_output: z.strictObject({
    sessionId,
    cursor,
    text: z.string().min(1).max(4096),
    timeoutMs: z.number().int().min(1).max(20000).default(10000),
    maxBytes,
    leaseId: leaseId.optional(),
  }),
  get_serial_status: z.strictObject({ sessionId }),
  mark_debug_log: z.strictObject({ sessionId, leaseId, text: z.string().trim().min(1).max(1024) }),
  reconnect_serial: z.strictObject({ sessionId, leaseId }),
  reboot_into_uboot: z.strictObject({
    sessionId,
    leaseId,
    key: z.string().regex(/^[\x20-\x7e]$/),
    intervalMs: z.number().int().min(10).max(250).default(20),
    repeatTimeoutMs: z.number().int().min(100).max(20000).default(10000),
    stopText: bootMarker,
    successText: bootMarker.optional(),
    successTimeoutMs: z.number().int().min(100).max(10000).default(3000),
  }),
};
type Lease = {
  id: string;
  sessionId: string;
  clientId: string;
  clientName: string;
  expiresAt: number;
  ttl: number;
};
class OutputBuffer {
  readonly epoch = randomUUID();
  readonly filter = new AnsiTextFilter();
  private bytes = new Utf8RingBuffer();
  private start = 0;
  private end = 0;
  get cursor() {
    return `${this.epoch}:${this.end}`;
  }
  append(text: string) {
    const bytes = Buffer.from(this.filter.push(text));
    if (!bytes.length) return;
    this.bytes.append(bytes);
    this.end += bytes.length;
    this.start = this.end - this.bytes.length;
  }
  read(cursor: string | undefined, limit: number) {
    let offset = Math.max(this.start, this.end - limit);
    if (cursor) {
      const [epoch, raw, extra] = cursor.split(':');
      if (
        epoch !== this.epoch ||
        !/^\d+$/.test(raw || '') ||
        extra !== undefined ||
        !Number.isSafeInteger(Number(raw)) ||
        Number(raw) > this.end
      )
        throw new Error(t('OUTPUT_RESET: 输出游标已失效，请省略游标重新读取'));
      offset = Number(raw);
    }
    const truncated = offset < this.start;
    offset = Math.max(offset, this.start);
    // A reader asks for at most 64 KiB. Do not rebuild the whole 2 MiB
    // history on every poll; include only the requested range and a UTF-8 guard.
    const bytes = this.bytes.read(offset - this.start, limit + 4);
    let begin = 0;
    while (begin < bytes.length && (bytes[begin] & 0xc0) === 0x80) begin++;
    let end = Math.min(bytes.length, begin + limit);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    return {
      text: bytes.subarray(begin, end).toString('utf8'),
      nextCursor: `${this.epoch}:${offset + end}`,
      truncated,
      hasMore: offset + end < this.end,
    };
  }
}

export class AgentController {
  enabled = false;
  private clients = new Map<string, string>();
  private leases = new Map<string, Lease>();
  private output = new Map<string, OutputBuffer>();
  private queues = new Map<string, Promise<unknown>>();
  private bootOperations = new Map<string, AbortController>();
  private changes = new EventEmitter();
  private unsubscribe?: () => void;
  private timer: ReturnType<typeof setInterval>;
  constructor(
    private sessions: SessionManager,
    private automationBusy: (id: string) => boolean,
    private changed: () => void = () => {},
  ) {
    this.changes.setMaxListeners(0);
    sessions.setInputGuard((id, owner) => {
      this.expire();
      const lease = this.leases.get(id);
      if (owner && (!this.enabled || lease?.id !== owner))
        throw new Error(t('LEASE_REVOKED: 控制权已失效'));
      if (lease && lease.id !== owner)
        throw new Error(t('SESSION_OWNED: 智能体控制中，请先接管会话'));
    });
    sessions.observeState((view) => this.stateChanged(view));
    this.timer = setInterval(() => this.expire(), 500);
    this.timer.unref();
  }
  private stateChanged(view: SessionView) {
    if (view.state !== 'connected') {
      this.takeover(view.id);
      this.output.delete(view.id);
      this.changes.emit('change');
    } else if (view.transfer) this.takeover(view.id);
  }
  enable() {
    if (this.enabled) return;
    this.enabled = true;
    this.unsubscribe = this.sessions.observeOutput((id, text) => {
      const buffer = this.output.get(id) || new OutputBuffer();
      this.output.set(id, buffer);
      buffer.append(text);
      this.changes.emit('change');
    });
    this.changed();
  }
  disable() {
    this.enabled = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const id of [...this.leases.keys()]) this.takeover(id);
    this.clients.clear();
    this.output.clear();
    this.changes.emit('change');
    this.changed();
  }
  dispose() {
    this.disable();
    clearInterval(this.timer);
  }
  addClient(name: string) {
    if (!this.enabled) throw new Error(t('CONTROL_DISABLED: 智能体控制未启用'));
    const id = randomUUID();
    this.clients.set(id, name.slice(0, 80));
    this.changed();
    return id;
  }
  removeClient(id: string) {
    this.clients.delete(id);
    for (const lease of [...this.leases.values()])
      if (lease.clientId === id) this.takeover(lease.sessionId);
    this.changes.emit('change');
    this.changed();
  }
  takeover(id: string) {
    if (!this.leases.delete(id)) return;
    this.bootOperations.get(id)?.abort(new Error(t('LEASE_REVOKED: 会话已断开或控制权已释放')));
    this.sessions.setAgentControl(id, undefined);
    this.changes.emit('change');
    this.changed();
  }
  private expire() {
    for (const lease of [...this.leases.values()])
      if (lease.expiresAt <= Date.now()) this.takeover(lease.sessionId);
  }
  status(): Pick<AgentStatus, 'enabled' | 'clients' | 'leases'> {
    this.expire();
    return {
      enabled: this.enabled,
      clients: [...this.clients].map(([id, name]) => ({ id, name })),
      leases: [...this.leases.values()].map((lease) => ({
        sessionId: lease.sessionId,
        sessionName: this.sessions.label(lease.sessionId),
        clientId: lease.clientId,
        clientName: lease.clientName,
        expiresAt: lease.expiresAt,
      })),
    };
  }
  private connected(id: string) {
    const view = this.sessions.view(id);
    if (view.state !== 'connected') throw new Error(t('SESSION_DISCONNECTED: 会话未连接'));
    return view;
  }
  private checkedLease(client: string, id: string, token: string, renew = true) {
    this.expire();
    this.connected(id);
    const lease = this.leases.get(id);
    if (!lease || lease.id !== token || lease.clientId !== client)
      throw new Error(t('LEASE_REVOKED: 控制权无效、已过期或已被接管'));
    if (renew) this.renew(lease, lease.ttl);
    return lease;
  }
  private renew(lease: Lease, ttl: number) {
    lease.ttl = ttl;
    lease.expiresAt = Date.now() + ttl * 1000;
    this.sessions.setAgentControl(lease.sessionId, {
      clientName: lease.clientName,
      expiresAt: lease.expiresAt,
    });
    this.changed();
  }
  private async waitForOutput(client: string, args: z.infer<typeof agentSchemas.wait_for_output>) {
    const { sessionId: id, text, timeoutMs, maxBytes } = args;
    this.connected(id);
    if (args.leaseId) this.checkedLease(client, id, args.leaseId);
    const buffer = this.output.get(id) || new OutputBuffer();
    this.output.set(id, buffer);
    let nextCursor = args.cursor ?? buffer.cursor;
    const deadline = performance.now() + timeoutMs;
    let suffix = '';
    let collected = Buffer.alloc(0);
    let truncated = false;
    let outputGap = false;
    while (true) {
      if (!this.enabled || !this.clients.has(client))
        throw new Error(t('CONTROL_DISABLED: 控制服务或客户端已关闭'));
      if (this.output.get(id) !== buffer)
        throw new Error(t('OUTPUT_RESET: 会话已断开或重连，请重新读取'));
      if (args.leaseId) this.checkedLease(client, id, args.leaseId, false);
      const chunk = buffer.read(nextCursor, 65536);
      nextCursor = chunk.nextCursor;
      if (chunk.truncated) {
        outputGap = true;
        suffix = '';
      }
      const searchable = suffix + chunk.text;
      const index = searchable.indexOf(text);
      let bytes = Buffer.from(chunk.text);
      if (index >= 0) {
        const remainder = Buffer.byteLength(searchable.slice(index + text.length));
        if (remainder) {
          nextCursor = `${buffer.epoch}:${Number(nextCursor.split(':')[1]) - remainder}`;
          bytes = bytes.subarray(0, bytes.length - remainder);
        }
      }
      const joined = Buffer.concat([collected, bytes]);
      let start = Math.max(0, joined.length - maxBytes);
      while (start < joined.length && (joined[start] & 0xc0) === 0x80) start++;
      truncated ||= start > 0 || chunk.truncated;
      collected = joined.subarray(start);
      const remaining = deadline - performance.now();
      if (index >= 0 || remaining <= 0)
        return {
          matched: index >= 0,
          timedOut: index < 0,
          text: collected.toString('utf8'),
          nextCursor,
          truncated,
          outputGap,
        };
      suffix = text.length > 1 ? searchable.slice(1 - text.length) : '';
      if (chunk.hasMore) continue;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          this.changes.off('change', finish);
          resolve();
        };
        const timer = setTimeout(finish, remaining);
        this.changes.once('change', finish);
      });
    }
  }
  async dispatch(client: string, method: AgentMethod, input: unknown): Promise<unknown> {
    if (!this.enabled || !this.clients.has(client))
      throw new Error(t('CONTROL_DISABLED: 客户端已断开或控制服务已关闭'));
    this.expire();
    if (method === 'get_serial_status')
      return this.sessions.serialStatus(agentSchemas.get_serial_status.parse(input).sessionId);
    if (method === 'wait_for_output')
      return this.waitForOutput(client, agentSchemas.wait_for_output.parse(input));
    if (method === 'list_sessions') {
      agentSchemas.list_sessions.parse(input);
      return this.sessions
        .active()
        .filter((view) => view.state === 'connected')
        .map((view) => {
          const p = view.profile;
          return {
            sessionId: view.id,
            name: this.sessions.label(view.id),
            type: p.kind,
            address:
              p.kind === 'ssh'
                ? `${p.username}@${p.host}:${p.port}`
                : p.kind === 'serial'
                  ? p.path
                  : p.shell,
            control: view.agentControl,
            busy: Boolean(view.transfer) || this.automationBusy(view.id),
          };
        });
    }
    if (method === 'acquire_session') {
      const args = agentSchemas.acquire_session.parse(input);
      const view = this.connected(args.sessionId);
      if (view.transfer || this.automationBusy(view.id))
        throw new Error(t('SESSION_BUSY: 自动化脚本或文件传输正在运行'));
      const prior = this.leases.get(view.id);
      if (prior) throw new Error(t('SESSION_OWNED: 会话已有智能体占用，请释放原控制权'));
      const lease: Lease = {
        id: randomUUID(),
        sessionId: view.id,
        clientId: client,
        clientName: this.clients.get(client)!,
        expiresAt: 0,
        ttl: args.ttlSeconds,
      };
      this.leases.set(view.id, lease);
      this.renew(lease, args.ttlSeconds);
      return { sessionId: view.id, leaseId: lease.id, expiresAt: lease.expiresAt };
    }
    if (method === 'renew_session' || method === 'release_session') {
      const args =
        method === 'renew_session'
          ? agentSchemas.renew_session.parse(input)
          : agentSchemas.release_session.parse(input);
      const lease = this.checkedLease(client, args.sessionId, args.leaseId, false);
      if (method === 'release_session') {
        this.takeover(args.sessionId);
        return { released: true };
      }
      this.renew(lease, agentSchemas.renew_session.parse(input).ttlSeconds);
      return { expiresAt: lease.expiresAt };
    }
    if (method === 'read_output') {
      const args = agentSchemas.read_output.parse(input);
      this.connected(args.sessionId);
      if (args.leaseId) this.checkedLease(client, args.sessionId, args.leaseId);
      const buffer = this.output.get(args.sessionId) || new OutputBuffer();
      this.output.set(args.sessionId, buffer);
      let result = buffer.read(args.cursor, args.maxBytes);
      if (!result.text && args.waitMs) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            this.changes.removeListener('change', finish);
            resolve();
          };
          const timer = setTimeout(finish, args.waitMs);
          this.changes.once('change', finish);
        });
        if (!this.enabled || !this.clients.has(client))
          throw new Error(t('CONTROL_DISABLED: 控制服务或客户端已关闭'));
        this.connected(args.sessionId);
        if (this.output.get(args.sessionId) !== buffer)
          throw new Error(t('OUTPUT_RESET: 会话已重连，请重新读取'));
        if (args.leaseId) this.checkedLease(client, args.sessionId, args.leaseId);
        result = buffer.read(args.cursor, args.maxBytes);
      }
      return result;
    }
    const request =
      method === 'send_command'
        ? { method, args: agentSchemas.send_command.parse(input) }
        : method === 'send_key'
          ? { method, args: agentSchemas.send_key.parse(input) }
          : method === 'mark_debug_log'
            ? { method, args: agentSchemas.mark_debug_log.parse(input) }
            : method === 'reboot_into_uboot'
              ? { method, args: agentSchemas.reboot_into_uboot.parse(input) }
              : { method, args: agentSchemas.reconnect_serial.parse(input) };
    const { args } = request;
    const previous = this.queues.get(args.sessionId) || Promise.resolve();
    const job = previous
      .catch(() => {})
      .then(async () => {
        const lease = this.checkedLease(client, args.sessionId, args.leaseId);
        const view = this.connected(args.sessionId);
        if (view.transfer || this.automationBusy(view.id))
          throw new Error(t('SESSION_BUSY: 会话正在传输或运行脚本'));
        if (request.method === 'reconnect_serial')
          return this.sessions.reconnectSerial(view.id, lease.id);
        const buffer = this.output.get(view.id) || new OutputBuffer();
        this.output.set(view.id, buffer);
        const outputCursor = buffer.cursor;
        const marker = (action: string, text: string) => {
          const at = new Date().toISOString();
          const printable = (value: string) =>
            JSON.stringify(value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '));
          const logged = this.sessions.markAgentLog(
            view.id,
            t('[智能体 {0} {1}] {2} {3}', at, printable(lease.clientName), action, printable(text)),
          );
          return { logged, at, sessionId: view.id, outputCursor };
        };
        if (request.method === 'mark_debug_log') return marker(t('标记'), request.args.text);
        if (request.method === 'reboot_into_uboot') {
          if (view.profile.kind !== 'serial')
            throw new Error(t('NOT_SERIAL: 此操作仅支持串口会话'));
          const operation = new AbortController();
          this.bootOperations.set(view.id, operation);
          try {
            marker(t('启动中断'), t('reboot · 按键 {0}', request.args.key));
            const result = await rebootIntoUboot(request.args, {
              signal: operation.signal,
              observe: (receive) =>
                this.sessions.observeOutput((id, text, fromDevice) => {
                  if (id === view.id && fromDevice) receive(text);
                }),
              write: async (text) => {
                this.checkedLease(client, view.id, lease.id, false);
                await this.sessions.writeStrict(view.id, text, lease.id);
              },
            });
            return { sessionId: view.id, ...result, ...buffer.read(outputCursor, 65536) };
          } finally {
            this.bootOperations.delete(view.id);
          }
        }
        const keys = {
          Enter: '\r',
          Tab: '\t',
          ArrowUp: '\x1b[A',
          ArrowDown: '\x1b[B',
          ArrowRight: '\x1b[C',
          ArrowLeft: '\x1b[D',
          Backspace:
            view.profile.kind === 'serial' && view.profile.backspace === 'BS' ? '\b' : '\x7f',
          Escape: '\x1b',
          'Ctrl+C': '\x03',
        };
        const text =
          request.method === 'send_command'
            ? request.args.text + (request.args.appendEnter ? '\r' : '')
            : keys[request.args.key];
        if (request.method === 'send_command')
          marker(
            t('发送命令'),
            request.args.text.length > 1024
              ? request.args.text.slice(0, 1024) + '…'
              : request.args.text,
          );
        await this.sessions.writeStrict(view.id, text, args.leaseId);
        return {
          sent: true,
          sessionId: view.id,
          outputCursor,
          message: t('输入已发送；不代表命令执行成功'),
        };
      });
    this.queues.set(args.sessionId, job);
    try {
      return await job;
    } finally {
      if (this.queues.get(args.sessionId) === job) this.queues.delete(args.sessionId);
    }
  }
}
