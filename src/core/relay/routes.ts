import { lineageHostFromClient } from "@agent-bundle/runtime";
import { agent } from "@agent-bundle/runtime";
type AgentRequest = Awaited<ReturnType<typeof agent>>;
import { z } from "zod";
import { managedOperation } from "./managed.js";
import {
  connectGateway,
  sendPrompt,
  summarizeTarget,
  withRedactedErrors,
} from "../../gbot.js";

import { buildEnvelope, withEnvelopeHeader } from "../codex-bridge.js";
import { withCodexSender } from "../sender-prefix.js";

const id = z.string().min(1).max(128);
export const routeFields = {
  codexThreadId: id.optional(),
  expectedCwd: z.string().min(1).max(4096).optional(),
  bindingId: z.string().min(1).max(512).optional(),
  requestId: id.optional(),
};
export const grokSendSchema = z
  .object({
    target: z.string().min(1),
    message: z.string().min(1),
    replyMode: z.enum(["auto", "manual"]).optional(),
    hop: z.number().int().min(0).optional(),
    correlationId: id.optional(),
    clientNonce: z.string().trim().min(1).max(128).optional(),
    replyTo: z.string().min(1).max(256).optional(),
    verify: z.boolean().optional(),
    ...routeFields,
  })
  .strict();
export const bridgeStartSchema = z
  .object({
    grokTarget: z.string().min(1),
    codexThreadId: id.optional(),
    expectedCwd: z.string().min(1).max(4096).optional(),
    busyPolicy: z.enum(["steer", "reject"]).optional(),
    requestId: id.optional(),
  })
  .strict();
