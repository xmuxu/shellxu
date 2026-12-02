import type { Bridge } from '../shared/model';
import { t } from '../shared/uiLanguage';
export const api = window.shellxu as Bridge;
export const errorText = (error: unknown) =>
  t(
    (error instanceof Error ? error.message : String(error)).replace(
      /^Error invoking remote method '[^']+': Error: /,
      '',
    ),
  );
