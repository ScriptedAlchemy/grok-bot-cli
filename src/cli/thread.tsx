import { Agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';
import { z } from 'zod';

import { formatTranscript } from '../core/format.js';
import { saveHistory } from '../core/history.js';
import { transcriptDelta, transcriptEntries } from '../core/transcript.js';
import {
  backendFlagsSchema,
  openBackendFromInput,
} from './_shared.js';

export const config = {
  description: 'Read recent or paginated messages in a Grok Bot bot or group thread.',
  inputJsonSchema: {
    additionalProperties: false,
    properties: {
      after: { description: 'Return entries after this opaque entry id', type: 'string' },
      beforeSeq: { description: 'Read older entries strictly before this sequence cursor (from nextBeforeSeq)', type: 'number' },
      dir: { description: 'Agents directory for --files mode', type: 'string' },
      files: { description: 'Force the on-disk agents store', type: 'boolean' },
      full: { description: 'Show full entry text in human output', type: 'boolean' },
      gateway: { description: 'Force the live gateway', type: 'boolean' },
      historyDir: { description: 'Directory containing history.jsonl', type: 'string' },
      limit: { default: 40, description: 'How many entries to return (1-200)', type: 'number' },
      noHistory: { description: 'Skip local history for this command', type: 'boolean' },
      root: { description: 'Read one rooted thread by message id', type: 'string' },
      since: { description: 'Lower timestamp bound (ISO-8601 or epoch ms)', type: 'string' },
      target: { type: 'string' },
      until: { description: 'Upper timestamp bound (ISO-8601 or epoch ms)', type: 'string' },
    },
    required: ['target'],
    type: 'object',
  },
  positionals: ['target'],
} satisfies CliRouteConfig;

export const inputSchema = backendFlagsSchema
  .extend({
    after: z.string().min(1).max(1024).optional(),
    beforeSeq: z.number().int().min(0).optional(),
    full: z.boolean().default(false),
    historyDir: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(200).default(40),
    noHistory: z.boolean().default(false),
    root: z.string().min(1).optional(),
    since: z.string().trim().min(1).max(64).optional(),
    target: z.string().min(1),
    until: z.string().trim().min(1).max(64).optional(),
  })
  .strict()
  .refine((input) => input.after === undefined || input.root === undefined, '--after cannot be combined with --root')
  .refine(
    (input) => input.root === undefined || (input.beforeSeq === undefined && input.since === undefined && input.until === undefined),
    '--root cannot be combined with --before-seq, --since, or --until',
  )
  .refine(
    (input) => input.after === undefined || (input.beforeSeq === undefined && input.since === undefined && input.until === undefined),
    '--after cannot be combined with --before-seq, --since, or --until',
  );

export const resultSchema = z.record(z.string(), z.json());

export default async function thread({ input }: CliRouteProps<typeof inputSchema>) {
  const backend = await openBackendFromInput(input, { requiresGateway: true });
  if (input.root !== undefined) {
    const rooted = await backend.thread(input.target, input.root);
    const entries = transcriptEntries(rooted.thread);
    const delta = transcriptDelta(rooted.thread, { limit: Math.max(entries.length, 1) });
    const value = {
      ...rooted,
      cursor: delta.cursor,
      entryCount: entries.length,
    };
    saveHistory(rooted, {
      dir: input.historyDir,
      disabled: input.noHistory,
      event: 'thread',
      rootId: input.root,
    });
    return (
      <Agent.Result value={value}>
        <Agent.Text>{formatTranscript(rooted, { full: input.full })}</Agent.Text>
      </Agent.Result>
    );
  }
  const pageOptions = {
    ...(input.beforeSeq !== undefined ? { beforeSeq: input.beforeSeq } : {}),
    ...(input.since !== undefined ? { sinceMs: input.since } : {}),
    ...(input.until !== undefined ? { untilMs: input.until } : {}),
  };
  const out = await backend.transcript(
    input.target,
    input.limit,
    Object.keys(pageOptions).length > 0 ? pageOptions : undefined,
  );
  const nextBeforeSeq =
    typeof out.transcript?.nextBeforeSeq === 'number' &&
    Number.isInteger(out.transcript.nextBeforeSeq) &&
    out.transcript.nextBeforeSeq > 0
      ? out.transcript.nextBeforeSeq
      : undefined;
  if (input.after !== undefined) {
    const delta = transcriptDelta(out.transcript, { after: input.after, limit: input.limit });
    const selected = {
      ...out,
      transcript: { entries: delta.entries },
      cursor: delta.cursor,
      entryCount: delta.entryCount,
      gapReset: delta.gapReset,
      ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
    };
    saveHistory(selected, {
      dir: input.historyDir,
      disabled: input.noHistory,
      event: 'thread',
    });
    const text = formatTranscript(selected, { full: input.full });
    return (
      <Agent.Result value={selected}>
        <Agent.Text>{`${text}\n\ncursor: ${delta.cursor}${delta.gapReset ? ' (gap reset)' : ''}`}</Agent.Text>
      </Agent.Result>
    );
  }
  const delta = transcriptDelta(out.transcript, { limit: input.limit });
  const value = {
    ...out,
    cursor: delta.cursor,
    entryCount: delta.entryCount,
    gapReset: delta.gapReset,
    ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
  };
  saveHistory(out, {
    dir: input.historyDir,
    disabled: input.noHistory,
    event: 'thread',
  });
  const baseText = formatTranscript(out, { full: input.full });
  const text =
    nextBeforeSeq !== undefined
      ? `${baseText}\n\nnextBeforeSeq: ${nextBeforeSeq} (use --before-seq ${nextBeforeSeq} for older entries)`
      : baseText;
  return (
    <Agent.Result value={value}>
      <Agent.Text>{text}</Agent.Text>
    </Agent.Result>
  );
}
