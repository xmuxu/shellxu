import type { AgentStatus } from '../shared/agent';

export function agentStdioExample(launcher: string, directory: string): AgentStatus['mcpStdio'] {
  const args = [
    '/d',
    '/v:off',
    '/c',
    'call',
    launcher,
    '--agent-mcp',
    '--agent-data-dir',
    directory,
  ];
  return {
    type: 'stdio',
    command: 'cmd.exe',
    // CALL avoids CMD's special treatment of a quoted executable immediately
    // following /c. The same arguments also work with ordinary argv-based clients.
    parameters: `/d /v:off /c call "${launcher}" --agent-mcp --agent-data-dir "${directory}"`,
    args,
  };
}

export function agentLauncherScript(executable: string, launchArgs: string[]) {
  const quote = (value: string) => `"${value.replaceAll('%', '%%')}"`;
  return [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal DisableDelayedExpansion',
    'set "ELECTRON_RUN_AS_NODE=1"',
    `${[executable, ...launchArgs].map(quote).join(' ')} %*`,
    'exit /b %errorlevel%',
    '',
  ].join('\r\n');
}
