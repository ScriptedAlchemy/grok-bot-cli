import { Agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';
import { z } from 'zod';

import {
  collectDoctorReport,
  doctorResultSchema,
  formatDoctorReport,
} from '../core/doctor-routes.js';
import { backendFlagsSchema } from './_shared.js';

export const config = {
  description: 'Show which agents root and auth sources gbot can see.',
  inputJsonSchema: {
    additionalProperties: false,
    properties: {
      dir: { description: 'Agents directory for --files mode', type: 'string' },
      files: { description: 'Force the on-disk agents store', type: 'boolean' },
      gateway: { description: 'Force the live gateway', type: 'boolean' },
      probe: { description: 'Run read-only live gateway health and roster probe (never sends messages)', type: 'boolean' },
    },
    type: 'object',
  },
} satisfies CliRouteConfig;

export const inputSchema = backendFlagsSchema.extend({
  probe: z.boolean().default(false),
}).strict();

export const resultSchema = doctorResultSchema;

export default async function doctor({ input }: CliRouteProps<typeof inputSchema>) {
  const value = await collectDoctorReport({ dir: input.dir, probe: input.probe });
  return (
    <Agent.Result value={value}>
      <Agent.Text>{formatDoctorReport(value)}</Agent.Text>
    </Agent.Result>
  );
}
