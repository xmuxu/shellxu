import { runAgentEntry } from './agentEntry';
void runAgentEntry().catch((error) => {
  process.stderr.write(String(error instanceof Error ? error.message : error) + '\n');
  process.exit(1);
});
