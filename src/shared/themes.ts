export const terminalThemeIds = [
  'solarizedDark',
  'oneMonokai',
  'solarizedLight',
  'githubLight',
  'mint',
  'gray',
  'crtClassic',
  'sublimeClassic',
  'sublimeSpectrum',
  'monokaiPro',
] as const;

export type TerminalThemeId = (typeof terminalThemeIds)[number];
export type CustomThemeId = `custom:${string}`;
export type ThemeId = TerminalThemeId | CustomThemeId;

export const terminalColorKeys = [
  'background',
  'foreground',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
  'selectionBackground',
  'selectionForeground',
  'cursor',
  'cursorAccent',
] as const;
export const interfaceColorKeys = [
  'text',
  'muted',
  'menu',
  'accent',
  'error',
  'buttonText',
] as const;
export type TerminalColorKey = (typeof terminalColorKeys)[number];
export type InterfaceColorKey = (typeof interfaceColorKeys)[number];
const hexColor = z
  .string()
  .regex(/^#[\da-f]{6}$/i, '请使用 #RRGGBB 颜色值')
  .transform((value) => value.toLowerCase());
export const themeColorsSchema = z.object({
  terminal: z.partialRecord(z.enum(terminalColorKeys), hexColor).default({}),
  ui: z.partialRecord(z.enum(interfaceColorKeys), hexColor).default({}),
});
export type ThemeColors = z.infer<typeof themeColorsSchema>;
export const customThemeIdSchema = z
  .string()
  .regex(/^custom:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i)
  .transform((value) => value as CustomThemeId);
export const customThemeSchema = z.object({
  id: customThemeIdSchema,
  name: z.string().trim().min(1).max(40),
  base: z.enum(terminalThemeIds),
  colors: themeColorsSchema,
});
export type CustomTheme = z.infer<typeof customThemeSchema>;

const legacyThemes: Record<string, TerminalThemeId> = {
  shellxu: 'oneMonokai',
  shellhub: 'oneMonokai',
  dracula: 'oneMonokai',
  oneDark: 'oneMonokai',
  nord: 'oneMonokai',
  gruvboxDark: 'oneMonokai',
  tokyoNight: 'oneMonokai',
  light: 'githubLight',
  oneLight: 'githubLight',
};

export function normalizeTerminalTheme(value: unknown): unknown {
  return typeof value === 'string' && Object.hasOwn(legacyThemes, value)
    ? legacyThemes[value]
    : value;
}
import { z } from 'zod';
