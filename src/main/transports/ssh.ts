import { t } from '../../shared/uiLanguage';
import { readFile } from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2';
import Zmodem from 'zmodem.js';
import { ZmodemTerminalFilter } from '../zmodemTerminalFilter';
import { supportsLsColor, SshColorStartup } from '../sshColor';
import type { TransportAdapter, Transport, TransportContext } from './types';
import type { Profile } from '../../shared/model';

function createReadStreamForSsh(file: string) {
  return createReadStream(file, { highWaterMark: 8192 });
}
function uniqueDestination(directory: string, name: string) {
  const safe = path.basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'download.bin';
  let candidate = path.join(directory, safe);
  if (!existsSync(candidate)) return candidate;
  const extension = path.extname(safe);
  const stem = path.basename(safe, extension);
  for (let suffix = 1; ; suffix++) {
    candidate = path.join(directory, `${stem} (${suffix})${extension}`);
    if (!existsSync(candidate)) return candidate;
  }
}
function feedZmodem(sentry: any, data: Buffer, onError: (error: unknown, session: any) => void) {
  try {
    sentry.consume(Array.from(data));
  } catch (error) {
    onError(error, sentry._zsession);
  }
}
function quoteShell(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function formatTransferSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatElapsed(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000);
  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
    .map((value) => String(value).padStart(2, '0'))
    .join(':');
}

function printTransferSummary(
  ctx: TransportContext,
  direction: 'upload' | 'download',
  fileName: string,
  transferred: number,
  total: number,
  startedAt: number,
  errors: number,
  error?: unknown,
) {
  const elapsed = Math.max(1, Date.now() - startedAt);
  const rate = Math.round((transferred * 1000) / elapsed);
  const percent =
    total > 0 ? Math.min(100, Math.floor((transferred / total) * 100)) : error ? 0 : 100;
  const result = error ? t('失败：{0}', String(error)) : t('完成');
  ctx.onData(
    Buffer.from(
      t(
        '\r\nZMODEM {0}{1}：{2} | {3}% | {4} / {5} | {6}/秒 | {7} | 错误 {8}\r\n',
        direction === 'upload' ? t('上传') : t('下载'),
        result,
        fileName,
        percent,
        formatTransferSize(transferred),
        formatTransferSize(total),
        formatTransferSize(rate),
        formatElapsed(elapsed),
        errors,
      ),
      'utf8',
    ),
  );
}

function checkRemoteRzDestination(client: Client, fileName: string): Promise<'exists' | 'missing'> {
  const quotedName = quoteShell(fileName);
  const command =
    `rz_cwd=''; for p in /proc/[0-9]*; do ` +
    `[ "$(cat "$p/comm" 2>/dev/null)" = rz ] || continue; ` +
    `rz_cwd=$(readlink "$p/cwd" 2>/dev/null); done; ` +
    `[ -n "$rz_cwd" ] || { printf 'SHELLXU_UNKNOWN\\n'; exit 0; }; ` +
    `if [ -e "$rz_cwd"/${quotedName} ]; then printf 'SHELLXU_EXISTS\\n'; else printf 'SHELLXU_MISSING\\n'; fi`;
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error) return reject(error);
      let output = '';
      const timer = setTimeout(() => {
        stream.close();
        reject(new Error(t('检查远端文件名超时')));
      }, 5000);
      stream.on('data', (data: Buffer) => (output += data.toString()));
      stream.on('close', () => {
        clearTimeout(timer);
        if (output.includes('SHELLXU_EXISTS')) resolve('exists');
        else if (output.includes('SHELLXU_MISSING')) resolve('missing');
        else reject(new Error(t('无法确认 rz 当前目录，已停止上传以避免覆盖文件')));
      });
      stream.on('error', (streamError: Error) => {
        clearTimeout(timer);
        reject(streamError);
      });
    });
  });
}

