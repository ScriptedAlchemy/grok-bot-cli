import { Agent } from '@agent-bundle/runtime';
import { defineTool } from 'agent-bundle/routes';
import { z } from 'zod';

import { agentSummarySchema } from '../../../cli/_shared.js';
import { formatRecord, summarize } from '../../../core/format.js';
import { connectGateway, listAgents, withRedactedErrors } from '../../../gbot.js';

export const inputSchema = z
  .object({
    kind: z.enum(['all', 'bot', 'group']).default('all'),
  })
  .strict();

export const resultSchema = z
  .object({
    count: z.number().int().min(0),
    items: z.array(agentSummarySchema),
  })
  .strict();

export default defineTool(
  {
    excludeClients: ['grok bot', 'grokbot', 'grok-bot'],
    annotations: { readOnlyHint: true },
    title: 'List Grok Bot bots and groups',
    description:
      'List available Grok Bot bots and groups from the live gateway, including id, name, kind, harness, and group members.',
    inputSchema,
    resultSchema,
    inputJsonSchema: {
      additionalProperties: false,
      properties: {
        kind: {
          default: 'all',
          description: 'Filter by record kind: all (default), bot, or group.',
          enum: ['all', 'bot', 'group'],
          type: 'string',
        },
      },
      type: 'object',
    },
  },
  async ({ kind }) => {
    const all = await withRedactedErrors(async () => listAgents(await connectGateway(), { fallbackToBackend: true }));
    const rows = kind === 'all'
      ? all
      : all.filter((rec: { isGroup?: boolean }) => (kind === 'group' ? Boolean(rec.isGroup) : !rec.isGroup));
    const items = rows.map(summarize);
    const value = { count: items.length, items };
    const text = rows.length === 0
      ? `No ${kind === 'all' ? 'bots or groups' : `${kind}s`}.`
      : rows.map((rec: Parameters<typeof formatRecord>[0]) => formatRecord(rec, all)).join('\n\n');
    return (
      <Agent.Result value={value}>
        <Agent.Text>{text}</Agent.Text>
      </Agent.Result>
    );
  },
);
