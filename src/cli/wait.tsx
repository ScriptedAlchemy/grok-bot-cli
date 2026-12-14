import { Agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';
import { z } from 'zod';

import { outcomeFromError } from '../core/codex/contract.js';
import {
  formatWaitText,
  toWaitOutcome,
  waitBaseFields,
  waitCliResultSchema,
} from '../core/wait-routes.js';
import { backendFlagsSchema, openBackendFromInput } from './_shared.js';

export const config = {
  description: 'Wait for a Grok Bot bot or group reply by read-only bounded polling of the thread tail.',
  exitCode: 'result',
  inputJsonSchema: {
    additionalProperties: false,
    properties: {
      after: { description: 'Wait for a reply strictly after this entry id / cursor', type: 'string' },
      clientNonce: { description: 'Wait for a reply after the user message carrying this clientNonce', type: 'string' },
      dir: { description: 'Agents directory for --files mode', type: 'string' },
      files: { description: 'Force the on-disk agents store', type: 'boolean' },
      full: { description: 'Show full reply text in human output', type: 'boolean' },
      gateway: { description: 'Force the live gateway', type: 'boolean' },
      intervalMs: { default: 1500, description: 'Polling interval in milliseconds (50-30000)', type: 'number' },
      limit: { default: 40, description: 'Trailing entries inspected per poll (1-200)', type: 'number' },
      target: { description: 'Bot or group name or id', type: 'string' },
      timeoutMs: { default: 60000, description: 'Bounded wait timeout in milliseconds (1-600000)', type: 'number' },
    },
    required: ['target'],
    type: 'object',
  },
  positionals: ['target'],
  render: { maxElapsedMs: 660000 },
} satisfies CliRouteConfig;

export const inputSchema = backendFlagsSchema
  .extend({
    ...waitBaseFields,
    full: z.boolean().default(false),
  })
  .strict()
  .refine(
    (input) => input.after === undefined || input.clientNonce === undefined,
    'Specify either --after or --client-nonce, not both',
  );

export const resultSchema = waitCliResultSchema;

export default async function wait({ input, signal }: CliRouteProps<typeof inputSchema>) {
  let value: z.infer<typeof resultSchema>;
  let text: string;
  try {
    const backend = await openBackendFromInput(input, { requiresGateway: true });
    const raw = await backend.wait(input.target, {
      after: input.after,
      clientNonce: input.clientNonce,
      intervalMs: input.intervalMs,
      limit: input.limit,
      signal,
      timeoutMs: input.timeoutMs,
    });
    const outcome = toWaitOutcome(raw);
    value = outcome;
    text = formatWaitText(outcome, { full: input.full });
  } catch (error) {
    const failed = outcomeFromError(error);
    value = failed;
    text = failed.error;
  }
  return (
    <Agent.Result value={value}>
      <Agent.Text>{text}</Agent.Text>
    </Agent.Result>
  );
}
