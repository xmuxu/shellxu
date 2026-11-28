import { spawn } from 'node:child_process';
import readline from 'node:readline';

// Exercise the exact single-string parameters shown in the three-field form.
export async function probeRawMcp(command: string, parameters: string) {
  const child = spawn(command, [parameters], {
    windowsVerbatimArguments: true,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let diagnostics = '';
  child.stderr.on('data', (bytes) => {
    diagnostics = (diagnostics + bytes.toString()).slice(-65536);
  });
  const pending = new Map<
    number,
    { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
  >();
  const fail = (error: Error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };
  child.on('error', fail);
  child.on('exit', () => fail(new Error(`MCP exited: ${diagnostics}`)));
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    try {
      const response = JSON.parse(line);
      const request = pending.get(response.id);
      if (!request) return;
      pending.delete(response.id);
      clearTimeout(request.timer);
      if (response.error) request.reject(new Error(response.error.message));
      else request.resolve(response.result);
    } catch (error) {
      fail(error as Error);
    }
  });
  let nextId = 0;
  const request = (method: string, params: object = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout: ${method}; ${diagnostics}`));
      }, 10000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  try {
    await request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'ThreeFieldProbe', version: '1.0' },
    });
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
    );
    const tools = await request('tools/list');
    const result = await request('tools/call', { name: 'list_sessions', arguments: {} });
    if (result.isError) throw new Error(result.content[0].text);
    return {
      tools: tools.tools.map((tool: any) => tool.name) as string[],
      sessions: JSON.parse(result.content[0].text) as any[],
    };
  } finally {
    child.stdin.end();
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    lines.close();
  }
}
