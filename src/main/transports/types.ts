import { t } from '../../shared/uiLanguage';
import type { LocalSessionMetadata, Profile, SessionView } from '../../shared/model';

export interface Transport {
  write(data: Buffer): Promise<void>;
  close(): void | Promise<void>;
  resize?(cols: number, rows: number): void;
  sendBreak?(): Promise<void>;
  cancelTransfer?(): void;
  pause(): void;
  resume(): void;
}
export interface TransportContext {
  signal: AbortSignal;
  cols: number;
  rows: number;
  secret?: string;
  onData(data: Buffer): void;
  onMetadata?(metadata: LocalSessionMetadata): void;
  onClose(error?: Error, details?: { exitCode?: number }): void;
  onNotice?(message: string): void;
  onTransfer?(transfer?: NonNullable<SessionView['transfer']>): void;
  verifyHost(key: Buffer): Promise<boolean>;
}
export interface TransportAdapter {
  kind: Profile['kind'];
  open(profile: Profile, context: TransportContext): Promise<Transport>;
}
export class TransportRegistry {
  private adapters = new Map<string, TransportAdapter>();
  register(adapter: TransportAdapter) {
    if (this.adapters.has(adapter.kind)) throw new Error(t('重复注册连接协议：') + adapter.kind);
    this.adapters.set(adapter.kind, adapter);
    return this;
  }
  registerLazy(kind: Profile['kind'], load: () => Promise<TransportAdapter>) {
    let pending: Promise<TransportAdapter> | undefined;
    return this.register({
      kind,
      async open(profile, context) {
        if (context.signal.aborted) throw new Error(t('已取消连接'));
        const adapter = await (pending ??= load().catch((error) => {
          pending = undefined;
          throw error;
        }));
        if (context.signal.aborted) throw new Error(t('已取消连接'));
        return adapter.open(profile, context);
      },
    });
  }
  open(profile: Profile, context: TransportContext) {
    const adapter = this.adapters.get(profile.kind);
    if (!adapter) throw new Error(t('不支持的连接协议：') + profile.kind);
    return adapter.open(profile, context);
  }
}
