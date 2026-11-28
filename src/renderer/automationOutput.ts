import type { AutomationRunEvent, AutomationRunSnapshot } from '../shared/model';

export type DisplayRun = AutomationRunSnapshot & {
  status: 'running' | 'completed' | 'stopped' | 'failed';
  message?: string;
};
export type AutomationOutputState = { runs: DisplayRun[]; selectedId: string };
export const emptyAutomationOutput: AutomationOutputState = { runs: [], selectedId: '' };
type Action =
  | {
      type: 'load';
      runs: AutomationRunSnapshot[];
      preferredRunId?: string;
      activeSessionId: string;
    }
  | { type: 'event'; event: AutomationRunEvent }
  | { type: 'events'; events: AutomationRunEvent[] }
  | { type: 'select'; runId: string };

export function automationOutputReducer(
  state: AutomationOutputState,
  action: Action,
): AutomationOutputState {
  if (action.type === 'events')
    return action.events.reduce(
      (next, event) => automationOutputReducer(next, { type: 'event', event }),
      state,
    );
  if (action.type === 'select')
    return state.runs.some((run) => run.runId === action.runId)
      ? { ...state, selectedId: action.runId }
      : state;
  if (action.type === 'load') {
    const preferred =
      action.runs.find((run) => run.runId === action.preferredRunId) ||
      action.runs.find((run) => run.sessionId === action.activeSessionId) ||
      action.runs[0];
    return {
      runs: action.runs.map((run) => ({ ...run, status: 'running' })),
      selectedId: preferred?.runId || '',
    };
  }
  const event = action.event;
  if (event.type === 'started') {
    if (state.runs.some((run) => run.runId === event.runId))
      return { ...state, selectedId: event.runId };
    // Bound completed output retained while this dialog is open; running jobs stay available.
    let completed = 0;
    const kept = [...state.runs]
      .reverse()
      .filter((run) => run.status === 'running' || completed++ < 5)
      .reverse();
    return {
      selectedId: event.runId,
      runs: [...kept, { ...event, output: '', outputCursor: 0, status: 'running' }],
    };
  }
  return {
    ...state,
    runs: state.runs.map((run) => {
      if (run.runId !== event.runId) return run;
      if (event.type === 'renamed') return { ...run, sessionName: event.sessionName };
      if (event.type === 'finished') {
        if (run.status !== 'running') return run;
        return {
          ...run,
          status: event.status,
          message: event.message,
          output: `${run.output}\n[${event.status}] ${event.message}\n`.slice(-100_000),
        };
      }
      if (event.source !== 'script' && event.source !== 'error') return run;
      // A snapshot may already contain events queued while its IPC response was in flight.
      const unseen =
        event.outputCursor === undefined
          ? event.text.length
          : event.outputCursor - (run.outputCursor || 0);
      if (unseen <= 0) return run;
      return {
        ...run,
        output: (run.output + event.text.slice(-unseen)).slice(-100_000),
        outputCursor: event.outputCursor ?? (run.outputCursor || 0) + event.text.length,
      };
    }),
  };
}
