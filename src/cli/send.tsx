import { Agent, agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';
import { z } from 'zod';

import {
  grokSendOperation,
  assertManagedSendOptions,
  routeFields,
  relayResultSchema,
} from '../core/relay/routes.js';
import { buildEnvelope, withEnvelopeHeader } from '../core/codex-bridge.js';
import { envCodexThreadId, withCodexSender } from '../core/sender-prefix.js';
import { outcomeFromError } from '../core/codex/contract.js';
import { saveHistory } from '../core/history.js';
import {
  backendFlagsSchema,
  failureDocumentSchema,
  openBackendFromInput,
} from './_shared.js';

export const config = {
  description: 'Send a message to a Grok Bot bot or group by name or id.',
  exitCode: 'result',
  inputJsonSchema: {
    additionalProperties: false,
    properties: {
      replyMode: { type: 'string', enum: ['auto', 'manual'] },
      codexThreadId: { type: 'string' },
      bindingId: { type: 'string' },
      clientNonce: {
        description: 'Caller-supplied idempotency nonce (defaults to envelopeId; reused only on explicit caller retry, never auto-resent)',
        type: 'string',
      },
      expectedCwd: { type: 'string' },
      requestId: { type: 'string' },
      correlationId: {
        description: 'Stable correlation id for multi-hop replies',
        type: 'string',
      },
      dir: { description: 'Agents directory for --files mode', type: 'string' },
      envelope: { description: 'Prepend the [gbot …] header', type: 'boolean' },
      files: { description: 'Force the on-disk agents store', type: 'boolean' },
      gateway: { description: 'Force the live gateway', type: 'boolean' },
      historyDir: {
        description: 'Directory containing history.jsonl',
        type: 'string',
      },
      hop: {
        description: 'Hop count; refused at GROK_BOT_MAX_HOPS',
        type: 'number',
      },
      message: { items: { type: 'string' }, type: 'array' },
      noHistory: {
        description: 'Skip local history for this command',
        type: 'boolean',
      },
      replyTo: {
        description: 'Prior message id this send replies to',
        type: 'string',
      },
      target: { type: 'string' },
      verify: {
        description: 'Verify uncertain delivery against the thread tail using clientNonce (never resends)',
        type: 'boolean',
      },
    },
    required: ['target', 'message'],
    type: 'object',
  },
  positionals: ['target', 'message'],
} satisfies CliRouteConfig;

export const inputSchema = backendFlagsSchema
  .extend({
    ...routeFields,
    replyMode: z.enum(['auto', 'manual']).optional(),
    clientNonce: z.string().trim().min(1).max(128).optional(),
    correlationId: z.string().min(1).optional(),
    envelope: z.boolean().default(false),
    historyDir: z.string().min(1).optional(),
    hop: z.number().int().min(0).optional(),
    message: z.array(z.string()).min(1),
    noHistory: z.boolean().default(false),
    replyTo: z.string().min(1).optional(),
    target: z.string().min(1),
    verify: z.boolean().default(false),
  })
  .strict();

const verificationSchema = z
  .object({
    attempts: z.number().int().min(0),
    checked: z.boolean(),
    messageId: z.string().optional(),
    method: z.enum(['clientNonce', 'sendStatus']).optional(),
    reason: z.enum(['aborted', 'nonce-not-found', 'transcript-read-failed', 'server-pending', 'server-rejected']).optional(),
    recoveredFromError: z.boolean().optional(),
    rejectionCode: z.string().optional(),
    status: z.enum(['delivered', 'rejected', 'unknown']),
  })
  .strict();

const receiptSchema = z
  .object({
    clientNonce: z.string(),
    correlationId: z.string(),
    delivery: z.enum(['accepted', 'unknown']),
    envelopeId: z.string(),
    exitCode: z.literal(0),
    hop: z.number().int().min(0),
    id: z.string(),
    kind: z.enum(['bot', 'group']),
    maxHops: z.number().int().min(0),
    messageId: z.string().optional(),
    name: z.string(),
    replyTo: z.string().optional(),
    result: z.record(z.string(), z.json()),
    verification: verificationSchema.optional(),
  })
  .strict();

// Refusals and gateway failures are the same flat document `codex send` emits.
export const resultSchema = z.union([
  receiptSchema,
  failureDocumentSchema,
  relayResultSchema,
]);

const deliver = async (
  input: z.infer<typeof inputSchema>,
): Promise<z.infer<typeof receiptSchema>> => {
  const envelope = buildEnvelope({
    correlationId: input.correlationId,
    envelope: input.envelope,
    hop: input.hop,
    replyTo: input.replyTo,
  });
  const message = input.message.join(' ').trim();
  const clientNonce = input.clientNonce ?? envelope.messageId;
  const backend = await openBackendFromInput(input, { requiresGateway: true });
  // Inside a Codex terminal ($CODEX_THREAD_ID is set) say which thread is asking and how to answer.
  const out = await backend.send(
    input.target,
    withCodexSender(withEnvelopeHeader(message, envelope), {
      threadId: envCodexThreadId(),
      cwd: input.expectedCwd ?? process.cwd(),
    }),
    {
      clientNonce,
      ...(input.replyTo ? { replyToId: input.replyTo } : {}),
      ...(input.verify ? { verify: true } : {}),
    },
  );
  saveHistory(out, {
    dir: input.historyDir,
    disabled: input.noHistory,
    event: 'send',
    prompt: message,
  });
  return {
    id: out.target.id,
    name: out.target.name,
    kind: out.target.isGroup ? ('group' as const) : ('bot' as const),
    result: out.result,
    delivery:
      out.delivery === 'accepted'
        ? ('accepted' as const)
        : ('unknown' as const),
    clientNonce: typeof out.clientNonce === 'string' ? out.clientNonce : clientNonce,
    ...(typeof out.messageId === 'string' ? { messageId: out.messageId } : {}),
    ...(out.verification ? { verification: verificationSchema.parse(out.verification) } : {}),
    envelopeId: envelope.messageId,
    correlationId: envelope.correlationId,
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    hop: envelope.hop,
    maxHops: envelope.maxHops,
    exitCode: 0 as const,
  };
};

export default async function send({
  input,
}: CliRouteProps<typeof inputSchema>) {
  let value:
    z.infer<typeof receiptSchema> | z.infer<typeof failureDocumentSchema>;
  try {
    if (input.replyMode === 'auto' || input.codexThreadId || input.bindingId) {
      assertManagedSendOptions(input);
      if (input.files)
        throw Error('Automatic routes require the gateway backend');
      const out = await grokSendOperation(
        {
          target: input.target,
          message: input.message.join(' ').trim(),
          replyMode: input.replyMode ?? 'auto',
          codexThreadId: input.codexThreadId,
          bindingId: input.bindingId,
          expectedCwd: input.expectedCwd,
          requestId: input.requestId,
          hop: input.hop,
          correlationId: input.correlationId,
        },
        await agent(),
      );
      return (
        <Agent.Result
          value={{ ...out, exitCode: out.delivery === 'rejected' ? 1 : 0 }}
        >
          <Agent.Text>{`Delivery ${out.delivery}; inspect codex bridge status for automatic reply delivery.`}</Agent.Text>
        </Agent.Result>
      );
    }
    value = await deliver(input);
  } catch (error) {
    value = outcomeFromError(error);
  }
  const text =
    value.exitCode === 0
      ? value.delivery === 'unknown'
        ? `Sent to ${value.kind} ${value.name} (${value.id}); delivery unknown (check the thread before resending); envelope ${value.envelopeId}; nonce ${value.clientNonce}`
        : `Sent to ${value.kind} ${value.name} (${value.id})${value.messageId ? ` message ${value.messageId}` : ''}${value.verification?.status === 'delivered' ? (value.verification.method === 'sendStatus' ? ' (verified via server send status)' : ' (verified in thread)') : ''}; envelope ${value.envelopeId}; nonce ${value.clientNonce}`
      : value.error;
  return (
    <Agent.Result value={value}>
      <Agent.Text>{text}</Agent.Text>
    </Agent.Result>
  );
}
