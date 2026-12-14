import { z } from 'zod';

import {
  connectGateway,
  entrySchema,
  RECEIPT_CURSOR_MAX,
  summarizeTarget,
  targetSchema,
  transcriptEntries,
  waitForReply,
  withRedactedErrors,
} from '../gbot.js';
import { failureDocumentSchema } from '../cli/_shared.js';

export const waitBaseFields = {
  after: z.string().min(1).max(RECEIPT_CURSOR_MAX).optional(),
  clientNonce: z.string().trim().min(1).max(128).optional(),
  intervalMs: z.number().int().min(50).max(30_000).default(1_500),
  limit: z.number().int().min(1).max(200).default(40),
  target: z.string().min(1),
  timeoutMs: z.number().int().min(1).max(600_000).default(60_000),
};

export const waitMcpInputSchema = z
  .object(waitBaseFields)
  .strict()
  .refine(
    (input) => input.after === undefined || input.clientNonce === undefined,
    'Specify either after or clientNonce, not both',
  );

export const waitOutcomeSchema = z
  .object({
    approval: z.record(z.string(), z.json()).optional(),
    cursor: z.string().max(RECEIPT_CURSOR_MAX),
    elapsedMs: z.number().int().min(0),
    entries: z.array(entrySchema).optional(),
    exitCode: z.number().int().min(0).max(1),
    lastError: z.string().optional(),
    message: z.string(),
    polls: z.number().int().min(0),
    reply: entrySchema.optional(),
    status: z.enum(['replied', 'needs-approval', 'timeout', 'gap-reset', 'aborted']),
    target: targetSchema,
  })
  .strict();

export const waitCliResultSchema = z.union([waitOutcomeSchema, failureDocumentSchema]);

export type WaitOutcome = z.infer<typeof waitOutcomeSchema>;

export function toWaitOutcome(raw: {
  status: string;
  target: { id: string; isGroup: boolean; name: string };
  cursor: string;
  polls: number;
  elapsedMs: number;
  reply?: unknown;
  entries?: unknown[];
  approval?: Record<string, unknown>;
  lastError?: string;
}): WaitOutcome {
  const status = (
    raw.status === 'replied' ||
    raw.status === 'needs-approval' ||
    raw.status === 'timeout' ||
    raw.status === 'gap-reset' ||
    raw.status === 'aborted'
      ? raw.status
      : 'timeout'
  ) as WaitOutcome['status'];
  const target = summarizeTarget(raw.target);
  const boundedEntries = Array.isArray(raw.entries) && raw.entries.length > 0
    ? transcriptEntries({ entries: raw.entries })
    : undefined;
  const boundedReply = boundedEntries?.at(-1) ?? (raw.reply ? transcriptEntries({ entries: [raw.reply] })[0] : undefined);
  const exitCode = status === 'replied' ? 0 : 1;

  let message: string;
  if (status === 'replied') {
    message = `Reply received from ${target.kind} ${target.name} (${target.id})${boundedReply?.id ? ` [${boundedReply.id}]` : ''} in ${raw.elapsedMs}ms (${raw.polls} poll${raw.polls === 1 ? '' : 's'}).`;
  } else if (status === 'needs-approval') {
    const reqId = typeof raw.approval?.requestId === 'string' ? raw.approval.requestId : '';
    const entryId = typeof raw.approval?.entryId === 'string' ? raw.approval.entryId : '';
    message = `Approval required from ${target.kind} ${target.name} (${target.id})${entryId ? ` entry ${entryId}` : ''}${reqId ? ` request ${reqId}` : ''}; inspect with gbot approvals list / gbot_grok_approvals.`;
  } else if (status === 'gap-reset') {
    message = `Cursor no longer in latest window for ${target.kind} ${target.name} (${target.id}); read gbot thread to resync (current cursor: ${raw.cursor || '(empty)'}).`;
  } else if (status === 'aborted') {
    message = `Wait cancelled for ${target.kind} ${target.name} (${target.id}) after ${raw.elapsedMs}ms.`;
  } else {
    message = `Timed out waiting for reply from ${target.kind} ${target.name} (${target.id}) after ${raw.elapsedMs}ms (${raw.polls} poll${raw.polls === 1 ? '' : 's'})${raw.lastError ? `; last error: ${raw.lastError}` : ''}.`;
  }

  return {
    status,
    exitCode,
    target,
    cursor: raw.cursor.slice(0, RECEIPT_CURSOR_MAX),
    polls: raw.polls,
    elapsedMs: Math.max(0, Math.trunc(raw.elapsedMs)),
    ...(boundedReply ? { reply: boundedReply } : {}),
    ...(boundedEntries ? { entries: boundedEntries } : {}),
    ...(raw.approval ? { approval: raw.approval as Record<string, z.infer<ReturnType<typeof z.json>>> } : {}),
    ...(raw.lastError ? { lastError: raw.lastError } : {}),
    message,
  };
}

export function formatWaitText(out: WaitOutcome, { full = false } = {}): string {
  if (out.status === 'replied' && out.reply) {
    const text = full || out.reply.text.length <= 400
      ? out.reply.text
      : `${out.reply.text.slice(0, 400)}… [+${out.reply.text.length - 400} chars; --full or --json for complete text]`;
    return `${out.message}\n\n${text}\n\ncursor: ${out.cursor}`;
  }
  return `${out.message}${out.cursor ? `\ncursor: ${out.cursor}` : ''}`;
}

export async function waitOperation(
  input: z.infer<typeof waitMcpInputSchema>,
  signal?: AbortSignal,
): Promise<WaitOutcome> {
  const raw = await withRedactedErrors(async () =>
    waitForReply(await connectGateway({ signal }), input.target, {
      after: input.after,
      clientNonce: input.clientNonce,
      intervalMs: input.intervalMs,
      limit: input.limit,
      signal,
      timeoutMs: input.timeoutMs,
    }),
  );
  return toWaitOutcome(raw);
}
