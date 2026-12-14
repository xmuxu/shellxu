import { t } from '../shared/uiLanguage';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const probeOptions = { windowsHide: true, timeout: 3000, maxBuffer: 64 * 1024 };
const storeAliasDirectory = /(?:^|[\\/])WindowsApps[\\/]?$/i;

export async function inspectPython(executable: string) {
  if (!path.isAbsolute(executable) || path.basename(executable).toLowerCase() !== 'python.exe')
    throw new Error(t('请选择已安装的 python.exe'));
  if (storeAliasDirectory.test(path.dirname(executable)))
    throw new Error(t('请选择 Python 安装目录或虚拟环境中的 python.exe'));
  if (!existsSync(executable)) throw new Error(t('找不到选定的 python.exe'));
  let stdout: string;
  try {
    ({ stdout } = await exec(
      executable,
      ['-I', '-S', '-c', 'import sys; print("%d.%d.%d" % sys.version_info[:3])'],
      probeOptions,
    ));
  } catch {
    throw new Error(t('无法运行选定的 Python，请检查安装或重新选择 python.exe'));
  }
  const version = stdout.trim();
  const match = /^(\d+)\.(\d+)\.\d+$/.exec(version);
  if (!match) throw new Error(t('无法识别选定解释器的 Python 版本'));
  if (+match[1] !== 3 || +match[2] < 7)
    throw new Error(
      t('检测到 Python {0}，ShellXu 需要 Python 3.7 或更高的 Python 3 版本', version),
    );
  return { executable, version };
}

export async function findAutomationPython(configuredPath: string) {
  if (configuredPath) return inspectPython(configuredPath);
  const directories = (process.env.PATH || '')
    .split(path.delimiter)
    .map((entry) => entry.replace(/^"|"$/g, ''));
  const installed = new Set<string>();
  const launchers = new Set<string>();
  for (const directory of [...directories, process.env.SystemRoot || 'C:\\Windows']) {
    if (!path.isAbsolute(directory)) continue;
    // The Store alias is also present on machines with no Python installed.
    if (!storeAliasDirectory.test(directory)) installed.add(path.join(directory, 'python.exe'));
    const launcher = path.join(directory, 'py.exe');
    if (existsSync(launcher)) launchers.add(launcher);
  }
  for (const launcher of launchers) {
    // Listing installed paths avoids the install manager's on-demand installation.
    const result = await exec(launcher, ['--list-paths'], probeOptions).catch(() => undefined);
    for (const line of result?.stdout.split(/\r?\n/) || []) {
      const candidate = /(?:[a-z]:[\\/]|\\\\)[^\r\n]*[\\/]python\.exe(?=\s*$)/i.exec(line)?.[0];
      if (candidate) installed.add(candidate);
    }
  }
  let failure: unknown;
  for (const candidate of installed) {
    if (!existsSync(candidate)) continue;
    try {
      return await inspectPython(candidate);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
  throw new Error(t('未检测到 Python。请安装 Python 3.7 或以上版本，或手动选择 python.exe'));
}

// Executed by Python 3.7 and newer. Reuse the PowerShell runner's per-run pipe.
export const pythonBootstrap = String.raw`
import json
import os
import runpy
import sys
import threading

script = os.environ["SHELLXU_AUTOMATION_SCRIPT"]
sys.path.insert(0, os.path.dirname(script))
lock = threading.Lock()

with open(r"\\.\pipe" + "\\" + os.environ["SHELLXU_AUTOMATION_PIPE"], "r+b", buffering=0) as pipe:
    def request(payload):
        with lock:
            data = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
            while data:
                size = pipe.write(data)
                if not size:
                    raise RuntimeError("ShellXu command pipe closed")
                data = data[size:]
            reply = pipe.readline()
            if not reply:
                raise RuntimeError("ShellXu command pipe closed")
            result = json.loads(reply.decode("utf-8"))
            if not result.get("ok"):
                raise RuntimeError(result.get("error", "SendCommand failed"))
            return result.get("result")

    def SendCommand(text):
        if not isinstance(text, str):
            raise TypeError("SendCommand expects a string")
        request({"text": text})

    def SendText(text):
        return request({"type": "sendText", "text": text})

    def ReadOutput(from_cursor=0):
        return request({"type": "readOutput", "fromCursor": from_cursor})

    def WaitForOutput(text, timeout_ms=5000, from_cursor=None):
        return request({"type": "waitForOutput", "text": text,
                        "timeoutMs": timeout_ms, "fromCursor": from_cursor})
    try:
        runpy.run_path(script, init_globals={
            "SendCommand": SendCommand, "SendText": SendText,
            "ReadOutput": ReadOutput, "WaitForOutput": WaitForOutput,
        }, run_name="__main__")
    finally:
        with lock:
            try:
                pipe.write(b'{"type":"done"}\n')
            except OSError:
                pass
`;
