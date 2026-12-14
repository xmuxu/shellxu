import { t } from '../shared/uiLanguage';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  constants,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
  createWriteStream,
} from 'node:fs';
import {
  access,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import net, { type Server, type Socket } from 'node:net';
import path from 'node:path';
import { automationOutputFolder, automationScriptTypes } from '../shared/model';
import { findAutomationPython, pythonBootstrap } from './automationPython';
import { AutomationSessionOutput } from './automationSessionOutput';
import type { SessionManager } from './sessions';
import type {
  AutomationRunEvent,
  AutomationPythonRuntime,
  AutomationScriptInfo,
  AutomationScriptLanguage,
  SessionEvent,
} from '../shared/model';

const scriptNamePattern = /^[\p{L}\p{N}_ -]{1,60}$/u;
const maxScriptBytes = 1024 * 1024;
const windowsPowerShell = () =>
  path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
const languageForPath = (file: string) =>
  (Object.keys(automationScriptTypes) as AutomationScriptLanguage[]).find(
    (language) => automationScriptTypes[language].extension === path.extname(file).toLowerCase(),
  );
const scriptBootstrap = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8
$pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', $env:SHELLXU_AUTOMATION_PIPE, [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::None)
$pipe.Connect(10000)
$script:shxReader = [System.IO.StreamReader]::new($pipe, $utf8, $false, 1024, $true)
$script:shxWriter = [System.IO.StreamWriter]::new($pipe, $utf8, 1024, $true)
$script:shxWriter.AutoFlush = $true
function Invoke-ShellXuRequest($Payload) {
  $request = $Payload | ConvertTo-Json -Compress
  $script:shxWriter.WriteLine($request)
  $replyText = $script:shxReader.ReadLine()
  if ([string]::IsNullOrEmpty($replyText)) { throw 'ShellXu 发送通道已关闭' }
  $reply = $replyText | ConvertFrom-Json
  if (-not $reply.ok) { throw [string]$reply.error }
  $reply.result
}
function SendCommand {
  [CmdletBinding()]
  param([Parameter(Mandatory = $true, Position = 0)][string]$Text)
  $null = Invoke-ShellXuRequest @{ text = $Text }
}
function SendText {
  param([Parameter(Mandatory = $true)][string]$Text)
  Invoke-ShellXuRequest @{ type = 'sendText'; text = $Text }
}
function ReadOutput {
  param([long]$FromCursor = 0)
  Invoke-ShellXuRequest @{ type = 'readOutput'; fromCursor = $FromCursor }
}
function WaitForOutput {
  param([Parameter(Mandatory = $true)][string]$Text, [int]$TimeoutMs = 5000, [Nullable[long]]$FromCursor)
  Invoke-ShellXuRequest @{ type = 'waitForOutput'; text = $Text; timeoutMs = $TimeoutMs; fromCursor = $FromCursor }
}
$exitCode = 0
try {
  . $env:SHELLXU_AUTOMATION_SCRIPT | Out-String -Stream | ForEach-Object { [Console]::WriteLine($_); [Console]::Out.Flush() }
  if ($null -ne $LASTEXITCODE) { $exitCode = [int]$LASTEXITCODE }
} catch {
  [Console]::Error.WriteLine($_.ToString())
  $exitCode = 1
} finally {
  if ($script:shxWriter) { $script:shxWriter.WriteLine('{"type":"done"}') }
  if ($script:shxWriter) { $script:shxWriter.Dispose() }
  if ($script:shxReader) { $script:shxReader.Dispose() }
  if ($pipe) { $pipe.Dispose() }
}
exit $exitCode
`;

export function normalizeAutomationScriptName(input: string) {
  const name = input
    .trim()
    .replace(/\.(ps1|py)$/i, '')
    .trim();
  if (!scriptNamePattern.test(name))
    throw new Error(t('脚本名称仅支持中文、英文、数字、空格、连字符和下划线，最多 60 个字符'));
  return name;
}

export class AutomationScriptStore {
  readonly directory: string;
  private references: Record<AutomationScriptLanguage, Record<string, string>> = {
    powershell: Object.create(null),
    python: Object.create(null),
  };
  private readonly indexFile: string;
  lastSaveDirectory = '';
  constructor(dataDirectory: string) {
    this.indexFile = path.join(dataDirectory, 'script-locations.json');
    if (existsSync(this.indexFile)) {
      const index = JSON.parse(readFileSync(this.indexFile, 'utf8'));
      Object.assign(this.references.powershell, index.files);
      Object.assign(this.references.python, index.pythonFiles);
      this.lastSaveDirectory = index.lastSaveDirectory || '';
    }
    this.directory = path.join(dataDirectory, 'scripts');
  }
  private file(name: string, language: AutomationScriptLanguage) {
    if (this.references[language][name]) return this.references[language][name];
    return path.join(
      this.directory,
      `${normalizeAutomationScriptName(name)}${automationScriptTypes[language].extension}`,
    );
  }
  async list(): Promise<AutomationScriptInfo[]> {
    await mkdir(this.directory, { recursive: true });
    const files = await readdir(this.directory, { withFileTypes: true });
    const scripts: AutomationScriptInfo[] = [];
    for (const entry of files) {
      if (!entry.isFile()) continue;
      try {
        const language = languageForPath(entry.name);
        if (!language) continue;
        const name = normalizeAutomationScriptName(path.basename(entry.name));
        if (this.references[language][name]) continue;
        const file = path.join(this.directory, entry.name);
        await access(file, constants.R_OK);
        const details = await stat(file);
        scripts.push({ name, language, updatedAt: details.mtimeMs });
      } catch {
        // Ignore scripts with names that cannot safely be addressed by the UI.
      }
    }
    for (const language of Object.keys(this.references) as AutomationScriptLanguage[]) {
      for (const [name, file] of Object.entries(this.references[language])) {
        try {
          const details = await stat(file);
          if (!details.isFile()) continue;
          await access(file, constants.R_OK);
          scripts.push({ name, language, updatedAt: details.mtimeMs });
        } catch {
          // Keep the path so it can reappear when a removable or network drive returns.
        }
      }
    }
    return scripts.sort(
      (a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name, 'zh-CN'),
    );
  }
  async read(name: string, language: AutomationScriptLanguage = 'powershell') {
    try {
      return await this.readScript(this.file(name, language), language);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code || '';
      if (['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM'].includes(code))
        throw new Error(t('脚本文件已移走、删除或暂时无法访问'));
      throw error;
    }
  }
  private async readScript(file: string, language: AutomationScriptLanguage) {
    if (language === 'powershell') return (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
    const bytes = await readFile(file);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error(t('请将 Python 脚本保存为 UTF-8 后再打开'));
    }
  }
  async save(name: string, content: string, language: AutomationScriptLanguage = 'powershell') {
    const normalized = normalizeAutomationScriptName(name);
    const file = this.file(normalized, language);
    await mkdir(this.directory, { recursive: true });
    await this.writeScript(file, content, language);
    return { name: normalized, language, updatedAt: (await stat(file)).mtimeMs };
  }
  private async writeScript(file: string, content: string, language: AutomationScriptLanguage) {
    if (Buffer.byteLength(content, 'utf8') > maxScriptBytes)
      throw new Error(t('脚本文件不能超过 1 MB'));
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const source = language === 'powershell' ? '\uFEFF' + content : content;
      await writeFile(temporary, source, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
  private persistLocations() {
    const tmp = this.indexFile + '.tmp';
    writeFileSync(
      tmp,
      JSON.stringify({
        files: this.references.powershell,
        pythonFiles: this.references.python,
        lastSaveDirectory: this.lastSaveDirectory,
      }),
    );
    renameSync(tmp, this.indexFile);
  }
  async saveAs(file: string, content: string, language: AutomationScriptLanguage = 'powershell') {
    if (languageForPath(file) !== language)
      throw new Error(t('请选择 {0} 文件', automationScriptTypes[language].extension));
    await this.writeScript(file, content, language);
    const script = await this.importFile(file);
    this.lastSaveDirectory = path.dirname(file);
    this.persistLocations();
    return script;
  }
  async importFile(source: string) {
    const language = languageForPath(source);
    if (!language) throw new Error(t('仅支持导入 .ps1 和 .py 脚本'));
    const original =
      path
        .basename(source, path.extname(source))
        .replace(/[^\p{L}\p{N}_ -]/gu, '_')
        .slice(0, 55)
        .trim() || t('脚本');
    const content = await this.readScript(source, language);
    if (Buffer.byteLength(content) > maxScriptBytes) throw new Error(t('脚本文件不能超过 1 MB'));
    const scripts = (await this.list()).filter((item) => item.language === language);
    const known = scripts.find(
      (item) => this.file(item.name, language).toLowerCase() === source.toLowerCase(),
    );
    if (known) return { name: known.name, language, content };
    const existing = new Set(
      [...scripts.map((script) => script.name), ...Object.keys(this.references[language])].map(
        (name) => name.toLocaleLowerCase(),
      ),
    );
    let name = original;
    for (let suffix = 2; existing.has(name.toLocaleLowerCase()); suffix++) {
      try {
        name = normalizeAutomationScriptName(`${original}-${suffix}`);
      } catch {
        name = normalizeAutomationScriptName(`${original.slice(0, 52)}-${suffix}`);
      }
    }
    this.references[language][name] = source;
    this.persistLocations();
    return { name, language, content };
  }
  scriptPath(name: string, language: AutomationScriptLanguage = 'powershell') {
    return this.file(name, language);
  }
}

type ActiveRun = {
  id: string;
  scriptName: string;
  sessionId: string;
  sessionName: string;
  intervalMs: number;
  logPath: string;
  child: ChildProcess;
  server: Server;
  socket?: Socket;
  stopping?: string;
  failure?: boolean;
  scriptDone: boolean;
  childExited: boolean;
  socketCloseTimer?: ReturnType<typeof setTimeout>;
  finished: boolean;
  lastSentAt: number;
  log?: ReturnType<typeof createWriteStream>;
  requestQueue: Promise<void>;
  bootstrapPath: string;
  cancelDelay?: () => void;
  outputBuffer: string;
  outputCursor: number;
  sessionOutput: AutomationSessionOutput;
  sessionOutputAbort: AbortController;
  unsubscribeOutput?: () => void;
};

export class AutomationScriptRunner {
  isBusy(sessionId: string) {
    return (
      this.startingSessions.has(sessionId) ||
      [...this.active.values()].some((run) => run.sessionId === sessionId && !run.finished)
    );
  }
  private active = new Map<string, ActiveRun>();
  private startingSessions = new Set<string>();
  private scripts: AutomationScriptStore;
  readonly logsDirectory: string;
  constructor(
    dataDirectory: string,
    private sessions: SessionManager,
    private emit: (event: AutomationRunEvent) => void,
    private resolvePython: () => Promise<AutomationPythonRuntime> = () => findAutomationPython(''),
  ) {
    this.scripts = new AutomationScriptStore(dataDirectory);
    this.logsDirectory = path.join(dataDirectory, automationOutputFolder);
  }
  get scriptStore() {
    return this.scripts;
  }
  snapshot() {
    return [...this.active.values()]
      .filter((run) => !run.finished)
      .map((run) => ({
        runId: run.id,
        scriptName: run.scriptName,
        sessionId: run.sessionId,
        sessionName: run.sessionName,
        logPath: run.logPath,
        output: run.outputBuffer,
        outputCursor: run.outputCursor,
      }));
  }
  private output(run: ActiveRun, source: 'script' | 'error' | 'sent' | 'session', text: string) {
    if (!text) return;
    // Keep the audit record, but only script stdout/stderr belongs in the UI.
    const timestamp = new Date().toISOString();
    if (source === 'session' || source === 'sent') return;
    run.log?.write(`[${timestamp}] [${source}] ${text}${text.endsWith('\n') ? '' : '\n'}`);
    run.outputBuffer = (run.outputBuffer + text).slice(-100_000);
    run.outputCursor += text.length;
    this.emit({
      type: 'output',
      runId: run.id,
      scriptName: run.scriptName,
      sessionName: run.sessionName,
      source,
      text,
      outputCursor: run.outputCursor,
    });
  }
  handleSessionEvent(event: SessionEvent) {
    for (const run of this.active.values()) {
      if (run.finished) continue;
      if (event.type === 'state' && event.session.id === run.sessionId) {
        if (event.session.state !== 'connected')
          void this.stop(run.id, t('目标会话已断开，脚本已停止'));
      }
    }
  }
  async start(
    name: string,
    language: AutomationScriptLanguage,
    sessionId: string,
    intervalMs: number,
    sessionLabel?: string,
    saveOutput = false,
    outputDirectory = '',
  ) {
    if (
      this.startingSessions.has(sessionId) ||
      [...this.active.values()].some((run) => run.sessionId === sessionId && !run.finished)
    )
      throw new Error(t('此会话已有自动化脚本在后台运行；请先停止该脚本'));
    this.startingSessions.add(sessionId);
    try {
      return await this.startRun(
        name,
        language,
        sessionId,
        intervalMs,
        sessionLabel,
        saveOutput,
        outputDirectory,
      );
    } finally {
      this.startingSessions.delete(sessionId);
    }
  }
  renameSessionLabel(sessionId: string, sessionName: string) {
    for (const run of this.active.values()) {
      if (run.finished || run.sessionId !== sessionId) continue;
      run.sessionName = sessionName;
      this.emit({ type: 'renamed', runId: run.id, sessionName });
    }
  }
  private async startRun(
    name: string,
    language: AutomationScriptLanguage,
    sessionId: string,
    intervalMs: number,
    sessionLabel?: string,
    saveOutput = false,
    outputDirectory = '',
  ) {
    const scriptName = normalizeAutomationScriptName(name);
    this.sessions.assertInputAllowed(sessionId);
    const target = this.sessions.view(sessionId);
    if (target.state !== 'connected') throw new Error(t('目标会话当前未连接'));
    if (target.profile.kind !== 'serial' && target.profile.kind !== 'ssh')
      throw new Error(t('自动化脚本仅支持 SSH 和串口会话'));
    const defaultSessionName =
      target.profile.kind === 'serial' &&
      target.profile.name.toLocaleLowerCase() !== target.profile.path.toLocaleLowerCase()
        ? `${target.profile.name} · ${target.profile.path}`
        : target.profile.name;
    const sessionName = sessionLabel || defaultSessionName;
    const interval = Math.max(0, Math.min(60000, Math.trunc(intervalMs)));
    const scriptPath = this.scripts.scriptPath(scriptName, language);
    try {
      await access(scriptPath, constants.R_OK);
    } catch {
      throw new Error(t('脚本文件已移走、删除或暂时无法访问'));
    }
    const python = language === 'python' ? await this.resolvePython() : undefined;
    const languageLabel = automationScriptTypes[language].label;
    await mkdir(this.logsDirectory, { recursive: true });
    if (saveOutput && outputDirectory) {
      const available =
        path.isAbsolute(outputDirectory) &&
        (await stat(outputDirectory).catch(() => undefined))?.isDirectory();
      if (!available) throw new Error(t('运行输出保存目录不可用，请重新选择目录'));
      await access(outputDirectory, constants.W_OK).catch(() => {
        throw new Error(t('运行输出保存目录不可写，请重新选择目录'));
      });
    }
    const id = randomUUID();
    const pipeName = `ShellXuAutomation-${id.replaceAll('-', '')}`;
    const pipePath = `\\\\.\\pipe\\${pipeName}`;
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logPath = saveOutput
      ? path.join(
          outputDirectory || this.logsDirectory,
          `${scriptName}-${timestamp}-${id.slice(0, 8)}.log`,
        )
      : '';
    const bootstrapPath = path.join(
      this.logsDirectory,
      `.runner-${id}${automationScriptTypes[language].extension}`,
    );
    await writeFile(bootstrapPath, python ? pythonBootstrap : `\uFEFF${scriptBootstrap}`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    const server = net.createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(pipePath, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      this.sessions.assertInputAllowed(sessionId);
      if (this.sessions.view(sessionId).state !== 'connected')
        throw new Error(t('目标会话当前未连接'));
    } catch (error) {
      server.close();
      await unlink(bootstrapPath).catch(() => {});
      throw error;
    }
    const log = saveOutput
      ? createWriteStream(logPath, { encoding: 'utf8', flags: 'wx' })
      : undefined;
    const child = spawn(
      python?.executable ?? windowsPowerShell(),
      python
        ? ['-u', bootstrapPath]
        : [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            bootstrapPath,
          ],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...(python ? { PYTHONIOENCODING: 'utf-8' } : {}),
          SHELLXU_AUTOMATION_PIPE: pipeName,
          SHELLXU_AUTOMATION_SCRIPT: scriptPath,
        },
      },
    );
    const run: ActiveRun = {
      id,
      scriptName,
      sessionId,
      sessionName,
      intervalMs: interval,
      logPath,
      child,
      server,
      scriptDone: false,
      childExited: false,
      finished: false,
      lastSentAt: 0,
      log,
      requestQueue: Promise.resolve(),
      bootstrapPath,
      outputBuffer: '',
      outputCursor: 0,
      sessionOutput: new AutomationSessionOutput(),
      sessionOutputAbort: new AbortController(),
    };
    run.unsubscribeOutput = this.sessions.observeOutput((id, text, fromDevice) => {
      if (id === sessionId && fromDevice) run.sessionOutput.append(text);
    });
    this.active.set(id, run);
    log?.on('error', (error) => {
      if (!run.finished) void this.fail(run, t('执行记录写入失败：{0}', error.message));
    });
    server.on('connection', (socket) => {
      if (run.socket || run.finished) {
        socket.destroy();
        return;
      }
      run.socket = socket;
      socket.setEncoding('utf8');
      let pending = '';
      socket.on('data', (chunk: string) => {
        pending += chunk;
        if (pending.length > 1024 * 1024) {
          void this.fail(run, t('脚本发送请求超出大小限制'));
          return;
        }
        let end;
        while ((end = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, end).trim();
          pending = pending.slice(end + 1);
          run.requestQueue = run.requestQueue.then(() => this.processRequest(run, socket, line));
        }
      });
      socket.on('error', (error) => {
        if (!run.finished && !run.stopping)
          void this.fail(run, t('脚本发送通道错误：{0}', error.message));
      });
      socket.on('close', () => {
        if (!run.finished && !run.stopping && !run.scriptDone && !run.childExited) {
          run.socketCloseTimer = setTimeout(() => {
            if (!run.finished && !run.stopping && !run.scriptDone && !run.childExited)
              void this.fail(run, t('脚本发送通道已意外关闭'));
          }, 250);
        }
      });
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (text: string) => this.output(run, 'script', text));
    child.stderr.on('data', (text: string) => this.output(run, 'error', text));
    child.on(
      'error',
      (error) => void this.fail(run, t('无法启动 {0}：{1}', languageLabel, error.message)),
    );
    child.on('exit', () => {
      run.childExited = true;
      if (run.socketCloseTimer) clearTimeout(run.socketCloseTimer);
    });
    child.on('close', (code) => {
      const status = run.failure
        ? 'failed'
        : run.stopping
          ? 'stopped'
          : code === 0
            ? 'completed'
            : 'failed';
      void this.finish(
        run,
        status,
        run.stopping ||
          (code === 0 ? t('脚本运行完成') : t('{0} 退出码：{1}', languageLabel, code)),
        code ?? undefined,
      );
    });
    this.emit({
      type: 'started',
      runId: id,
      scriptName,
      sessionId,
      sessionName,
      logPath,
    });
    log?.write(
      t(
        '[{0}] [start] {1} -> {2}, 间隔 {3} ms\n',
        new Date().toISOString(),
        scriptName,
        sessionName,
        interval,
      ),
    );
    return id;
  }
  private async processRequest(run: ActiveRun, socket: Socket, line: string) {
    let text = '';
    try {
      if (run.finished || run.stopping) throw new Error(run.stopping || t('脚本已停止'));
      const request = JSON.parse(line) as {
        type?: unknown;
        text?: unknown;
        fromCursor?: number | null;
        timeoutMs?: number;
      };
      if (request.type === 'done') {
        run.scriptDone = true;
        return;
      }
      if (request.type === 'readOutput' || request.type === 'waitForOutput') {
        try {
          let result;
          if (request.type === 'readOutput') {
            result = run.sessionOutput.read(request.fromCursor ?? 0);
          } else {
            const { text, timeoutMs = 5000 } = request;
            if (typeof text !== 'string' || !text.length || text.length > 4096)
              throw new Error('Output marker must contain 1–4096 characters');
            if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 60000)
              throw new Error('Output timeout must be between 0 and 60000 ms');
            result = await run.sessionOutput.wait(
              text,
              timeoutMs,
              request.fromCursor ?? run.sessionOutput.cursor,
              run.sessionOutputAbort.signal,
            );
          }
          if (!socket.destroyed) socket.write(`${JSON.stringify({ ok: true, result })}\n`);
        } catch (error) {
          if (!socket.destroyed)
            socket.write(`${JSON.stringify({ ok: false, error: (error as Error).message })}\n`);
        }
        return;
      }
      if (typeof request.text !== 'string' || request.text.length > 65536)
        throw new Error(t('发送命令无效或超过 64 KB'));
      if (run.lastSentAt && run.intervalMs) {
        const remaining = run.intervalMs - (Date.now() - run.lastSentAt);
        if (remaining > 0)
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              run.cancelDelay = undefined;
              resolve();
            }, remaining);
            run.cancelDelay = () => {
              clearTimeout(timer);
              run.cancelDelay = undefined;
              resolve();
            };
          });
      }
      if (run.finished || run.stopping) throw new Error(run.stopping || t('脚本已停止'));
      const target = this.sessions.view(run.sessionId);
      if (target.state !== 'connected') throw new Error(t('目标会话已断开，脚本已停止'));
      text = request.text;
      const raw = request.type === 'sendText';
      const cursor = run.sessionOutput.cursor;
      await this.sessions.write(run.sessionId, raw ? text : text + '\r', undefined, {
        preserveNewlines: raw,
        signal: run.sessionOutputAbort.signal,
      });
      if (this.sessions.view(run.sessionId).state !== 'connected')
        throw new Error(t('目标会话已断开，脚本已停止'));
      run.lastSentAt = Date.now();
      this.output(run, 'sent', text);
      socket.write(`${JSON.stringify({ ok: true, result: cursor })}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      socket.write(`${JSON.stringify({ ok: false, error: message })}\n`);
      await this.fail(run, message);
    }
  }
  private async fail(run: ActiveRun, message: string) {
    if (run.finished || run.stopping) return;
    run.stopping = message;
    run.failure = true;
    run.cancelDelay?.();
    run.sessionOutputAbort.abort();
    this.output(run, 'error', message);
    run.child.kill();
  }
  async stop(id: string, message = t('用户停止了脚本')) {
    const run = this.active.get(id);
    if (!run || run.id !== id || run.finished || run.stopping) return;
    run.stopping = message;
    run.cancelDelay?.();
    run.sessionOutputAbort.abort();
    run.child.kill();
  }
  async stopAll() {
    const runs = [...this.active.values()].filter((run) => !run.finished);
    await Promise.all(
      runs.map(async (run) => {
        await this.stop(run.id, t('ShellXu 正在退出，脚本已停止'));
        if (run.finished) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000);
          run.child.once('close', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }),
    );
  }
  private async finish(
    run: ActiveRun,
    status: 'completed' | 'stopped' | 'failed',
    message: string,
    exitCode?: number,
  ) {
    if (run.finished) return;
    run.finished = true;
    if (run.socketCloseTimer) clearTimeout(run.socketCloseTimer);
    run.cancelDelay?.();
    run.sessionOutputAbort.abort();
    run.unsubscribeOutput?.();
    run.socket?.destroy();
    run.server.close();
    run.log?.end(`[${new Date().toISOString()}] [${status}] ${message}\n`);
    if (run.log && !run.log.writableFinished && !run.log.destroyed)
      await new Promise<void>((resolve) => {
        run.log!.once('finish', resolve);
        run.log!.once('close', resolve);
      });
    await unlink(run.bootstrapPath).catch(() => {});
    this.active.delete(run.id);
    this.emit({ type: 'finished', runId: run.id, status, message, exitCode });
  }
}
