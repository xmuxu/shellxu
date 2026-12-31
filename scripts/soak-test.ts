import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { Server, utils, type ServerChannel } from 'ssh2';
import { mkdir, writeFile, appendFile, rename, cp } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const option = (name: string, fallback: string) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || fallback : fallback;
};
const duration = Number(option('--duration-seconds', '7200'));
const interval = Number(option('--sample-seconds', '30'));
const batchMs = Number(option('--batch-ms', '200'));
const uiSeconds = Number(option('--ui-seconds', duration < 60 ? '5' : '300'));
const visible = option('--visible', 'false') === 'true';
const wallRate = option('--wall-rate', 'false') === 'true';
if (
  !Number.isInteger(batchMs / 10) ||
  batchMs < 10 ||
  !Number.isFinite(uiSeconds) ||
  uiSeconds <= 0
) {
  throw new Error('--batch-ms must be a positive multiple of 10 and --ui-seconds must be positive');
}
const output = path.resolve(
  option('--output', `test-results/soak-${new Date().toISOString().replace(/[:.]/g, '-')}`),
);
const originalExecutable = path.resolve('release/win-unpacked/ShellXu.exe');
const isolated = option('--isolated', 'false') === 'true';
const executable = isolated
  ? path.join(output, 'application', 'ShellXuSoak.exe')
  : originalExecutable;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const bounded = <T>(promise: Promise<T>, ms = 15000): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`操作超过 ${ms}ms 未响应`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
const round = (number: number) => Math.round(number * 10) / 10;
const escape = (value: unknown) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
type Channel = {
  slot: number;
  stream: ServerChannel;
  blocked: boolean;
  lines: number;
  bytes: number;
  pauses: number;
  commands: number;
  pending: string;
};

