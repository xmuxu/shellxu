import { Server, utils, type Connection, type ServerChannel, type WindowChangeInfo } from 'ssh2';
import type { AddressInfo } from 'node:net';

export async function startSshServer(
  publicKey?: string,
  onData?: (stream: ServerChannel, data: Buffer) => boolean,
) {
  const hostKey = utils.generateKeyPairSync('ed25519');
  const parsed = publicKey ? utils.parseKey(publicKey) : undefined;
  const connections = new Set<Connection>();
  const sizes: WindowChangeInfo[] = [];
  const received: string[] = [];
  const shells = new Set<ServerChannel>();
  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    connections.add(client);
    client.on('close', () => connections.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.username !== 'test') return ctx.reject();
      if (ctx.method === 'password' && ctx.password === 'test-secret') return ctx.accept();
      if (
        ctx.method === 'publickey' &&
        parsed &&
        !(parsed instanceof Error) &&
        parsed.getPublicSSH().equals(ctx.key.data)
      ) {
        if (!ctx.signature || parsed.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true)
          return ctx.accept();
      }
      ctx.reject();
    });
    client.on('ready', () =>
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (allow) => allow());
        session.on('window-change', (allow, _reject, info) => {
          sizes.push(info);
          allow?.();
        });
        session.on('shell', (allow) => {
          const stream = allow();
          shells.add(stream);
          stream.on('close', () => shells.delete(stream));
          stream.on('error', () => {});
          stream.write('\x1b[32m你好 ShellXu\x1b[0m\r\nERROR sample\r\n$ ');
          stream.on('data', (data: Buffer) => {
            if (onData?.(stream, data)) return;
            received.push(data.toString());
            stream.write(data);
          });
        });
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    sizes,
    hostKey,
    received,
    send: (data: string | Buffer) => {
      for (const stream of shells) stream.write(data);
    },
    close: async () => {
      for (const c of connections) c.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
export async function until(predicate: () => boolean, message = '等待超时', timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
