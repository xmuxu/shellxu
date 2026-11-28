import type { SessionEvent, SessionEventOptions } from './model';

// Filter in the preload world, before contextBridge copies data into a callback.
// Background/unrelated terminals never need another session's output payload.
export function routeSessionEvent(
  event: SessionEvent,
  options?: SessionEventOptions,
): SessionEvent | undefined {
  const id = event.type === 'state' ? event.session.id : event.id;
  if (options?.sessionId && options.sessionId !== id) return undefined;
  return options?.metadataOnly && event.type === 'data'
    ? { type: 'data', id: event.id, data: '' }
    : event;
}
