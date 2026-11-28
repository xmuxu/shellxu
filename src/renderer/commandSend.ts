export type CommandTarget = { id: string; displayPaused?: boolean };

export async function writeTerminalCommand(
  target: CommandTarget,
  command: string,
  sendEnter: boolean,
  togglePause: (id: string) => Promise<unknown>,
  write: (id: string, data: string) => Promise<unknown>,
) {
  if (target.displayPaused) await togglePause(target.id);
  await write(target.id, command + (sendEnter ? '\r' : ''));
}
