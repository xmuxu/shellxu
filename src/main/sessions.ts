import { t } from '../shared/uiLanguage';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { stat as statFile } from 'node:fs/promises';
import { rename as renameFile } from 'node:fs/promises';
import iconv from 'iconv-lite';
import type {
  LocalSessionMetadata,
  Profile,
  SessionEvent,
  SessionView,
  Settings,
} from '../shared/model';
import { profileSchema } from '../shared/model';
import type { ConfigStore } from './store';
import type { CredentialVault } from './credentials';
import {
  SessionLogger,
  uniqueSessionLogFilename,
  timestampPrefix,
  type LogTimestamp,
} from './logger';
import { normalizeSerialAnsi } from './serialAnsi';
import type { Transport, TransportRegistry } from './transports/types';
import { basename, dirname, join, resolve } from 'node:path';
import { createFileSender, type FileSender, type FileTransferProtocol } from './fileTransfer';
import type { CommandHistoryStore } from './history';

type Runtime = {
  view: SessionView;
  logLabel: string;
  automaticLogger: boolean;
  manualLogDirectory?: string;
  transport?: Transport;
  abort?: AbortController;
  generation: number;
  secret?: string;
  decoder?: ReturnType<typeof iconv.getDecoder>;
  logger?: SessionLogger;
  logDay?: number;
  logClose?: Promise<void>;
  logTransition?: string[];
  cols: number;
  rows: number;
  outstanding: number;
  serialDisplay?: SerialDisplayQueue;
  fileSender?: FileSender;
  transferClearTimer?: ReturnType<typeof setTimeout>;
  displayPaused: boolean;
  pendingOutput: string;
  pendingTruncated: boolean;
  serialLineStart: boolean;
  serialEchoInputLength: number;
  serialAnsiRemainder: string;
  serialWriteTail?: Promise<void>;
  serialClosing?: Promise<void>;
  lastSerialDataAt?: number;
  localCommand?: Extract<LocalSessionMetadata, { type: 'commandStart' }>;
};
// Never throttle a UART to match renderer speed. Bound only the display copy.
class SerialDisplayQueue {
  private limit = 2 * 1024 * 1024;
  private fragments = 0;
  blocks: string[] = [];
  length = 0;
  receivedBytes = 0;
  skipped = 0;
  peak = 0;
  overflow = false;
  push(text: string, replay: boolean) {
    // Preserve the existing 8 Mi-character manual pause window during replay.
    if (replay) this.limit = 8 * 1024 * 1024;
    const before = this.skipped;
    for (let start = 0; start < text.length; ) {
      let end = Math.min(start + 16384, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      const part = text.slice(start, end);
      const last = this.blocks.length - 1;
      if (last >= 0 && this.blocks[last].length + part.length <= 16384) {
        this.blocks[last] += part;
        if (++this.fragments >= 256) {
          // Flatten ropes when a device delivers many very small packets.
          this.blocks[last] = Buffer.from(this.blocks[last], 'utf16le').toString('utf16le');
          this.fragments = 0;
        }
      } else {
        this.blocks.push(part);
        this.fragments = 0;
      }
      this.length += part.length;
      start = end;
      while (this.length > this.limit) this.skipped += this.take().length;
    }
    this.peak = Math.max(this.peak, this.length);
    if (this.skipped === before || this.overflow) return false;
    this.overflow = true;
    return true;
  }
  take() {
    const block = this.blocks.shift()!;
    this.length -= block.length;
    if (!this.length) {
      this.overflow = false;
      this.limit = 2 * 1024 * 1024;
    }
    return block;
  }
}
const localLogDay = (date: Date) =>
  date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
export type TrustPrompt = (
  host: string,
  port: number,
  fingerprint: string,
  signal: AbortSignal,
) => Promise<boolean>;
export class SessionManager {
  private inputGuard?: (id: string, owner?: string) => void;
  private outputListeners = new Set<(id: string, text: string, fromDevice: boolean) => void>();
  private stateListeners = new Set<(view: SessionView) => void>();
  setInputGuard(guard: (id: string, owner?: string) => void) {
    this.inputGuard = guard;
  }
  assertInputAllowed(id: string, owner?: string) {
    this.inputGuard?.(id, owner);
  }
  observeOutput(listener: (id: string, text: string, fromDevice: boolean) => void) {
    this.outputListeners.add(listener);
    return () => {
      this.outputListeners.delete(listener);
    };
  }
  observeState(listener: (view: SessionView) => void) {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }
  setAgentControl(id: string, control: SessionView['agentControl']) {
    const s = this.sessions.get(id);
    if (s) {
      s.view.agentControl = control;
      this.publish(s);
    }
  }
  async writeStrict(id: string, data: string, owner: string) {
    const s = this.get(id);
    if (s.view.state !== 'connected' || !s.transport)
      throw new Error(t('SESSION_DISCONNECTED: 会话未连接'));
    await this.write(id, data, owner);
  }
  private sessions = new Map<string, Runtime>();
  private loggingSettings: {
    enabled: boolean;
    directory: string;
    timestamp: LogTimestamp;
    printEmptyLines: boolean;
    dailyRotation: boolean;
  } = {
    enabled: false,
    directory: '',
    timestamp: 'datetime',
    printEmptyLines: true,
    dailyRotation: true,
  };
  private logRotationTimer?: ReturnType<typeof setTimeout>;
  private reservedLogFiles = new Set<string>();
  constructor(
    private registry: TransportRegistry,
    private store: ConfigStore,
    private vault: CredentialVault,
    private emit: (event: SessionEvent) => void,
    private trust: TrustPrompt,
    private history?: CommandHistoryStore,
  ) {}
  private holdTransfer(runtime: Runtime, status: 'completed' | 'failed') {
    const transfer = runtime.view.transfer;
    if (!transfer) return;
    if (runtime.transferClearTimer) clearTimeout(runtime.transferClearTimer);
    const endedAt = Date.now();
    runtime.view.transfer = {
      ...transfer,
      status,
      elapsedMs: Math.max(0, endedAt - (transfer.startedAt ?? endedAt)),
      errors:
        (transfer.errors ?? 0) + (status === 'failed' && transfer.status !== 'failed' ? 1 : 0),
    };
    this.publish(runtime);
    runtime.transferClearTimer = setTimeout(() => {
      runtime.transferClearTimer = undefined;
      if (runtime.view.transfer?.status === status) {
        runtime.view.transfer = undefined;
        this.publish(runtime);
      }
    }, 10000);
    runtime.transferClearTimer.unref?.();
  }
  private clearTransfer(runtime: Runtime) {
    if (runtime.transferClearTimer) clearTimeout(runtime.transferClearTimer);
    runtime.transferClearTimer = undefined;
    if (!runtime.view.transfer) return;
    runtime.view.transfer = undefined;
    this.publish(runtime);
  }
  create(input: Profile, logLabel = input.name): SessionView {
    const profile = profileSchema.parse(input);
    const previous = [...this.sessions.values()]
      .reverse()
      .find((session) => session.view.profile.id === profile.id && session.secret !== undefined);
    const view: SessionView = {
      id: randomUUID(),
      profile,
      state: 'idle',
    };
    const runtime: Runtime = {
      view,
      logLabel: logLabel.trim().slice(0, 100) || profile.name,
      automaticLogger: false,
      secret: previous?.secret,
      generation: 0,
      cols: 100,
      rows: 30,
      outstanding: 0,
      serialDisplay: profile.kind === 'serial' ? new SerialDisplayQueue() : undefined,
      displayPaused: false,
      pendingOutput: '',
      pendingTruncated: false,
      serialLineStart: true,
      serialEchoInputLength: 0,
      serialAnsiRemainder: '',
    };
    this.sessions.set(view.id, runtime);
    this.startConfiguredLog(runtime);
    return structuredClone(view);
  }
  async configureLogging(settings: Settings) {
    this.history?.configure(settings.localHistoryLimit);
    this.historyEnabled = settings.localHistoryEnabled;
    const next = {
      enabled: settings.loggingEnabled,
      directory: settings.logDirectory,
      timestamp: settings.logTimestamp,
      printEmptyLines: settings.logPrintEmptyLines,
      dailyRotation: settings.logDailyRotation,
    };
    const writerUnchanged =
      next.enabled === this.loggingSettings.enabled &&
      next.directory === this.loggingSettings.directory &&
      next.timestamp === this.loggingSettings.timestamp &&
      next.printEmptyLines === this.loggingSettings.printEmptyLines;
    if (writerUnchanged && next.dailyRotation === this.loggingSettings.dailyRotation) return;
    this.loggingSettings = next;
    this.scheduleLogRotation();
    if (writerUnchanged) {
      if (next.dailyRotation) this.rotateDailyLogs();
      return;
    }
    const closings: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      const previousLogger = session.logger;
      session.logger = undefined;
      session.automaticLogger = false;
      session.view.logging = undefined;
      session.logDay = undefined;
      this.startConfiguredLog(session);
      this.publish(session);
      if (previousLogger) {
        const closing = previousLogger
          .close()
          .finally(() => this.releaseLogFile(previousLogger.file));
        closings.push(this.trackLogClose(session, closing));
      }
    }
    await Promise.all(closings);
  }
  private scheduleLogRotation() {
    if (this.logRotationTimer) clearTimeout(this.logRotationTimer);
    this.logRotationTimer = undefined;
    const policy = this.loggingSettings;
    if (!policy.enabled || !policy.directory || !policy.dailyRotation) return;
    const now = new Date();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    this.logRotationTimer = setTimeout(
      () => {
        this.logRotationTimer = undefined;
        this.rotateDailyLogs();
        this.scheduleLogRotation();
      },
      Math.max(1, midnight.getTime() - now.getTime()),
    );
    this.logRotationTimer.unref?.();
  }
  rotateDailyLogs(now = new Date()) {
    const policy = this.loggingSettings;
    if (!policy.enabled || !policy.directory || !policy.dailyRotation) return;
    const day = localLogDay(now);
    for (const session of this.sessions.values()) {
      const previous = session.logger;
      if (!previous || !session.automaticLogger || (session.logDay && session.logDay >= day))
        continue;
      this.startConfiguredLog(session, now);
      if (session.logger === previous) continue;
      const closing = previous.close().finally(() => this.releaseLogFile(previous.file));
      this.trackLogClose(session, closing);
      this.publish(session);
    }
  }
  private trackLogClose(session: Runtime, closing: Promise<void>) {
    const previous = session.logClose;
    const pending = Promise.all([previous, closing]).then(() => {});
    session.logClose = pending;
    void pending.then(
      () => {
        if (session.logClose === pending) session.logClose = undefined;
      },
      () => {
        if (session.logClose === pending) session.logClose = undefined;
      },
    );
    return pending;
  }
  private historyEnabled = true;
  private logFileKey(file: string) {
    return resolve(file).toLocaleLowerCase('en-US');
  }
  private reserveLogFile(file: string) {
    const key = this.logFileKey(file);
    if (this.reservedLogFiles.has(key))
      throw new Error(t('此日志文件正由其他会话使用，请选择不同文件。'));
    this.reservedLogFiles.add(key);
  }
  private releaseLogFile(file: string) {
    this.reservedLogFiles.delete(this.logFileKey(file));
  }
  private startConfiguredLog(session: Runtime, now = new Date()) {
    const policy = this.loggingSettings;
    if (!policy.enabled || !policy.directory) return;
    const filename = uniqueSessionLogFilename(session.logLabel, now, (candidate) => {
      const filePath = join(policy.directory, candidate);
      const key = this.logFileKey(filePath);
      return !this.reservedLogFiles.has(key) && !existsSync(filePath);
    });
    const file = join(policy.directory, filename);
    this.reserveLogFile(file);
    const logger = new SessionLogger(
      file,
      () => {
        if (session.logger !== logger) return;
        session.logger = undefined;
        session.automaticLogger = false;
        session.view.logging = undefined;
        this.releaseLogFile(logger.file);
        this.publish(session);
        this.emit({
          type: 'notice',
          id: session.view.id,
          message: t('日志写入失败或积压过多，已停止记录。终端连接不受影响。'),
        });
      },
      policy.timestamp,
      false,
      policy.printEmptyLines,
    );
    session.logger = logger;
    session.automaticLogger = true;
    session.logDay = localLogDay(now);
    session.view.logging = file;
  }
  private startManualLog(session: Runtime) {
    const directory = session.manualLogDirectory;
    if (!directory) return;
    const filename = uniqueSessionLogFilename(session.logLabel, new Date(), (candidate) => {
      const filePath = join(directory, candidate);
      return !this.reservedLogFiles.has(this.logFileKey(filePath)) && !existsSync(filePath);
    });
    const file = join(directory, filename);
    this.reserveLogFile(file);
    const logger = this.makeLogger(
      session,
      file,
      this.loggingSettings.timestamp === 'none' ? 'datetime' : this.loggingSettings.timestamp,
    );
    session.logger = logger;
    session.automaticLogger = false;
    session.view.logging = file;
    this.publish(session);
  }
  private stopConfiguredLog(session: Runtime) {
    const logger = session.logger;
    if (!logger) return session.logClose;
    session.logger = undefined;
    session.automaticLogger = false;
    session.logDay = undefined;
    session.view.logging = undefined;
    const closing = logger.close().finally(() => this.releaseLogFile(logger.file));
    const pending = this.trackLogClose(session, closing);
    this.publish(session);
    return pending;
  }
  async renameLogLabel(id: string, label: string) {
    const session = this.get(id);
    const nextLabel = label.trim().slice(0, 100);
    if (!nextLabel || nextLabel === session.logLabel) return;
    const previousLogger = session.logger && session.automaticLogger ? session.logger : undefined;
    session.logLabel = nextLabel;
    if (previousLogger) {
      // Buffer output while the active log is closed and its path is changed.
      session.logTransition = [];
      session.logger = undefined;
      session.automaticLogger = false;
      session.view.logging = undefined;
      await previousLogger.close();
      this.releaseLogFile(previousLogger.file);
      if (!this.sessions.has(id)) return;
      const policy = this.loggingSettings;
      let nextLogger: SessionLogger | undefined;
      if (policy.enabled && policy.directory) {
        const filename = uniqueSessionLogFilename(nextLabel, new Date(), (candidate) => {
          const filePath = join(policy.directory, candidate);
          return !this.reservedLogFiles.has(this.logFileKey(filePath)) && !existsSync(filePath);
        });
        const nextFile = join(policy.directory, filename);
        this.reserveLogFile(nextFile);
        let append = false;
        try {
          await renameFile(previousLogger.file, nextFile);
          append = true;
        } catch (error) {
          this.releaseLogFile(nextFile);
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT') {
            this.emit({
              type: 'notice',
              id,
              message: t('无法重命名现有日志文件，将从新文件继续记录。'),
            });
          }
          // The old log may have been removed externally; start a fresh file at the new label.
          const fallback = uniqueSessionLogFilename(nextLabel, new Date(), (candidate) => {
            const filePath = join(policy.directory, candidate);
            return !this.reservedLogFiles.has(this.logFileKey(filePath)) && !existsSync(filePath);
          });
          const fallbackFile = join(policy.directory, fallback);
          this.reserveLogFile(fallbackFile);
          nextLogger = this.makeLogger(session, fallbackFile, policy.timestamp);
        }
        if (!nextLogger) nextLogger = this.makeLogger(session, nextFile, policy.timestamp, append);
        session.logger = nextLogger;
        session.automaticLogger = true;
        session.view.logging = nextLogger.file;
      }
      const pending = session.logTransition;
      session.logTransition = undefined;
      for (const data of pending ?? []) session.logger?.write(data);
      this.publish(session);
    }
  }
  private makeLogger(session: Runtime, file: string, timestamp: LogTimestamp, append = false) {
    const logger = new SessionLogger(
      file,
      () => {
        if (session.logger !== logger) return;
        session.logger = undefined;
        session.automaticLogger = false;
        session.view.logging = undefined;
        this.releaseLogFile(logger.file);
        this.publish(session);
        this.emit({
          type: 'notice',
          id: session.view.id,
          message: t('日志写入失败或积压过多，已停止记录。终端连接不受影响。'),
        });
      },
      timestamp,
      append,
      this.loggingSettings.printEmptyLines,
    );
    return logger;
  }
  private get(id: string) {
    const session = this.sessions.get(id);
    if (!session) throw new Error(t('会话不存在'));
    return session;
  }
  private publish(s: Runtime) {
    for (const listener of this.stateListeners) listener(structuredClone(s.view));
    this.emit({ type: 'state', session: structuredClone(s.view) });
  }
  private emitOutput(s: Runtime, data: string, replay = false) {
    if (s.view.profile.kind === 'serial') {
      const normalized = normalizeSerialAnsi(data, s.serialAnsiRemainder);
      s.serialAnsiRemainder = normalized.remainder;
      data = normalized.text;
    }
    if (!data) return;
    const queue = s.serialDisplay;
    if (queue && (queue.length || s.outstanding + data.length > 256 * 1024)) {
      if (queue.push(data, replay))
        this.emit({
          type: 'notice',
          id: s.view.id,
          message: t('串口显示积压过多，已跳过部分屏幕输出。日志记录独立处理。'),
        });
      this.drainSerialDisplay(s, queue);
      return;
    }
    s.outstanding += data.length;
    if (s.outstanding > 256 * 1024) s.transport?.pause();
    this.emit({ type: 'data', id: s.view.id, data });
  }
  private drainSerialDisplay(s: Runtime, queue: SerialDisplayQueue) {
    if (s.outstanding >= 64 * 1024) return;
    while (queue.length && s.outstanding < 240 * 1024) {
      const data = queue.take();
      s.outstanding += data.length;
      this.emit({ type: 'data', id: s.view.id, data });
    }
  }
  serialStats(id: string) {
    const s = this.get(id);
    const q = s.serialDisplay;
    if (q)
      return {
        receivedBytes: q.receivedBytes,
        pendingChars: q.length,
        peakPendingChars: q.peak,
        skippedChars: q.skipped,
        peakLogBytes: s.logger?.peakQueued,
      };
  }
  private timestamp(s: Runtime, data: string) {
    const profile = s.view.profile;
    if (profile.kind !== 'serial' || profile.timestamp === 'none') return data;
    let result = '';
    const lineBreaks = /[\r\n]/g;
    let index = 0;
    while (index < data.length) {
      const char = data[index];
      if (s.serialLineStart && char !== '\r' && char !== '\n') {
        result += timestampPrefix(new Date(), profile.timestamp);
        s.serialLineStart = false;
      }
      if (char === '\r' || char === '\n') {
        result += char;
        index++;
        s.serialLineStart = true;
      } else {
        lineBreaks.lastIndex = index;
        const end = lineBreaks.exec(data)?.index ?? data.length;
        result += data.slice(index, end);
        index = end;
        s.serialLineStart = false;
      }
    }
    return result;
  }
  private output(s: Runtime, input: string, fromDevice = true) {
    if (!input) return;
    for (const listener of this.outputListeners) listener(s.view.id, input, fromDevice);
    const data = this.timestamp(s, input);
    if (fromDevice) {
      if (s.logTransition) s.logTransition.push(input);
      else {
        if (
          this.loggingSettings.dailyRotation &&
          s.automaticLogger &&
          s.logDay &&
          localLogDay(new Date()) > s.logDay
        )
          this.rotateDailyLogs();
        s.logger?.write(input);
      }
    }
    if (!s.displayPaused) return this.emitOutput(s, data);
    s.pendingOutput += data;
    const limit = 8 * 1024 * 1024;
    if (s.pendingOutput.length > limit) {
      s.pendingOutput = s.pendingOutput.slice(-limit);
      if (!s.pendingTruncated) {
        s.pendingTruncated = true;
        this.emit({
          type: 'notice',
          id: s.view.id,
          message: t('暂停期间输出超过 8 MB，较早的屏幕内容已丢弃；文本日志不受影响。'),
        });
      }
    }
  }
  async connect(id: string, secret?: string) {
    const s = this.get(id);
    if (s.view.state === 'connecting' || s.view.state === 'connected')
      throw new Error(t('会话正在连接或已连接'));
    const generation = ++s.generation;
    const abort = new AbortController();
    s.abort = abort;
    const current = () =>
      this.sessions.has(id) && s.generation === generation && !abort.signal.aborted;
    s.view.state = 'connecting';
    s.view.error = undefined;
    s.view.exitCode = undefined;
    s.serialLineStart = true;
    s.serialAnsiRemainder = '';
    s.lastSerialDataAt = undefined;
    this.publish(s);
    const p = s.view.profile;
    try {
      if (s.serialClosing) await s.serialClosing;
      if (s.logClose) await s.logClose;
      if (!current()) return;
      if (!s.logger) {
        if (s.manualLogDirectory) this.startManualLog(s);
        else this.startConfiguredLog(s);
      }
      if (secret !== undefined) s.secret = secret;
      if (p.kind === 'ssh' && s.secret === undefined && p.remember)
        s.secret = await this.vault.get(p.id);
      if (!current()) return;
      s.decoder = iconv.getDecoder(p.encoding);
      const transport = await this.registry.open(p, {
        cols: s.cols,
        rows: s.rows,
        secret: s.secret,
        signal: abort.signal,
        onData: (data) => {
          if (!current()) return;
          if (s.serialDisplay && data.length) {
            s.serialDisplay.receivedBytes += data.length;
            s.lastSerialDataAt = Date.now();
          }
          if (s.fileSender) s.fileSender.consume(data);
          else this.output(s, s.decoder!.write(data));
        },
        onNotice: (message) => {
          if (current()) this.emit({ type: 'notice', id, message });
        },
        onTransfer: (transfer) => {
          if (!current()) return;
          if (transfer) {
            if (s.transferClearTimer) clearTimeout(s.transferClearTimer);
            s.transferClearTimer = undefined;
            s.view.transfer = transfer;
            this.publish(s);
          } else if (s.view.transfer) {
            const previous = s.view.transfer;
            if (previous.status === 'failed') this.holdTransfer(s, 'failed');
            else if (previous.total > 0 && previous.transferred >= previous.total)
              this.holdTransfer(s, 'completed');
            else {
              if (s.transferClearTimer) clearTimeout(s.transferClearTimer);
              s.transferClearTimer = undefined;
              s.view.transfer = undefined;
              this.publish(s);
            }
          }
        },
        onMetadata: (metadata) => {
          if (!current() || p.kind !== 'local') return;
          if (metadata.type === 'cwd') {
            s.view.currentCwd = metadata.cwd;
            s.view.integration = metadata.integration;
          } else if (metadata.type === 'commandStart') {
            s.localCommand = metadata;
            s.view.activeCommand = metadata.command;
            s.view.currentCwd = metadata.cwd;
          } else {
            const command = s.localCommand;
            s.localCommand = undefined;
            s.view.activeCommand = undefined;
            if (command && this.historyEnabled && p.historyEnabled) {
              const duration = Math.max(
                0,
                new Date(metadata.endedAt).getTime() - new Date(command.startedAt).getTime(),
              );
              void this.history
                ?.add({
                  command: command.command,
                  shell: p.shell,
                  cwd: command.cwd,
                  duration,
                  exitCode: metadata.exitCode,
                  accuracy: command.accuracy,
                })
                .catch(() =>
                  this.emit({ type: 'notice', id, message: t('命令历史保存失败，终端不受影响。') }),
                );
            }
          }
          this.publish(s);
        },
        onClose: (error, details) => {
          if (!current()) return;
          const tail = s.decoder?.end();
          if (tail) this.output(s, tail);
          if (s.displayPaused) this.resumeDisplay(s);
          s.decoder = undefined;
          ++s.generation;
          s.transport = undefined;
          s.view.state = s.view.state === 'connecting' ? 'failed' : 'disconnected';
          s.view.transfer = undefined;
          s.view.exitCode = details?.exitCode;
          s.view.activeCommand = undefined;
          s.localCommand = undefined;
          s.view.error = error ? this.errorMessage(error, s.secret) : undefined;
          void this.stopConfiguredLog(s);
          this.publish(s);
        },
        verifyHost: async (key) => {
          if (p.kind !== 'ssh') return false;
          const fingerprint =
            'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
          const known = this.store.knownHost(p.host, p.port);
          if (known && known !== fingerprint)
            throw new Error(
              t(
                '主机指纹已变化，连接被阻止。原指纹：{0}；当前指纹：{1}。请联系管理员核实。',
                known,
                fingerprint,
              ),
            );
          if (known) return current();
          const accepted = await this.trust(p.host, p.port, fingerprint, abort.signal);
          if (!current() || !accepted) return false;
          await this.store.trustHost(p.host, p.port, fingerprint);
          return current();
        },
      });
      if (!current() || s.view.state !== 'connecting') {
        transport.close();
        return;
      }
      s.transport = transport;
      s.view.state = 'connected';
      transport.resize?.(s.cols, s.rows);
      if (!s.serialDisplay && s.outstanding > 256 * 1024) transport.pause();
      this.publish(s);
    } catch (error) {
      if (!current()) return;
      s.view.state = 'failed';
      s.view.error = this.errorMessage(error, s.secret);
      s.decoder = undefined;
      abort.abort(); // Dismiss pending trust prompts if the remote endpoint closes during verification.
      void this.stopConfiguredLog(s);
      this.publish(s);
    }
  }
  private errorMessage(error: unknown, secret?: string) {
    let message = error instanceof Error ? error.message : t('连接失败');
    if (secret) message = message.split(secret).join(t('[已隐藏]'));
    if (/All configured authentication methods failed/.test(message))
      return t('SSH 认证失败，请检查用户名、密码或私钥');
    if (/Timed out|timeout/i.test(message)) return t('连接超时，请检查地址、端口和网络');
    if (/ECONNREFUSED/.test(message)) return t('目标拒绝连接，请检查地址、端口和 SSH 服务');
    if (/Access denied|Resource busy|cannot lock/i.test(message))
      return t('串口被占用或无访问权限，请关闭其他串口工具后重试');
    if (/ENOENT/.test(message)) return t('设备或私钥文件不存在，请检查配置');
    return message.slice(0, 2000);
  }
  disconnect(id: string) {
    const s = this.get(id);
    if (s.displayPaused) this.resumeDisplay(s);
    s.fileSender?.cancel();
    s.fileSender = undefined;
    s.view.transfer = undefined;
    ++s.generation;
    const closing = s.transport?.close();
    if (closing) s.serialClosing = closing;
    s.abort?.abort();
    s.transport = undefined;
    const tail = s.decoder?.end();
    s.decoder = undefined;
    if (tail) this.output(s, tail);
    s.view.state = 'disconnected';
    s.view.error = undefined;
    void this.stopConfiguredLog(s);
    this.publish(s);
  }
  serialStatus(id: string) {
    const { view, lastSerialDataAt } = this.get(id);
    const p = view.profile;
    if (p.kind !== 'serial') throw new Error(t('NOT_SERIAL: 会话不是串口'));
    return {
      sessionId: id,
      state: view.state,
      error: view.error,
      port: p.path,
      baudRate: p.baudRate,
      dataBits: p.dataBits,
      stopBits: p.stopBits,
      parity: p.parity,
      flowControl: p.flowControl,
      encoding: p.encoding,
      newline: p.newline,
      localEcho: p.localEcho,
      backspace: p.backspace,
      lastReceivedAt: lastSerialDataAt ?? null,
    };
  }
  async reconnectSerial(id: string, owner: string) {
    this.assertInputAllowed(id, owner);
    const s = this.get(id);
    if (s.view.profile.kind !== 'serial') throw new Error(t('NOT_SERIAL: 会话不是串口'));
    this.disconnect(id);
    await this.connect(id);
    if (s.view.state !== 'connected')
      throw new Error(`RECONNECT_FAILED: ${s.view.error || t('连接已取消')}`);
    return this.serialStatus(id);
  }
  markAgentLog(id: string, marker: string) {
    const s = this.get(id);
    if (s.automaticLogger && s.logDay && localLogDay(new Date()) > s.logDay) this.rotateDailyLogs();
    const line = `\r\n${marker}\r\n`;
    if (s.logTransition) s.logTransition.push(line);
    else s.logger?.write(line);
    return Boolean(s.logger || s.logTransition);
  }
  async close(id: string) {
    const s = this.sessions.get(id);
    // Closing a tab can be triggered twice by a rapid click or a stale UI event.
    // Treat teardown as idempotent so the race cannot surface “会话不存在” to the user.
    if (!s) return;
    if (s.transferClearTimer) clearTimeout(s.transferClearTimer);
    this.disconnect(id);
    this.sessions.delete(id);
    if (s.serialClosing) await s.serialClosing;
    if (s.logClose) await s.logClose;
    if (s.logger) await this.stopConfiguredLog(s);
    s.secret = undefined;
  }
  async shutdown() {
    if (this.logRotationTimer) clearTimeout(this.logRotationTimer);
    this.logRotationTimer = undefined;
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }
  active() {
    return [...this.sessions.values()]
      .filter((s) => ['connecting', 'connected'].includes(s.view.state))
      .map((s) => s.view);
  }
  view(id: string) {
    return structuredClone(this.get(id).view);
  }
  label(id: string) {
    return this.get(id).logLabel;
  }
  async write(
    id: string,
    data: string,
    owner?: string,
    options?: { preserveNewlines?: boolean; signal?: AbortSignal },
  ) {
    options?.signal?.throwIfAborted();
    this.assertInputAllowed(id, owner);
    // Renderer teardown can deliver a final input event after the session was removed.
    // Ignore that stale event instead of surfacing a user-facing "session not found" toast.
    const s = this.sessions.get(id);
    if (!s) return;
    if (s.view.state !== 'connected' || !s.transport) return;
    if (s.fileSender) throw new Error(t('文件传输期间不能发送终端输入'));
    if (s.view.profile.kind === 'serial') {
      const p = s.view.profile;
      const newline = { CR: '\r', LF: '\n', CRLF: '\r\n' }[p.newline];
      const text = options?.preserveNewlines ? data : data.replace(/\r\n|\r|\n/g, newline);
      const transport = s.transport;
      const generation = s.generation;
      const send = async () => {
        options?.signal?.throwIfAborted();
        if (s.generation !== generation || s.transport !== transport) return;
        this.assertInputAllowed(id, owner);
        if (s.fileSender) throw new Error(t('文件传输期间不能发送终端输入'));
        await transport.write(iconv.encode(text, p.encoding));
        if (p.localEcho && s.generation === generation) this.echoSerialInput(s, text);
      };
      const pending = s.serialWriteTail ? s.serialWriteTail.catch(() => {}).then(send) : send();
      s.serialWriteTail = pending;
      try {
        await pending;
      } finally {
        if (s.serialWriteTail === pending) s.serialWriteTail = undefined;
      }
    } else await s.transport.write(iconv.encode(data, s.view.profile.encoding));
  }
  private echoSerialInput(s: Runtime, text: string) {
    if (text.startsWith('\x1b')) return;
    let echo = '';
    for (let index = 0; index < text.length; index++) {
      const character = text[index];
      if (character === '\r' || character === '\n') {
        if (character === '\r' && text[index + 1] === '\n') index++;
        // The device normally emits the actual line feed with its response. Echoing LF here
        // as well would create an empty line when local echo is enabled.
        echo += '\r';
        s.serialEchoInputLength = 0;
      } else if (character === '\x7f' || character === '\x08') {
        if (s.serialEchoInputLength > 0) {
          echo += '\b \b';
          s.serialEchoInputLength--;
        }
      } else if (character >= ' ') {
        echo += character;
        s.serialEchoInputLength++;
      }
    }
    if (echo) this.output(s, echo, false);
  }
  resize(id: string, cols: number, rows: number) {
    // ResizeObserver may race with closing a pane; late dimensions are intentionally ignored.
    const s = this.sessions.get(id);
    if (!s) return;
    s.cols = cols;
    s.rows = rows;
    s.transport?.resize?.(cols, rows);
  }
  ack(id: string, count: number) {
    const s = this.sessions.get(id);
    if (!s) return;
    s.outstanding = Math.max(0, s.outstanding - count);
    if (s.serialDisplay) return this.drainSerialDisplay(s, s.serialDisplay);
    if (s.outstanding < 64 * 1024) s.transport?.resume();
  }
  async sendBreak(id: string) {
    this.assertInputAllowed(id);
    const s = this.get(id);
    if (s.view.state !== 'connected' || !s.transport?.sendBreak) throw new Error(t('请先连接串口'));
    await s.transport.sendBreak();
  }
  togglePause(id: string) {
    const s = this.get(id);
    if (s.view.profile.kind !== 'serial' || s.view.state !== 'connected')
      throw new Error(t('请先连接串口'));
    if (s.displayPaused) {
      this.resumeDisplay(s);
      this.publish(s);
      return false;
    }
    s.displayPaused = true;
    s.view.displayPaused = true;
    this.publish(s);
    return true;
  }
  private resumeDisplay(s: Runtime) {
    s.displayPaused = false;
    s.view.displayPaused = undefined;
    const pending = s.pendingOutput;
    s.pendingOutput = '';
    s.pendingTruncated = false;
    this.emitOutput(s, pending, true);
  }
  async sendFile(id: string, file: string, protocol: FileTransferProtocol) {
    this.assertInputAllowed(id);
    const s = this.get(id);
    if (s.view.profile.kind !== 'serial' || s.view.state !== 'connected' || !s.transport)
      throw new Error(t('请先连接串口'));
    if (s.fileSender) throw new Error(t('已有文件正在发送'));
    const fileInfo = await statFile(file);
    this.assertInputAllowed(id);
    if (s.transferClearTimer) clearTimeout(s.transferClearTimer);
    s.transferClearTimer = undefined;
    const startedAt = Date.now();
    let latest: SessionView['transfer'];
    const printSummary = (result: '完成' | '已取消' | '失败', error?: unknown) => {
      const transfer = latest!;
      const elapsed = Math.max(1, Date.now() - startedAt);
      const transferred = result === '完成' ? fileInfo.size : transfer.transferred;
      const percent = fileInfo.size
        ? Math.floor((transferred / fileInfo.size) * 100)
        : result === '完成'
          ? 100
          : 0;
      const seconds = Math.floor(elapsed / 1000);
      const duration = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map((value) => String(value).padStart(2, '0'))
        .join(':');
      const text = t(
        '\r\n{0} 上传{1}：{2} | {3}% | {4} / {5} 字节 | {6} 字节/秒 | {7} | 错误 {8}{9}\r\n',
        protocol.toUpperCase(),
        t(result),
        basename(file),
        percent,
        transferred,
        fileInfo.size,
        Math.round((transferred * 1000) / elapsed),
        duration,
        (transfer.errors ?? 0) + (result === '失败' ? 1 : 0),
        error ? ` | ${String(error)}` : '',
      );
      s.logger?.write(text);
      this.resumeDisplay(s);
      this.emitOutput(s, text);
    };
    const sender = createFileSender(
      protocol,
      file,
      (data) => s.transport!.write(data),
      (progress) => {
        if (!s.view.transfer) return;
        const elapsedMs = Math.max(1, Date.now() - startedAt);
        s.view.transfer = {
          ...s.view.transfer,
          ...progress,
          startedAt,
          elapsedMs,
          bytesPerSecond: Math.round((progress.transferred * 1000) / elapsedMs),
          status: 'transferring',
        };
        latest = s.view.transfer;
        this.publish(s);
      },
    );
    s.fileSender = sender;
    s.view.transfer = {
      protocol,
      direction: 'upload',
      fileName: basename(file),
      transferred: 0,
      total: fileInfo.size,
      startedAt,
      elapsedMs: 0,
      bytesPerSecond: 0,
      errors: 0,
      status: 'transferring',
    };
    latest = s.view.transfer;
    this.publish(s);
    try {
      await sender.run();
      printSummary('完成');
      this.clearTransfer(s);
    } catch (error) {
      const cancelled = /取消/.test(String(error));
      printSummary(cancelled ? '已取消' : '失败', cancelled ? undefined : error);
      this.clearTransfer(s);
      if (cancelled) return;
      throw error;
    } finally {
      if (s.fileSender === sender) {
        s.fileSender = undefined;
      }
    }
  }
  cancelFile(id: string) {
    const session = this.get(id);
    session.fileSender?.cancel();
    session.transport?.cancelTransfer?.();
    this.clearTransfer(session);
  }
  async toggleLog(id: string, chooseFile: () => Promise<string | undefined>) {
    const s = this.get(id);
    if (s.logger || s.manualLogDirectory) {
      const logger = s.logger;
      if (logger) {
        await logger.close();
        this.releaseLogFile(logger.file);
      }
      s.logger = undefined;
      s.automaticLogger = false;
      s.manualLogDirectory = undefined;
      s.view.logging = undefined;
      this.publish(s);
      return;
    }
    const file = await chooseFile();
    if (!file || !this.sessions.has(id)) return;
    this.reserveLogFile(file);
    const logger = new SessionLogger(
      file,
      () => {
        if (s.logger !== logger) return;
        s.logger = undefined;
        s.view.logging = undefined;
        this.releaseLogFile(logger.file);
        this.publish(s);
        this.emit({
          type: 'notice',
          id,
          message: t('日志写入失败或积压过多，已停止记录。终端连接不受影响。'),
        });
      },
      this.loggingSettings.timestamp,
      false,
      this.loggingSettings.printEmptyLines,
    );
    s.logger = logger;
    s.automaticLogger = false;
    s.manualLogDirectory = dirname(file);
    s.view.logging = file;
    this.publish(s);
    return file;
  }
}
