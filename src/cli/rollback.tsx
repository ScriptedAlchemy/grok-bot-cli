import { Agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';

import {
  runSessionControlCli,
  sessionControlInputSchema,
  sessionControlResultSchema,
} from '../core/session-control-routes.js';

export const config = {
  description: 'Roll back the latest conversation turn on a Grok Bot bot or group (routes via box or temporal backend).',
  exitCode: 'result',
  inputJsonSchema: {
    additionalProperties: false,
    properties: {
      dir: { description: 'Agents directory for --files mode', type: 'string' },
      files: { description: 'Force the on-disk agents store', type: 'boolean' },
      gateway: { description: 'Force the live gateway', type: 'boolean' },
      sessionId: { description: 'Optional session id to scope the control operation', type: 'string' },
      target: { description: 'Bot or group name or id', type: 'string' },
    },
    required: ['target'],
    type: 'object',
  },
  positionals: ['target'],
} satisfies CliRouteConfig;

export const inputSchema = sessionControlInputSchema;
export const resultSchema = sessionControlResultSchema;

export default async function rollback({ input, signal }: CliRouteProps<typeof inputSchema>) {
  const { text, value } = await runSessionControlCli('rollback', input, signal);
  return (
    <Agent.Result value={value}>
      <Agent.Text>{text}</Agent.Text>
    </Agent.Result>
  );
}
