import { z } from 'zod';
import type { HistoryProtector } from './history';

const environmentSchema = z.record(
  z.uuid(),
  z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_()]*$/), z.string().max(8192)),
);

export class LocalEnvironmentStore {
  private data: Record<string, Record<string, string>> = {};
  private pending = Promise.resolve();
  constructor(private protector: HistoryProtector) {}
  async load() {
    const value = await this.protector.load();
    this.data = value ? environmentSchema.parse(JSON.parse(value)) : {};
  }
  get(id: string) {
    return structuredClone(this.data[id] || {});
  }
  set(id: string, environment: Record<string, string>) {
    if (Object.keys(environment).length) this.data[id] = structuredClone(environment);
    else delete this.data[id];
    return this.persist();
  }
  delete(id: string) {
    delete this.data[id];
    return this.persist();
  }
  private persist() {
    const value = JSON.stringify(this.data);
    this.pending = this.pending.then(() => this.protector.save(value));
    return this.pending;
  }
}
