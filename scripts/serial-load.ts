import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigStore } from '../src/main/store';
import { SessionManager } from '../src/main/sessions';
import { TransportRegistry, type TransportContext } from '../src/main/transports/types';
import { testDirectory, serialProfile } from '../tests/helpers';

async function run() {
  const dir = await testDirectory('serial-load-');
  const store = new ConfigStore(dir);
  await store.load();
  const inputs: TransportContext[] = [];
  let pauses = 0,
    peak = 0,
    peakHeap = 0;
  const ack = new Map<string, number>(),
    display = new Map<string, number>();
  const manager = new SessionManager(
    new TransportRegistry().register({
      kind: 'serial',
      open: async (_, ctx) => {
        inputs.push(ctx);
        return {
          write: async () => {},
          close() {},
          pause() {
            pauses++;
          },
          resume() {},
        };
      },
    }),
    store,
    { get: async () => undefined, set: async () => {}, delete: async () => {} },
    (e) => {
      if (e.type === 'notice') throw Error(e.message);
      if (e.type === 'data') {
        ack.set(e.id, (ack.get(e.id) || 0) + e.data.length);
        display.set(e.id, (display.get(e.id) || 0) + e.data.length);
      }
    },
    async () => true,
  );
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const { id } = manager.create(serialProfile({ path: 'COM_' + i, baudRate: 1500000 }));
    ids.push(id);
    await manager.connect(id);
    await manager.toggleLog(id, async () => dir + '/' + i + '.log');
  }
  const seconds = Number(process.argv[2] || 60);
  const baseline = process.memoryUsage().rss;
  const line = (i: number, n: number) =>
    i + '-' + String(n).padStart(9, '0') + ' 串口 ' + 'a'.repeat(129);
  const bytes = Buffer.byteLength(line(0, 0) + '\r\n');
  const start = performance.now();
  let sent = 0,
    sample = 30000;
  function drain() {
    for (const [id, size] of ack) {
      ack.delete(id);
      manager.ack(id, size);
    }
  }
  while (sent < seconds * 1000) {
    const count = Math.min(
      100,
      seconds * 1000 - sent,
      Math.floor(performance.now() - start) - sent,
    );
    if (count <= 0) {
      await sleep(8);
      continue;
    }
    for (let i = 0; i < 5; i++) {
      const data = Buffer.from(
        Array.from({ length: count }, (_, j) => line(i, sent + j) + '\r\n').join(''),
      );
      for (let j = 0; j < data.length; j += 253) inputs[i].onData(data.subarray(j, j + 253));
    }
    sent += count;
    // Acknowledge slowly for three seconds out of every ten. Continue injecting
    // all bytes even when the old implementation requests a transport pause.
    if (sent % 10000 >= 3000) drain();
    const mem = process.memoryUsage();
    if (sent >= sample) {
      console.log({ sent, rss: mem.rss, heap: mem.heapUsed });
      sample += 30000;
    }
    peak = Math.max(peak, mem.rss);
    peakHeap = Math.max(peakHeap, mem.heapUsed);
  }
  while (ack.size) drain();
  const end = process.memoryUsage().rss;
  console.log({
    sent,
    bytes,
    pauses,
    baseline,
    peak,
    peakHeap,
    end,
    elapsed: performance.now() - start,
    stats: manager.serialStats(ids[0]),
  });
  for (const id of ids) {
    const stats = manager.serialStats(id)!;
    assert.equal(stats.receivedBytes, bytes * sent);
    assert.equal(stats.pendingChars, 0);
    assert.equal(stats.skippedChars, 0);
  }
  await manager.shutdown();
  for (let i = 0; i < 5; i++) {
    let n = 0;
    for await (const row of createInterface({
      input: createReadStream(dir + '/' + i + '.log'),
      crlfDelay: Infinity,
    })) {
      assert.equal(row.replace(/^\[.*?\] /, ''), line(i, n++));
    }
    assert.equal(n, sent);
    assert.equal(display.get(ids[i]), sent * (line(i, 0).length + 2));
  }
  console.log('verified rows', sent * 5);
  assert.equal(pauses, 0);
  await rm(dir, { recursive: true, force: true });
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
