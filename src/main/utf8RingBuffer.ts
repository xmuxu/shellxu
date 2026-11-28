// Bounded byte storage for agent output. Reuse memory once full instead of
// retaining thousands of small Buffers and copying their trimmed prefixes.
export class Utf8RingBuffer {
  private storage = Buffer.alloc(0);
  private head = 0;
  length = 0;
  constructor(private maximum = 2 * 1024 * 1024) {}

  append(bytes: Buffer) {
    if (!bytes.length) return;
    if (bytes.length >= this.maximum) {
      let begin = bytes.length - this.maximum;
      while (begin < bytes.length && (bytes[begin] & 0xc0) === 0x80) begin++;
      this.head = 0;
      this.length = 0;
      this.reserve(bytes.length - begin);
      this.length = bytes.copy(this.storage, 0, begin);
      return;
    }
    let remove = Math.max(0, this.length + bytes.length - this.maximum);
    while (remove < this.length && (this.at(remove) & 0xc0) === 0x80) remove++;
    if (remove) {
      this.head = (this.head + remove) % this.storage.length;
      this.length -= remove;
    }
    this.reserve(this.length + bytes.length);
    const tail = (this.head + this.length) % this.storage.length;
    const first = bytes.copy(this.storage, tail, 0, this.storage.length - tail);
    if (first < bytes.length) bytes.copy(this.storage, 0, first);
    this.length += bytes.length;
  }

  private at(offset: number) {
    return this.storage[(this.head + offset) % this.storage.length];
  }

  private reserve(required: number) {
    if (required <= this.storage.length) return;
    const capacity = Math.min(this.maximum, Math.max(8192, 2 ** Math.ceil(Math.log2(required))));
    const next = Buffer.allocUnsafe(capacity);
    if (this.length) {
      const first = Math.min(this.length, this.storage.length - this.head);
      this.storage.copy(next, 0, this.head, this.head + first);
      if (first < this.length) this.storage.copy(next, first, 0, this.length - first);
    }
    this.storage = next;
    this.head = 0;
  }

  read(offset: number, limit: number) {
    const size = Math.max(0, Math.min(limit, this.length - offset));
    const result = Buffer.allocUnsafe(size);
    if (!size) return result;
    const begin = (this.head + offset) % this.storage.length;
    const first = Math.min(size, this.storage.length - begin);
    this.storage.copy(result, 0, begin, begin + first);
    if (first < size) this.storage.copy(result, first, 0, size - first);
    return result;
  }
}
