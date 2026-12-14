import { Agent, agent } from '@agent-bundle/runtime';
import { defineTool } from 'agent-bundle/routes';

import {
  formatWaitText,
  waitMcpInputSchema as inputSchema,
  waitOperation,
  waitOutcomeSchema as resultSchema,
} from '../../../core/wait-routes.js';

export { inputSchema };

export default defineTool(
  {
    excludeClients: ['grok bot', 'grokbot', 'grok-bot'],
    annotations: { readOnlyHint: true },
    title: 'Wait for a Grok Bot reply',
    description:
      'Wait for a reply in a Grok Bot bot or group thread using read-only bounded polling. Pass after (cursor) or clientNonce from gbot_send to avoid missing fast replies; returns replied, needs-approval, timeout, gap-reset, or aborted.',
    inputSchema,
    resultSchema,
    render: { maxElapsedMs: 660000 },
    inputJsonSchema: {
      additionalProperties: false,
      properties: {
        after: {
          description: 'Wait for a reply strictly after this entry id / cursor.',
          type: 'string',
        },
        clientNonce: {
          description: 'Wait for a reply after the sent user message carrying this clientNonce.',
          type: 'string',
        },
        intervalMs: {
          default: 1500,
          description: 'Polling interval in milliseconds (50-30000).',
          type: 'number',
        },
        limit: {
          default: 40,
          description: 'Trailing entries inspected per poll (1-200).',
          type: 'number',
        },
        target: {
          description: 'Bot or group name or id, for example "General".',
          type: 'string',
        },
        timeoutMs: {
          default: 60000,
          description: 'Bounded wait timeout in milliseconds (1-600000).',
          type: 'number',
        },
      },
      required: ['target'],
      type: 'object',
    },
  },
  async (input) => {
    const context = await agent();
    const out = await waitOperation(input, context.signal);
    return (
      <Agent.Result value={out}>
        <Agent.Text>{formatWaitText(out)}</Agent.Text>
      </Agent.Result>
    );
  },
);
