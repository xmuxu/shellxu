import { app } from 'electron';
// Dispatch before importing GUI startup, taking its instance lock or loading native transports.
if (process.argv.includes('--agent-mcp') || process.argv.includes('--agent-cli')) {
  process.stderr.write(
    'Windows stdio requires the bundled Node runtime mode. Use ShellXuAgent.cmd or copy MCP configuration from Tools > Agent Control.\n',
  );
  process.exit(2);
} else {
  // The DOM terminal needs no WebGL. Avoid the persistent GPU allocation on
  // Windows; do this before loading GUI startup and before Electron is ready.
  if (process.platform === 'win32') app.disableHardwareAcceleration();
  void import('./main');
}
