import { Agent } from '@agent-bundle/runtime';
import { defineTool } from 'agent-bundle/routes';
import { z } from 'zod';

import {
  connectGateway,
  entrySchema,
  getThread,
  getTranscriptTail,
  RECEIPT_CURSOR_MAX,
  transcriptDelta,
  transcriptEntries,
  withRedactedErrors,
} from '../../../gbot.js';

export const inputSchema = z
  .object({
    // ponytail: the route inputJsonSchema type cannot express minimum/maximum, so the
    // 1-200 bound lives here in zod (and in the CLI/gateway); widen the route type to align them.
    after: z.string().min(1).max(RECEIPT_CURSOR_MAX).optional(),
    beforeSeq: z.number().int().min(0).optional(),
    cursor: z.string().min(1).max(RECEIPT_CURSOR_MAX).optional(),
    limit: z.number().int().min(1).max(200).default(40),
    full: z.boolean().default(false),
    root: z.string().min(1).max(256).optional(),
    target: z.string().min(1),
  })
  .strict()
  .refine(
    (input) => input.after === undefined || input.cursor === undefined,
    'Specify either after or cursor, not both',
  )
  .refine(
    (input) => input.root === undefined || (input.after === undefined && input.cursor === undefined && input.beforeSeq === undefined),
    'root cannot be combined with after, cursor, or beforeSeq',
  )
  .refine(
    (input) => input.beforeSeq === undefined || (input.after === undefined && input.cursor === undefined),
    'beforeSeq cannot be combined with after or cursor',
  );

export default defineTool(
  {
    excludeClients: ['grok bot', 'grokbot', 'grok-bot'],
    annotations: { readOnlyHint: true },
    description:
      'Read a bounded Grok Bot thread tail, older page (beforeSeq), or rooted thread (root). Returns a small receipt by default; pass the last cursor as after/cursor for an exclusive client-side delta, or full:true to include bounded entry text.',
    inputJsonSchema: {
      additionalProperties: false,
      properties: {
        after: {
          description: 'Opaque cursor from the previous call. Returns entries strictly after it; an unknown cursor resets with a bounded snapshot.',
          type: 'string',
        },
        beforeSeq: {
          description: 'Backward history pagination sequence cursor from a prior response nextBeforeSeq. Returns older entries before this sequence.',
          type: 'number',
        },
        cursor: {
          description: 'Alias for after (opaque entry id from the previous call). Cannot be combined with after, beforeSeq, or root.',
          type: 'string',
        },
        limit: {
          default: 40,
          description: 'How many trailing entries to inspect (1-200). Entries are returned only with full:true.',
          type: 'number',
        },
        full: {
          default: false,
          description:
            'Return entries with text up to bounded budgets (20k chars per entry, 200k total). Every entry reports truncated/fullLength; read any remainder with `gbot thread --full` / `--json` on the machine.',
          type: 'boolean',
        },
        root: {
          description: 'Read one rooted thread by root message id. Cannot be combined with after, cursor, or beforeSeq.',
          type: 'string',
        },
        target: { description: 'Bot or group name or id, for example "General".', type: 'string' },
      },
      required: ['target'],
      type: 'object',
    },
    inputSchema,
    resultSchema: z.object({
      cursor: z.string().max(RECEIPT_CURSOR_MAX),
      entries: z.array(entrySchema).optional(),
      entryCount: z.number().int().min(0).max(200),
      gapReset: z.boolean(),
      nextBeforeSeq: z.number().int().min(0).optional(),
      summary: z.string().max(256),
    }),
    title: 'Read a Grok Bot thread',
  },
  async ({ after, beforeSeq, cursor, limit, target, full, root }) => {
    const effectiveAfter = after ?? cursor;
    if (root !== undefined) {
      const rooted = await withRedactedErrors(async () => getThread(await connectGateway(), target, root));
      const delta = transcriptDelta(rooted.thread, { limit });
      const entries = transcriptEntries({ entries: delta.entries });
      const summary = `${delta.entryCount} entries`;
      const receipt = {
        cursor: delta.cursor,
        entryCount: delta.entryCount,
        gapReset: delta.gapReset,
        summary,
      };
      if (!full) {
        return (
          <Agent.Result value={receipt}>
            <Agent.Text>{summary}</Agent.Text>
          </Agent.Result>
        );
      }
      return (
        <Agent.Result value={{ ...receipt, entries }}>
          <Agent.Text>{summary}</Agent.Text>
        </Agent.Result>
      );
    }

    const tail = await withRedactedErrors(async () =>
      getTranscriptTail(
        await connectGateway(),
        target,
        limit,
        beforeSeq !== undefined ? { beforeSeq } : undefined,
      ),
    );
    const delta = transcriptDelta(tail.transcript, { after: effectiveAfter, limit });
    const entries = transcriptEntries({ entries: delta.entries });
    const nextBeforeSeq =
      typeof tail.transcript?.nextBeforeSeq === 'number' &&
      Number.isInteger(tail.transcript.nextBeforeSeq) &&
      tail.transcript.nextBeforeSeq > 0
        ? tail.transcript.nextBeforeSeq
        : undefined;
    const summary = delta.gapReset
      ? `${delta.entryCount} entries; gap reset`
      : effectiveAfter === undefined
        ? `${delta.entryCount} entries`
        : `${delta.entryCount} new`;
    const receipt = {
      cursor: delta.cursor,
      entryCount: delta.entryCount,
      gapReset: delta.gapReset,
      ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
      summary,
    };
    if (!full) {
      return (
        <Agent.Result value={receipt}>
          <Agent.Text>{summary}</Agent.Text>
        </Agent.Result>
      );
    }
    const value = { ...receipt, entries };
    return (
      <Agent.Result value={value}>
        <Agent.Text>{summary}</Agent.Text>
      </Agent.Result>
    );
  },
);