export class SshAdapter implements TransportAdapter {
  readonly kind = 'ssh' as const;
  constructor(
    private transferPaths: () => { upload: string; download: string } = () => ({
      upload: '',
      download: '',
    }),
    private pickUpload: (directory: string) => Promise<string | string[] | undefined> = async () =>
      undefined,
  ) {}
  async open(profile: Profile, ctx: TransportContext): Promise<Transport> {
    if (profile.kind !== 'ssh') throw new Error(t('SSH 配置无效'));
    const privateKey = profile.auth === 'key' ? await readFile(profile.privateKeyPath) : undefined;
    if (ctx.signal.aborted) throw new Error(t('已取消连接'));
    return new Promise((resolve, reject) => {
      const client = new Client();
      let channel: ClientChannel | undefined;
      let ready = false;
      let finished = false;
      let verificationError: Error | undefined;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const startTimeout = () => {
        clearTimeout(timeout);
        timeout = setTimeout(
          () => fail(new Error('SSH connection timeout')),
          profile.timeout * 1000,
        );
      };
      const fail = (error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        ctx.signal.removeEventListener('abort', abort);
        if (!ready) reject(verificationError || error || new Error(t('SSH 连接在终端启动前关闭')));
        else ctx.onClose(error);
        client.destroy();
      };
      const abort = () => {
        fail(new Error(t('已取消连接')));
      };
      ctx.signal.addEventListener('abort', abort, { once: true });
      client.on('error', (e) => fail(e));
      client.on('close', () => fail());
      client.on('ready', async () => {
        const colorSupported = await supportsLsColor(client);
        if (finished) return;
        client.shell(
          { term: 'xterm-256color', cols: ctx.cols, rows: ctx.rows, width: 0, height: 0 },
          { env: { COLORTERM: 'truecolor', CLICOLOR: '1' } },
          (error, stream) => {
            if (error) return fail(error);
            if (finished) {
              stream.close();
              return;
            }
            channel = stream;
            let zmodemActive = false;
            let terminalPaused = false;
            let diskPaused = false;
            const terminalFilter = new ZmodemTerminalFilter();
            let displayFlush: ReturnType<typeof setTimeout> | undefined;
            let activeZmodemSession: any;
            let writeQueue = Promise.resolve();
            const resumeInputIfReady = () => {
              if (terminalPaused || diskPaused) return;
              stream.resume();
              stream.stderr.resume();
            };
            const writeBytes = (data: Buffer) =>
              new Promise<void>((res, rej) => {
                if (!channel || finished) return rej(new Error(t('SSH 已断开')));
                channel.write(data, (writeError) => (writeError ? rej(writeError) : res()));
              });
            const sentry = new (Zmodem as any).Sentry({
              to_terminal: (octets: number[]) => {
                if (displayFlush) clearTimeout(displayFlush);
                const visible = terminalFilter.push(Buffer.from(octets));
                if (visible.length) ctx.onData(visible);
                displayFlush = setTimeout(() => {
                  const tail = terminalFilter.flush();
                  if (!finished && tail.length) ctx.onData(tail);
                }, 100);
                displayFlush.unref();
              },
              sender: (octets: number[]) => {
                writeQueue = writeQueue.then(() => writeBytes(Buffer.from(octets)));
                writeQueue.catch((sendError) =>
                  ctx.onData(
                    Buffer.from(t('\r\n[ShellXu] ZMODEM 传输失败：{0}\r\n', String(sendError))),
                  ),
                );
              },
              on_detect: (detection: any) => {
                let zsession: any;
                try {
                  zsession = detection.confirm();
                } catch (detectError) {
                  ctx.onData(
                    Buffer.from(t('\r\n[ShellXu] 无法启动 ZMODEM：{0}\r\n', String(detectError))),
                  );
                  return;
                }
                zmodemActive = true;
                activeZmodemSession = zsession;
                zsession.on('session_end', () => {
                  if (activeZmodemSession === zsession) activeZmodemSession = undefined;
                  zmodemActive = false;
                });
                if (zsession.type === 'send') {
                  let uploadName = t('上传文件');
                  let uploadStartedAt = Date.now();
                  let uploadTransferred = 0;
                  let uploadTotal = 0;
                  void this.pickUpload(this.transferPaths().upload)
                    .then(async (selection) => {
                      const files = typeof selection === 'string' ? [selection] : selection || [];
                      if (!files.length) {
                        await zsession.abort?.();
                        return;
                      }
                      const entries = [];
                      const names = new Set<string>();
                      for (const file of files) {
                        const info = await stat(file);
                        uploadName = path.basename(file);
                        if (!info.isFile()) throw new Error(t('请选择普通文件'));
                        if (names.has(uploadName))
                          throw new Error(t('所选文件存在同名文件：{0}', uploadName));
                        names.add(uploadName);
                        const destination = await checkRemoteRzDestination(client, uploadName);
                        if (destination === 'exists') {
                          await zsession.abort?.();
                          printTransferSummary(
                            ctx,
                            'upload',
                            uploadName,
                            0,
                            info.size,
                            Date.now(),
                            0,
                            new Error(t('当前目录有同名文件，传输已终止')),
                          );
                          return;
                        }
                        entries.push({ file, info });
                      }
                      let remainingBytes = entries.reduce(
                        (total, entry) => total + entry.info.size,
                        0,
                      );
                      for (const [index, { file, info }] of entries.entries()) {
                        uploadName = path.basename(file);
                        uploadStartedAt = Date.now();
                        uploadTotal = info.size;
                        uploadTransferred = 0;
                        let transferred = 0;
                        const offer = await zsession.send_offer({
                          name: path.basename(file),
                          size: info.size,
                          mtime: new Date(info.mtimeMs),
                          mode: info.mode,
                          files_remaining: entries.length - index,
                          bytes_remaining: remainingBytes,
                        });
                        if (!offer) throw new Error(t('远端拒绝接收文件'));
                        for await (const chunk of createReadStreamForSsh(file)) {
                          offer.send(chunk);
                          await writeQueue;
                          transferred += chunk.length;
                          uploadTransferred = transferred;
                        }
                        await offer.end();
                        await writeQueue;
                        printTransferSummary(
                          ctx,
                          'upload',
                          uploadName,
                          info.size,
                          info.size,
                          uploadStartedAt,
                          0,
                        );
                        remainingBytes -= info.size;
                      }
                      await zsession.close();
                      await writeQueue;
                    })
                    .catch(async (transferError) => {
                      await zsession.abort?.();
                      printTransferSummary(
                        ctx,
                        'upload',
                        uploadName,
                        uploadTransferred,
                        uploadTotal,
                        uploadStartedAt,
                        1,
                        transferError,
                      );
                    })
                    .finally(() => {
                      zmodemActive = false;
                    });
                } else {
                  const directory = this.transferPaths().download;
                  zsession.on('offer', (offer: any) => {
                    const details = offer.get_details();
                    const name = path.basename(String(details.name || 'download.bin'));
                    const total = Number(details.size) || 0;
                    let target: string | undefined;
                    let output: ReturnType<typeof createWriteStream> | undefined;
                    let outputError: Error | undefined;
                    let accepted = false;
                    let transferred = 0;
                    const startedAt = Date.now();
                    void (async () => {
                      try {
                        await mkdir(directory, { recursive: true });
                        target = uniqueDestination(directory, name);
                        output = createWriteStream(target, { flags: 'wx' });
                        output.on('error', (error) => {
                          outputError = error;
                        });
                        accepted = true;
                        await offer.accept({
                          on_input: (bytes: number[] | Uint8Array) => {
                            const chunk = Buffer.from(bytes);
                            if (outputError) throw outputError;
                            if (!output!.write(chunk) && !diskPaused) {
                              diskPaused = true;
                              stream.pause();
                              stream.stderr.pause();
                              output!.once('drain', () => {
                                diskPaused = false;
                                resumeInputIfReady();
                              });
                            }
                            transferred += chunk.length;
                          },
                        });
                        if (outputError) throw outputError;
                        await new Promise<void>((resolve, reject) => {
                          output!.once('error', reject);
                          output!.end(resolve);
                        });
                        printTransferSummary(
                          ctx,
                          'download',
                          name,
                          transferred,
                          total,
                          startedAt,
                          0,
                        );
                      } catch (transferError) {
                        output?.destroy();
                        if (accepted) zsession.abort();
                        else offer.skip();
                        printTransferSummary(
                          ctx,
                          'download',
                          name,
                          transferred,
                          total,
                          startedAt,
                          1,
                          transferError,
                        );
                      }
                    })();
                  });
                  zsession.on('session_end', () => {
                    zmodemActive = false;
                  });
                  try {
                    zsession.start();
                  } catch (startError) {
                    zmodemActive = false;
                    activeZmodemSession = undefined;
                    ctx.onData(
                      Buffer.from(
                        t('\r\n[ShellXu] 无法启动 ZMODEM 接收：{0}\r\n', String(startError)),
                      ),
                    );
                  }
                }
              },
              on_retract: () => {},
            });
            const consume = (data: Buffer) =>
              feedZmodem(sentry, data, (error, zsession) => {
                // Some sz implementations write the restored shell prompt before their final
                // OO bytes. The file has already passed ZEOF at this point; zmodem.js treats
                // that non-standard ordering as fatal and otherwise leaves the parser wedged.
                if (zsession?.type === 'receive' && zsession._got_ZFIN) {
                  zsession._bytes_after_OO = Array.from(data);
                  zsession._on_session_end();
                  ctx.onData(data);
                  return;
                }
                ctx.onData(
                  Buffer.from(
                    t('\r\n[ShellXu] ZMODEM 协议数据异常，终端连接仍保持：{0}\r\n', String(error)),
                  ),
                );
              });
            if (colorSupported) {
              const startup = new SshColorStartup();
              const flushStartup = setTimeout(() => {
                const tail = startup.flush();
                if (tail.length && !finished) consume(tail);
              }, 2000);
              flushStartup.unref();
              stream.on('close', () => clearTimeout(flushStartup));
              stream.on('data', (data: Buffer) => {
                const visible = startup.push(data);
                if (visible.length) consume(visible);
              });
              void writeBytes(Buffer.from(startup.command)).catch(fail);
            } else stream.on('data', consume);
            stream.stderr.on('data', consume);
            stream.on('error', (e: Error) => fail(e));
            stream.on('close', () => fail());
            ready = true;
            clearTimeout(timeout);
            resolve({
              write: (data) => {
                if (zmodemActive)
                  return Promise.reject(new Error(t('ZMODEM 文件传输期间不能发送终端输入')));
                return writeBytes(data);
              },
              cancelTransfer: () => {
                if (!activeZmodemSession) return;
                activeZmodemSession.abort();
                activeZmodemSession = undefined;
                zmodemActive = false;
              },
              close: () => {
                fail();
              },
              resize: (cols, rows) => {
                if (!finished) channel?.setWindow(rows, cols, 0, 0);
              },
              pause: () => {
                terminalPaused = true;
                channel?.pause();
                channel?.stderr.pause();
              },
              resume: () => {
                terminalPaused = false;
                resumeInputIfReady();
              },
            });
          },
        );
      });
      const config: ConnectConfig = {
        host: profile.host,
        port: profile.port,
        username: profile.username,
        readyTimeout: 0,
        keepaliveInterval: profile.keepAlive ? profile.keepAliveInterval * 1000 : 0,
        keepaliveCountMax: 3,
        hostVerifier: (key: Buffer, callback: (trusted: boolean) => void) => {
          clearTimeout(timeout); // Human fingerprint verification is not a network timeout.
          ctx.verifyHost(Buffer.from(key)).then(
            (trusted) => {
              if (finished) return;
              startTimeout();
              callback(!ctx.signal.aborted && trusted);
            },
            (error) => {
              verificationError = error;
              callback(false);
            },
          );
        },
        ...(profile.auth === 'key'
          ? { privateKey, passphrase: ctx.secret || undefined }
          : { password: ctx.secret ?? '' }),
      };
      try {
        startTimeout();
        client.connect(config);
      } catch (e) {
        fail(e as Error);
      }
    });
  }
}
