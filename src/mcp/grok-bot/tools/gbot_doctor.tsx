import { Agent } from '@agent-bundle/runtime';
import { defineTool } from 'agent-bundle/routes';
import { z } from 'zod';

import {
  collectDoctorReport,
  doctorResultSchema as resultSchema,
  formatDoctorReport,
} from '../../../core/doctor-routes.js';
import { withRedactedErrors } from '../../../gbot.js';

export const inputSchema = z
  .object({
    probe: z.boolean().default(false),
  })
  .strict();

export default defineTool(
  {
    excludeClients: ['grok bot', 'grokbot', 'grok-bot'],
    annotations: { readOnlyHint: true },
    title: 'Diagnose Grok Bot auth and gateway',
    description:
      'Inspect Grok Bot auth sources, descriptor state, and optional read-only live gateway health/roster probe (never sends messages).',
    inputSchema,
    resultSchema,
    inputJsonSchema: {
      additionalProperties: false,
      properties: {
        probe: {
          default: false,
          description: 'Run a read-only live gateway /health and listAgents probe.',
          type: 'boolean',
        },
      },
      type: 'object',
    },
  },
  async ({ probe }) => {
    const value = await withRedactedErrors(() => collectDoctorReport({ probe }));
    return (
      <Agent.Result value={value}>
        <Agent.Text>{formatDoctorReport(value)}</Agent.Text>
      </Agent.Result>
    );
  },
);
