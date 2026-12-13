import { Agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';
import { z } from 'zod';

import { outcomeFromError } from '../core/codex/contract.js';
import { summarizeTarget, targetSchema } from '../gbot.js';
import {
  backendFlagsSchema,
  failureDocumentSchema,
  openBackendFromInput,
} from './_shared.js';

export const config = {
  description: 'Search cloud conversation transcripts via box searchConversation or backend SearchGrokBotTranscripts.',
  exitCode: 'result',
  inputJsonSchema: {
    additionalProperties: false,
    properties: {
      beforeSeq: { description: 'Search entries strictly before this sequence number', type: 'number' },
      continuation: { description: 'Continuation token returned by a previous backend cloud search', type: 'string' },
      dir: { description: 'Agents directory for --files mode', type: 'string' },
      files: { description: 'Force the on-disk agents store', type: 'boolean' },
      gateway: { description: 'Force the live gateway', type: 'boolean' },
      limit: { default: 20, description: 'Maximum matches to return (1-200)', type: 'number' },
      query: { description: 'Search query text', type: 'string' },
      target: { description: 'Optional bot or group name or id (omit for global backend search)', type: 'string' },
    },
    required: ['query'],
    type: 'object',
  },
  positionals: ['query', 'target'],
} satisfies CliRouteConfig;

export const inputSchema = backendFlagsSchema
  .extend({
    beforeSeq: z.number().int().min(0).optional(),
    continuation: z.string().trim().min(1).max(2048).optional(),
    limit: z.number().int().min(1).max(200).default(20),
    query: z.string().trim().min(1).max(512),
    target: z.string().trim().min(1).optional(),
  })
  .strict();

const searchMatchSchema = z
  .object({
    agentId: z.string().optional(),
    entryId: z.string(),
    role: z.string(),
    seq: z.number().int().optional(),
    snippet: z.string(),
    timestampMs: z.number().optional(),
  })
  .strict();

const searchSuccessSchema = z
  .object({
    complete: z.boolean(),
    continuation: z.string().optional(),
    count: z.number().int().min(0),
    coverage: z.enum(['complete', 'recent', 'resumable']),
    exitCode: z.literal(0),
    matches: z.array(searchMatchSchema),
    nextBeforeSeq: z.number().int().min(0).optional(),
    query: z.string(),
    route: z.enum(['box', 'server']),
    target: targetSchema.optional(),
  })
  .strict();

export const resultSchema = z.union([searchSuccessSchema, failureDocumentSchema]);

function stripControls(text: string): string {
  return String(text)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b./g, '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ');
}

export default async function searchRoute({ input, signal }: CliRouteProps<typeof inputSchema>) {
  try {
    const backend = await openBackendFromInput(input, { requiresGateway: true });
    const out = await backend.search(input.query, {
      beforeSeq: input.beforeSeq,
      continuation: input.continuation,
      limit: input.limit,
      signal,
      target: input.target,
    });
    const continuation = 'continuation' in out && typeof out.continuation === 'string' && out.continuation
      ? out.continuation
      : undefined;
    const nextBeforeSeq = 'nextBeforeSeq' in out && typeof out.nextBeforeSeq === 'number'
      ? out.nextBeforeSeq
      : undefined;
    const targetRecord = 'target' in out && out.target ? out.target : undefined;
    const value: z.infer<typeof searchSuccessSchema> = {
      complete: Boolean(out.complete),
      ...(continuation ? { continuation } : {}),
      count: out.matches.length,
      coverage: out.coverage === 'resumable' || out.coverage === 'recent' ? out.coverage : 'complete',
      exitCode: 0 as const,
      matches: out.matches,
      ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
      query: out.query,
      route: out.route === 'server' ? ('server' as const) : ('box' as const),
      ...(targetRecord ? { target: summarizeTarget(targetRecord) } : {}),
    };

    const lines: string[] = [];
    if (value.matches.length === 0) {
      lines.push(`No matches for "${stripControls(value.query)}" (via ${value.route}, coverage: ${value.coverage}).`);
    } else {
      lines.push(
        `Found ${value.count} match${value.count === 1 ? '' : 'es'} for "${stripControls(value.query)}" (via ${value.route}, coverage: ${value.coverage}):`,
      );
      for (const m of value.matches) {
        const ts = typeof m.timestampMs === 'number' && Number.isFinite(m.timestampMs)
          ? ` ${new Date(m.timestampMs).toISOString()}`
          : '';
        const scope = m.agentId ? `${stripControls(m.agentId)}/` : '';
        lines.push(`- [${stripControls(m.role)} ${scope}${stripControls(m.entryId)}${ts}] ${stripControls(m.snippet)}`);
      }
    }
    if (value.continuation) {
      lines.push(`continuation: ${value.continuation}`);
    } else if (value.nextBeforeSeq !== undefined) {
      lines.push(`nextBeforeSeq: ${value.nextBeforeSeq}`);
    }

    return (
      <Agent.Result value={value}>
        <Agent.Text>{lines.join('\n')}</Agent.Text>
      </Agent.Result>
    );
  } catch (error) {
    const failed = outcomeFromError(error);
    return (
      <Agent.Result value={failed}>
        <Agent.Text>{failed.error}</Agent.Text>
      </Agent.Result>
    );
  }
}
