import { writeFileSync } from 'node:fs';
import { Agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';
import { z } from 'zod';

import { outcomeFromError } from '../core/codex/contract.js';
import { formatTranscriptMarkdown } from '../core/format.js';
import { summarizeTarget, targetSchema } from '../gbot.js';
import {
  backendFlagsSchema,
  failureDocumentSchema,
  openBackendFromInput,
} from './_shared.js';

export const config = {
  description: 'Export paginated conversation history for a Grok Bot bot or group as markdown, json, or jsonl.',
  exitCode: 'result',
  inputJsonSchema: {
    additionalProperties: false,
    properties: {
      beforeSeq: { description: 'Start exporting entries strictly before this sequence cursor', type: 'number' },
      dir: { description: 'Agents directory for --files mode', type: 'string' },
      files: { description: 'Force the on-disk agents store', type: 'boolean' },
      format: {
        default: 'markdown',
        description: 'Export format: markdown (or md), json, or jsonl',
        enum: ['markdown', 'md', 'json', 'jsonl'],
        type: 'string',
      },
      gateway: { description: 'Force the live gateway', type: 'boolean' },
      limit: { default: 500, description: 'Maximum total entries to export (1-5000)', type: 'number' },
      maxPages: { default: 25, description: 'Maximum pagination pages to fetch (1-100)', type: 'number' },
      out: { description: 'Optional file path to write the exported content', type: 'string' },
      since: { description: 'Lower timestamp bound (ISO-8601 or epoch ms)', type: 'string' },
      target: { description: 'Bot or group name or id', type: 'string' },
      until: { description: 'Upper timestamp bound (ISO-8601 or epoch ms)', type: 'string' },
    },
    required: ['target'],
    type: 'object',
  },
  positionals: ['target'],
} satisfies CliRouteConfig;

export const inputSchema = backendFlagsSchema
  .extend({
    beforeSeq: z.number().int().min(0).optional(),
    format: z.enum(['markdown', 'md', 'json', 'jsonl']).default('markdown'),
    limit: z.number().int().min(1).max(5000).default(500),
    maxPages: z.number().int().min(1).max(100).default(25),
    out: z.string().trim().min(1).optional(),
    since: z.string().trim().min(1).max(64).optional(),
    target: z.string().min(1),
    until: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

const exportSuccessSchema = z
  .object({
    content: z.string(),
    entries: z.array(z.json()),
    entryCount: z.number().int().min(0),
    exitCode: z.literal(0),
    format: z.enum(['markdown', 'json', 'jsonl']),
    nextBeforeSeq: z.number().int().min(0).optional(),
    outputPath: z.string().optional(),
    pages: z.number().int().min(0),
    target: targetSchema,
    truncated: z.boolean(),
  })
  .strict();

export const resultSchema = z.union([exportSuccessSchema, failureDocumentSchema]);

export default async function exportRoute({ input, signal }: CliRouteProps<typeof inputSchema>) {
  try {
    const backend = await openBackendFromInput(input, { requiresGateway: true });
    const exported = await backend.exportTranscript(input.target, {
      beforeSeq: input.beforeSeq,
      limit: input.limit,
      maxPages: input.maxPages,
      signal,
      sinceMs: input.since,
      untilMs: input.until,
    });
    const format = input.format === 'md' ? ('markdown' as const) : input.format;
    const target = summarizeTarget(exported.target);
    const content =
      format === 'markdown'
        ? formatTranscriptMarkdown(exported)
        : format === 'jsonl'
          ? exported.entries.map((entry: unknown) => JSON.stringify(entry)).join('\n')
          : JSON.stringify(
              {
                target,
                entryCount: exported.entries.length,
                pages: exported.pages,
                truncated: exported.truncated,
                ...(exported.nextBeforeSeq !== undefined ? { nextBeforeSeq: exported.nextBeforeSeq } : {}),
                entries: exported.entries,
              },
              null,
              2,
            );
    if (input.out) {
      writeFileSync(input.out, `${content}\n`, 'utf8');
    }
    const value: z.infer<typeof exportSuccessSchema> = {
      content,
      entries: exported.entries as z.infer<ReturnType<typeof z.json>>[],
      entryCount: exported.entries.length,
      exitCode: 0 as const,
      format,
      ...(exported.nextBeforeSeq !== undefined ? { nextBeforeSeq: exported.nextBeforeSeq } : {}),
      ...(input.out ? { outputPath: input.out } : {}),
      pages: exported.pages,
      target,
      truncated: Boolean(exported.truncated),
    };
    const text = input.out
      ? `Exported ${value.entryCount} entries (${value.format}, ${value.pages} page${value.pages === 1 ? '' : 's'}) to ${input.out}${value.nextBeforeSeq !== undefined ? ` (nextBeforeSeq: ${value.nextBeforeSeq})` : ''}.`
      : content;
    return (
      <Agent.Result value={value}>
        <Agent.Text>{text}</Agent.Text>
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
