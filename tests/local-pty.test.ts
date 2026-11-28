import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';

test(
  '真实 ConPTY 支持 CMD 输入、输出、环境变量、缩放和正常退出',
  { skip: process.platform !== 'win32' },
  async () => {
    const script = `
      const pty=require('node-pty');
      const env={...process.env,SHELLXU_PTY_TEST:'local-ok'};
      const terminal=pty.spawn(process.env.ComSpec,[],{cols:80,rows:24,cwd:process.cwd(),env,useConptyDll:false});
      terminal.onData(data=>process.stdout.write(data));
      terminal.onExit(({exitCode})=>{ console.log('EXIT_CODE='+exitCode); process.exit(0); });
      terminal.resize(100,30);
      terminal.write('echo %SHELLXU_PTY_TEST%\\r');
      terminal.write('exit 7\\r');
    `;
    const output = await new Promise<string>((resolve, reject) => {
      execFile(
        process.execPath,
        ['-e', script],
        { cwd: process.cwd(), timeout: 10000 },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
    });
    assert.match(output, /local-ok/);
    assert.match(output, /EXIT_CODE=7/);
  },
);
