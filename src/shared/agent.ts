export type AgentLeaseView = {
  sessionId: string;
  sessionName: string;
  clientId: string;
  clientName: string;
  expiresAt: number;
};
export type AgentStatus = {
  enabled: boolean;
  pending?: boolean;
  error?: string;
  clients: Array<{ id: string; name: string }>;
  leases: AgentLeaseView[];
  mcpConfig: string;
  mcpConfigJson: string;
  mcpStdio: {
    type: 'stdio';
    command: string;
    parameters: string;
    args: string[];
  };
};
export const agentMethods = [
  'list_sessions',
  'acquire_session',
  'renew_session',
  'release_session',
  'send_command',
  'send_key',
  'read_output',
  'wait_for_output',
  'get_serial_status',
  'mark_debug_log',
  'reconnect_serial',
  'reboot_into_uboot',
] as const;
export type AgentMethod = (typeof agentMethods)[number];
