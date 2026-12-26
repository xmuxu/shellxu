import type { SessionEvent } from '../shared/model';

// Batch only GUI display traffic. Logging, transfer parsing and agent output
// observers remain on the original stream in SessionManager.
export class SessionEventBatcher {
  private pending = new Map<string, { chunks: string[]; size: number }>();
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  constructor(
    private send: (event: SessionEvent) => void,
    private delayMs: number | (() => number) = 8,
    private limit = 64 * 1024,
  ) {}

  push(event: SessionEvent) {
    if (this.disposed) return;
    if (event.type !== 'data') {
      // Never let a disconnect, transfer status or notice overtake its output.
      this.flush();
      this.send(event);
      return;
    }
    if (!event.data) return;
    // Transports already coalesce large reads. Copying those strings again
    // increases the heap high-water mark without reducing enough IPC traffic.
    if (event.data.length >= Math.min(this.limit, 4096)) {
      this.flushSession(event.id);
      this.send(event);
      return;
    }
    const previous = this.pending.get(event.id);
    if (previous && previous.size + event.data.length > this.limit) this.flushSession(event.id);
    let batch = this.pending.get(event.id);
    if (!batch) {
      batch = { chunks: [], size: 0 };
      this.pending.set(event.id, batch);
    }
    batch.chunks.push(event.data);
    batch.size += event.data.length;
    if (batch.size >= this.limit) this.flushSession(event.id);
    if (this.pending.size && !this.timer) {
      const delay = typeof this.delayMs === 'function' ? this.delayMs() : this.delayMs;
      this.timer = setTimeout(() => this.flush(), delay);
      this.timer.unref?.();
    }
  }

  private flushSession(id: string) {
    const batch = this.pending.get(id);
    if (!batch) return;
    this.pending.delete(id);
    this.send({
      type: 'data',
      id,
      data: batch.chunks.length === 1 ? batch.chunks[0] : batch.chunks.join(''),
    });
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const id of this.pending.keys()) this.flushSession(id);
  }

  dispose() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.disposed = true;
  }
}