export const bridgeStatusSchema = z
  .object({
    bindingId: z.string().min(1).max(512).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export const bridgeStopSchema = z
  .object({
    bindingId: z.string().min(1).max(512).optional(),
    all: z.boolean().optional(),
    worker: z.boolean().optional(),
  })
  .strict()
  .refine(
    (x) => !!x.bindingId || x.all === true || x.worker === true,
    "Specify bindingId, all or worker",
  );
export const respondSchema = z
  .object({
    interactionId: z.string().min(1).max(512),
    generation: id,
    threadId: id,
    turnId: id,
    bindingId: z.string().min(1).max(512).optional(),
    exchangeId: z.string().min(1).max(512).optional(),
    decision: z.enum(["accept", "decline", "cancel"]).optional(),
    answersJson: z.string().min(2).max(65536).optional(),
  })
  .strict()
  .refine(
    (x) => !!x.bindingId || !!x.exchangeId,
    "Binding or exchange scope required",
  )
  .refine(
    (x) => !!x.decision !== !!x.answersJson,
    "Supply decision or answersJson",
  );
const answersSchema = z.record(
  z.string().min(1).max(128),
  z.object({ answers: z.array(z.string().max(8192)).max(20) }).strict(),
);
export const relayResultSchema = z.record(z.string(), z.json());
export function nativeCodexThread(context: AgentRequest) {
  return context.host.state === "available" &&
    lineageHostFromClient(context.host.value.name) === "codex" &&
    context.lineage.state === "available" &&
    context.lineage.source === "native" &&
    context.lineage.value.resolution === "native"
    ? context.lineage.value.conversation
    : undefined;
}
function options(context?: AgentRequest) {
  return {
    pluginRoot:
      context?.plugin.state === "available"
        ? context.plugin.value.root
        : undefined,
    signal: context?.signal,
  };
}
function destination(
  input: { codexThreadId?: string; expectedCwd?: string },
  context?: AgentRequest,
) {
  const codexThreadId =
    input.codexThreadId ?? (context ? nativeCodexThread(context) : undefined);
  // Native workspace evidence belongs to the invocation, not the plugin installation directory.
  const workspace = context?.workspace;
  const expectedCwd =
    input.expectedCwd ??
    (workspace?.state === "available" && workspace.source === "native"
      ? workspace.value.root
      : undefined);
  return { codexThreadId, expectedCwd };
}
export async function grokSendOperation(
  input: z.infer<typeof grokSendSchema>,
  context?: AgentRequest,
) {
  const route = destination(input, input.bindingId ? undefined : context);
  if (input.replyMode !== "manual" && (input.bindingId || route.codexThreadId)) {
    if (
      input.replyTo !== undefined ||
      input.clientNonce !== undefined ||
      input.verify === true
    ) {
      throw Error(
        'Managed relay does not support replyTo, clientNonce, or verify; omit them or pass replyMode: "manual" for direct sends.',
      );
    }
    return withRedactedErrors(() =>
      managedOperation(
        "sendToGrok",
        {
          grokTarget: input.target,
          message: input.message,
          hop: input.hop,
          correlationId: input.correlationId,
          ...route,
          ...(input.bindingId ? { bindingId: input.bindingId } : {}),
          ...(input.requestId ? { requestId: input.requestId } : {}),
        },
        options(context),
      ),
    );
  }
  if (input.replyMode === "auto")
    throw Error(
      "Automatic reply delivery requires a native Codex source, codexThreadId or bindingId",
    );
  const stamped =
    input.hop !== undefined || input.correlationId !== undefined
      ? withEnvelopeHeader(input.message, buildEnvelope(input))
      : input.message;
  // Codex -> Grok without the managed relay: still say which thread is asking and how to answer.
  const message = withCodexSender(stamped, {
    threadId: route.codexThreadId,
    cwd: route.expectedCwd,
  });
  const sent = await withRedactedErrors(async () =>
    sendPrompt(await connectGateway(), input.target, message, {
      ...(input.clientNonce ? { clientNonce: input.clientNonce } : {}),
      ...(input.replyTo ? { replyToId: input.replyTo } : {}),
      ...(input.verify ? { verify: true } : {}),
    }),
  );
  return {
    result: sent.result,
    target: summarizeTarget(sent.target),
    delivery: sent.delivery === "accepted" ? "accepted" : "unknown",
    ...(typeof sent.clientNonce === "string"
      ? { clientNonce: sent.clientNonce }
      : {}),
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    ...(sent.delivery === "accepted" && typeof sent.messageId === "string"
      ? { messageId: sent.messageId }
      : {}),
    ...(sent.verification ? { verification: sent.verification } : {}),
    replyRoute: {
      mode: "manual",
      reason: input.replyMode === "manual" ? "requested" : "source-unavailable",
    },
  };
}
export async function bridgeOperation(
  method: "startBinding" | "status" | "stop" | "respond",
  input: Record<string, unknown>,
  context?: AgentRequest,
) {
  let routed: Record<string, unknown> =
    method === "startBinding"
      ? { ...input, ...destination(input, context) }
      : input;
  if (method === "respond") {
    const { decision, answersJson, ...scope } = respondSchema.parse(input);
    routed = {
      ...scope,
      result: decision
        ? { decision }
        : { answers: answersSchema.parse(JSON.parse(answersJson!)) },
    };
  }
  if (method === "startBinding" && !routed.codexThreadId)
    throw Error(
      "Specify codexThreadId when native Codex source identity is unavailable",
    );
  return withRedactedErrors(() =>
    managedOperation(method, routed, options(context)),
  );
}
export function assertManagedSendOptions(input: {
  expectedTurnId?: string;
  replyTo?: string;
  envelope?: boolean;
}) {
  if (input.expectedTurnId !== undefined)
    throw Error(
      "Managed relay does not support expectedTurnId; omit it to use managed guarded steering, or use a plain Codex send for an explicit turn guard",
    );
  if (input.replyTo !== undefined || input.envelope === true)
    throw Error(
      "Managed relay does not support legacy replyTo/envelope options; omit them or use a plain send. Use hop/correlationId for explicit managed chains",
    );
}

export async function codexReturnOperation(
  input: {
    threadId: string;
    message: string;
    replyToGrok?: string;
    bindingId?: string;
    expectedCwd?: string;
    requestId?: string;
    whenBusy?: string;
    expectedTurnId?: string;
    replyTo?: string;
    envelope?: boolean;
    hop?: number;
    correlationId?: string;
    model?: string;
    effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
  },
  context?: AgentRequest,
) {
  assertManagedSendOptions(input);
  if (input.whenBusy === "queue")
    throw Error(
      "--when-busy queue is not available with --reply-to-grok / bindingId: Codex's thread queue is experimental and cannot carry the managed Grok return route. " +
        "Omit --when-busy (default: an active turn is steered with a guarded steer, an idle thread starts a new turn), pass --when-busy steer to say so explicitly, " +
        "or --when-busy reject to fail instead of steering a busy thread.",
    );
  return withRedactedErrors(() =>
    managedOperation(
      "sendToCodex",
      {
        grokTarget: input.replyToGrok,
        codexThreadId: input.threadId,
        expectedCwd: input.expectedCwd,
        bindingId: input.bindingId,
        message: input.message,
        requestId: input.requestId,
        busyPolicy: input.whenBusy,
        hop: input.hop,
        correlationId: input.correlationId,
        model: input.model,
        effort: input.effort,
      },
      options(context),
    ),
  );
}
