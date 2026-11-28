import type { Bridge } from '../shared/model';
export const api = window.shellxu as Bridge;
export const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': Error: /,
    '',
  );