async function main() {
  if (!Number.isFinite(duration) || duration < 10 || !Number.isFinite(interval) || interval < 1)
    throw new Error('测试时长/采样间隔无效');
  await mkdir(output, { recursive: true });
  if (isolated) {
    await cp(path.dirname(originalExecutable), path.dirname(executable), {
      recursive: true,
      filter: (source) => !['ShellXuData', 'ShellHubData'].includes(path.basename(source)),
    });
    await rename(path.join(path.dirname(executable), 'ShellXu.exe'), executable);
  }
  const report: any = {
    state: 'preparing',
    preparedAt: new Date().toISOString(),
    durationSeconds: duration,
    executable,
    executableSha256: createHash('sha256')
      .update(await readFile(executable))
      .digest('hex'),
    version: JSON.parse(await readFile('package.json', 'utf8')).version,
    controllerPid: process.pid,
    scenario: {
      sessions: 5,
      protocol: 'SSH loopback',
      linesPerSecondPerSession: 100,
      scrollbackLines: 5000,
      logging: false,
      agentControl: false,
      window: '后台独立实例，不抢占用户输入；仅测试窗口关闭后台节流',
    },
    samples: [],
    errors: [],
    warnings: [],
    commandChecks: 0,
    uiChecks: 0,
  };
  const event = async (kind: string, text: string) => {
    await appendFile(
      path.join(output, 'events.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), kind, text }) + '\n',
    );
    if (kind === 'error' && report.errors.length < 100) report.errors.push(text);
    if (kind === 'warning' && report.warnings.length < 100) report.warnings.push(text);
  };
  async function persist() {
    const target = path.join(output, 'status.json'),
      temporary = target + '.tmp';
    await writeFile(temporary, JSON.stringify(report, null, 2));
    await rename(temporary, target);
    const samples = report.samples.filter((s: any) => s.phase === 'load');
    const last = report.samples.at(-1);
    const points = samples
      .map(
        (s: any, i: number) =>
          `${40 + (i / Math.max(1, samples.length - 1)) * 800},${210 - (s.privateMB / Math.max(700, ...samples.map((v: any) => v.privateMB))) * 180}`,
      )
      .join(' ');
    const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">${['preparing', 'running'].includes(report.state) ? '<meta http-equiv="refresh" content="30">' : ''}<title>ShellXu 稳定性压测</title><style>body{font:16px/1.7 "Microsoft YaHei",sans-serif;background:#f3f5f7;color:#203040;max-width:1000px;margin:36px auto;padding:0 24px}section{background:white;padding:20px;border-radius:10px;margin:16px 0}table{border-collapse:collapse;width:100%}td,th{padding:8px;border-bottom:1px solid #ddd;text-align:left}strong{color:#176044}a{color:#145eb0}svg{width:100%;height:240px}</style><h1>ShellXu ${escape(report.version)} 稳定性压测</h1><section><strong>状态：${escape({ preparing: '准备中', running: '运行中', completed: '已完成', failed: '失败' }[report.state as string] || report.state)}</strong><p>计划 ${duration / 3600} 小时；已运行 ${round((report.elapsedSeconds || 0) / 60)} 分钟。开始：${escape(report.startedAt ? new Date(report.startedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '尚未开始')}；预计结束：${escape(report.expectedEndAt ? new Date(report.expectedEndAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '准备后计算')}。</p><p>5 个独立 SSH 会话；每个每秒 100 行；每个终端 5,000 行缓冲；合成中文/英文/ANSI 日志。每次采样检查命令定向往返，每 5 分钟切换标签并验证滚动回看与恢复跟随。</p><p>仅使用本机模拟 SSH 服务和独立数据目录，不代表真实串口硬件或远程网络稳定性。</p></section><section><h2>最新采样</h2><p>专用内存：${last?.privateMB ?? '—'} MB；工作集总和：${last?.workingSetMB ?? '—'} MB；CPU：${last?.cpuPercent ?? '—'}%。</p><p>命令检查 ${report.commandChecks} 次，界面检查 ${report.uiChecks} 次；错误 ${report.errors.length} 条，警告 ${report.warnings.length} 条。</p><svg viewBox="0 0 880 240"><path d="M40 20V210H860" fill="none" stroke="#99a"/><polyline points="${points}" fill="none" stroke="#2176b5" stroke-width="2"/><text x="40" y="235" fill="#35485a">专用内存趋势（MB）；完整数值见 CSV</text></svg>${report.summary ? `<pre>${escape(JSON.stringify(report.summary, null, 2))}</pre>` : ''}</section><section><h2>事件</h2>${[...report.errors, ...report.warnings].map((text: string) => `<p>${escape(text)}</p>`).join('') || '暂未发现错误。'}<p><a href="samples.csv">内存采样 CSV</a> · <a href="status.json">完整状态 JSON</a> · <a href="events.jsonl">事件记录</a></p></section></html>`;
    await writeFile(path.join(output, 'report.html'), html);
  }
  await writeFile(
    path.join(output, 'samples.csv'),
    'time,elapsed_seconds,phase,private_mb,working_set_mb,cpu_percent,main_mb,renderer_mb,gpu_mb,received_chars,received_lines,sent_lines,max_command_latency_ms\n',
  );
  await writeFile(path.join(output, 'events.jsonl'), '');
  await persist();
  const channels: Channel[] = [];
  const hostKey = utils.generateKeyPairSync('ed25519');
  let intentionalClose = false;
  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on('error', (error) => {
      if (!intentionalClose) void event('error', `SSH 服务端：${error.message}`);
    });
    client.on('authentication', (ctx) =>
      ctx.username === 'test' && ctx.method === 'password' && ctx.password === 'soak-only'
        ? ctx.accept()
        : ctx.reject(),
    );
    client.on('ready', () =>
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (allow) => allow());
        session.on('window-change', (allow) => allow?.());
        session.on('shell', (allow) => {
          const stream = allow();
          const channel: Channel = {
            slot: channels.length,
            stream,
            blocked: false,
            lines: 0,
            bytes: 0,
            pauses: 0,
            commands: 0,
            pending: '',
          };
          channels.push(channel);
          stream.write('ShellXu soak ready\r\n');
          stream.on('drain', () => {
            channel.blocked = false;
          });
          stream.on('error', (error) => {
            if (!intentionalClose) void event('error', `会话 ${channel.slot}：${error.message}`);
          });
          stream.on('close', () => {
            if (!intentionalClose) void event('error', `SSH 通道 ${channel.slot} 意外关闭`);
          });
          stream.on('data', (data: Buffer) => {
            channel.pending = (channel.pending + data.toString()).slice(-4096);
            let end: number;
            while ((end = channel.pending.indexOf('\r')) >= 0) {
              const command = channel.pending.slice(0, end);
              channel.pending = channel.pending.slice(end + 1);
              const match = /SOAK_CMD_(\d+)_(\d+)/.exec(command);
              if (match) {
                if (Number(match[1]) !== channel.slot)
                  void event('error', `命令目标串线：${command} -> ${channel.slot}`);
                channel.commands++;
                stream.write(`\r\nSOAK_ACK_${channel.slot}_${match[2]}\r\n`);
              }
            }
          });
        });
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  let app: ElectronApplication | undefined,
    page: Page | undefined,
    loadTimer: ReturnType<typeof setInterval> | undefined;
  let start = 0,
    stopRequested = false,
    lastTick = performance.now(),
    maxGap = 0;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) =>
        value !== undefined &&
        ![
          'ELECTRON_RUN_AS_NODE',
          'SHELLXU_DATA_DIR',
          'SHELLXU_DEV_URL',
          'PORTABLE_EXECUTABLE_DIR',
        ].includes(key),
    ),
  );
  process.on('SIGTERM', () => {
    stopRequested = true;
  });
  process.on('SIGINT', () => {
    stopRequested = true;
  });
  try {
    app = await electron.launch({
      executablePath: executable,
      args: [],
      env: { ...env, SHELLXU_DATA_DIR: path.join(output, 'app-data') },
    });
    report.appPid = app.process().pid;
    page = await app.firstWindow();
    page.setDefaultTimeout(12000);
    page.on('pageerror', (error) => void event('error', `界面异常：${error.message}`));
    page.on('crash', () => void event('error', '界面进程崩溃'));
    app.process().on('exit', (code, signal) => {
      if (!intentionalClose) void event('error', `程序意外退出 code=${code} signal=${signal}`);
    });
    await app.evaluate(({ BrowserWindow, dialog, powerSaveBlocker }, visible) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
      const window = BrowserWindow.getAllWindows()[0];
      powerSaveBlocker.start('prevent-app-suspension');
      if (!visible) {
        window.on('show', () => window.hide());
        window.hide();
      }
      window.webContents.setBackgroundThrottling(false);
    }, visible);
    await page.locator('.app-header').waitFor();
    const metrics = async (phase: string, latency = 0) => {
      const processes = await bounded(
        app!.evaluate(({ app }) =>
          app.getAppMetrics().map((p) => ({
            pid: p.pid,
            type: p.type,
            memory: p.memory,
            cpu: p.cpu.percentCPUUsage,
          })),
        ),
      );
      const counts = await bounded(page!.evaluate(() => ({ ...(window as any).__soakCounts })));
      const typeMemory = (type: string) =>
        round(
          processes
            .filter((p) => p.type === type)
            .reduce((sum, p) => sum + (p.memory.privateBytes || 0), 0) / 1024,
        );
      const sample = {
        at: new Date().toISOString(),
        elapsedSeconds: start ? round((performance.now() - start) / 1000) : 0,
        phase,
        privateMB: round(
          processes.reduce((sum, p) => sum + (p.memory.privateBytes || 0), 0) / 1024,
        ),
        workingSetMB: round(processes.reduce((sum, p) => sum + p.memory.workingSetSize, 0) / 1024),
        cpuPercent: round(processes.reduce((sum, p) => sum + p.cpu, 0)),
        mainMB: typeMemory('Browser'),
        rendererMB: typeMemory('Tab'),
        gpuMB: typeMemory('GPU'),
        receivedChars: counts.chars || 0,
        receivedLines: counts.lines || 0,
        sentLines: channels.reduce((sum, c) => sum + c.lines, 0),
        maxCommandLatencyMs: round(latency),
      };
      report.samples.push(sample);
      report.elapsedSeconds = sample.elapsedSeconds;
      report.channels = channels.map(({ slot, lines, bytes, pauses, commands }) => ({
        slot,
        lines,
        bytes,
        pauses,
        commands,
      }));
      await appendFile(
        path.join(output, 'samples.csv'),
        [
          sample.at,
          sample.elapsedSeconds,
          phase,
          sample.privateMB,
          sample.workingSetMB,
          sample.cpuPercent,
          sample.mainMB,
          sample.rendererMB,
          sample.gpuMB,
          sample.receivedChars,
          sample.receivedLines,
          sample.sentLines,
          sample.maxCommandLatencyMs,
        ].join(',') + '\n',
      );
      await persist();
      console.log(JSON.stringify(sample));
      if (phase === 'load' && sample.privateMB > 2048)
        throw new Error('测试实例专用内存超过 2GB，已停止并保留记录');
    };
    await metrics('empty');
    const port = (server.address() as { port: number }).port;
    for (let slot = 0; slot < 5; slot++) {
      await page
        .locator('.app-header')
        .getByRole('button', { name: '新建连接', exact: true })
        .click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('会话名称', { exact: true }).fill(`SOAK ${slot + 1}`);
      await dialog.getByLabel('主机地址').fill('127.0.0.1');
      await dialog.getByLabel('端口', { exact: true }).fill(String(port));
      await dialog.getByLabel('用户名').fill('test');
      await dialog.getByLabel('密码', { exact: true }).fill('soak-only');
      await page.waitForTimeout(100);
      await dialog.getByRole('button', { name: '保存并连接', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForFunction(
        (expected) => document.querySelectorAll('.tab.state-connected').length === expected,
        slot + 1,
      );
    }
    const ids = await page
      .locator('.tab')
      .evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('data-session-id')!));
    if (ids.length !== 5 || channels.length !== 5) throw new Error('未建立五个测试连接');
    await page.evaluate((ids) => {
      const counts = {
        chars: 0,
        lines: 0,
        sequenceErrors: 0,
        lastSequence: {} as Record<string, number>,
        acks: {} as Record<string, number>,
        tails: {} as Record<string, string>,
        lastData: {} as Record<string, number>,
      };
      (window as any).__soakCounts = counts;
      window.shellxu!.onEvent((event) => {
        if (event.type !== 'data' || !ids.includes(event.id)) return;
        counts.chars += event.data.length;
        for (const char of event.data) if (char === '\n') counts.lines++;
        counts.lastData[event.id] = Date.now();
        const text = (counts.tails[event.id] || '') + event.data;
        for (const match of text.matchAll(/S(\d) (\d{10}) /g)) {
          const sequence = Number(match[2]),
            previous = counts.lastSequence[event.id] || 0;
          if (ids[Number(match[1])] !== event.id) counts.sequenceErrors++;
          if (sequence > previous) {
            if (sequence !== previous + 1) counts.sequenceErrors++;
            counts.lastSequence[event.id] = sequence;
          }
        }
        for (const match of text.matchAll(/SOAK_ACK_(\d+)_(\d+)\r?\n/g)) {
          if (ids[Number(match[1])] !== event.id) throw new Error('ACK 会话串线');
          counts.acks[event.id] = Number(match[2]);
        }
        counts.tails[event.id] = text.slice(-100);
      });
    }, ids);
    await metrics('five-idle');
    report.state = 'running';
    report.startedAt = new Date().toISOString();
    report.expectedEndAt = new Date(Date.now() + duration * 1000).toISOString();
    start = performance.now();
    lastTick = start;
    loadTimer = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - lastTick);
      lastTick = now;
      for (const channel of channels) {
        if (channel.blocked) {
          channel.pauses++;
          continue;
        }
        const lineCount = wallRate
          ? Math.min(Math.floor((now - start) / 10) - channel.lines, batchMs / 2)
          : batchMs / 10;
        if (lineCount <= 0) continue;
        const text = Array.from({ length: lineCount }, () => {
          const sequence = ++channel.lines;
          return `S${channel.slot} ${String(sequence).padStart(10, '0')} ${sequence % 20 === 0 ? '\x1b[33mWARN\x1b[0m' : 'INFO'} device 0123456789 abcdefghijklmnopqrstuvwxyz 中文日志持续压力测试 status=OK\r\n`;
        }).join('');
        channel.bytes += Buffer.byteLength(text);
        channel.blocked = !channel.stream.write(text);
      }
    }, batchMs);
    await persist();
    let nextSample = 0,
      nextUi = 0,
      cycle = 0;
    while (performance.now() - start < duration * 1000) {
      if (stopRequested) throw new Error('测试被外部终止，未满两小时');
      const elapsed = (performance.now() - start) / 1000;
      if (elapsed >= nextSample) {
        const ping = performance.now();
        const connected = await bounded(
          page.evaluate(() => document.querySelectorAll('.tab.state-connected').length),
        );
        if (connected !== 5) throw new Error(`连接数异常：${connected}`);
        if (await bounded(page.evaluate(() => (window as any).__soakCounts.sequenceErrors)))
          throw new Error('日志序号不连续或会话串线');
        let latency = 0;
        for (let slot = 0; slot < 5; slot++) {
          const commandStart = performance.now();
          await bounded(
            page.evaluate(
              async ({ id, slot, cycle }) =>
                window.shellxu!.write(id, `SOAK_CMD_${slot}_${cycle}\r`),
              { id: ids[slot], slot, cycle },
            ),
          );
          await bounded(
            page.waitForFunction(
              ({ id, cycle }) => (window as any).__soakCounts.acks[id] === cycle,
              { id: ids[slot], cycle },
              { timeout: 10000, polling: 10 },
            ),
          );
          latency = Math.max(latency, performance.now() - commandStart);
          report.commandChecks++;
        }
        if (performance.now() - ping > 10000) await event('warning', '一轮界面/命令检查超过 10 秒');
        await metrics('load', latency);
        cycle++;
        nextSample = elapsed + interval;
      }
      if (elapsed >= nextUi) {
        const slot = report.uiChecks % 5;
        await bounded(
          page
            .locator('.tab-select')
            .nth(slot)
            .evaluate((button: HTMLButtonElement) => button.click()),
        );
        if (elapsed > 5) {
          await bounded(
            page
              .locator('.terminal-pane.active .xterm-viewport')
              .evaluate((element) =>
                element.dispatchEvent(
                  new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -1000 }),
                ),
              ),
          );
          await bounded(
            page.waitForFunction(
              () =>
                document
                  .querySelector('.terminal-pane.active')
                  ?.getAttribute('data-scrolled-back') === 'true',
            ),
          );
          await bounded(
            page
              .locator('.terminal-pane.active .scroll-lock')
              .evaluate((button: HTMLButtonElement) => button.click()),
          );
          await bounded(
            page.waitForFunction(
              () =>
                document
                  .querySelector('.terminal-pane.active')
                  ?.getAttribute('data-scrolled-back') === 'false',
            ),
          );
        }
        report.uiChecks++;
        nextUi = elapsed + uiSeconds;
      }
      await delay(500);
    }
    clearInterval(loadTimer);
    loadTimer = undefined;
    await bounded(
      page.waitForFunction(
        (expected) =>
          expected.every(
            ({ id, lines }) => (window as any).__soakCounts.lastSequence[id] === lines,
          ),
        ids.map((id, slot) => ({ id, lines: channels[slot].lines })),
        { timeout: 15000 },
      ),
    );
    await metrics('load');
    if (maxGap > 10000)
      await event(
        'warning',
        `最大日志生成间断 ${round(maxGap / 1000)} 秒，可能发生休眠或控制进程停顿`,
      );
    const loads = report.samples.filter((s: any) => s.phase === 'load');
    const stable = loads.filter((s: any) => s.elapsedSeconds >= Math.min(600, duration / 4));
    const average = (items: any[], key: string) =>
      items.length ? round(items.reduce((sum, s) => sum + s[key], 0) / items.length) : null;
    const tailCount = Math.max(1, Math.ceil(300 / interval));
    report.summary = {
      loadSeconds: round((performance.now() - start) / 1000),
      memoryPrivateMB: {
        first: loads[0].privateMB,
        last: loads.at(-1).privateMB,
        peak: Math.max(...loads.map((s: any) => s.privateMB)),
        afterWarmupAverage: average(stable, 'privateMB'),
        warmupFirstWindowAverage: average(stable.slice(0, tailCount), 'privateMB'),
        lastWindowAverage: average(stable.slice(-tailCount), 'privateMB'),
      },
      workingSetPeakMB: Math.max(...loads.map((s: any) => s.workingSetMB)),
      totalSentLines: channels.reduce((sum, c) => sum + c.lines, 0),
      maxGeneratorGapMs: round(maxGap),
      errorCount: report.errors.length,
      warningCount: report.warnings.length,
    };
    report.summary.receivedSequenceBySession = await page.evaluate(
      () => (window as any).__soakCounts.lastSequence,
    );
    await delay(8000);
    await metrics('post-idle');
    report.summary.postIdlePrivateMB = report.samples.at(-1).privateMB;
    report.state = report.errors.length ? 'failed' : 'completed';
  } catch (error) {
    report.state = 'failed';
    await event('error', error instanceof Error ? error.stack || error.message : String(error));
    if (page)
      await bounded(page.screenshot({ path: path.join(output, 'failure.png') }), 5000).catch(
        () => {},
      );
    process.exitCode = 1;
  } finally {
    if (loadTimer) clearInterval(loadTimer);
    report.finishedAt = new Date().toISOString();
    await persist();
    intentionalClose = true;
    for (const channel of channels) channel.stream.end();
    if (app)
      await bounded(app.close(), 10000).catch(() => {
        app!.process().kill();
      });
    server.close();
    console.log(`REPORT ${path.join(output, 'report.html')}`);
  }
}
main().catch(async (error) => {
  console.error(error);
  process.exitCode = 1;
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, 'fatal.txt'), String(error?.stack || error));
});
