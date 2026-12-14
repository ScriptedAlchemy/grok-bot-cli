import { z } from 'zod';

import {
  backendFlagsSchema,
  failureDocumentSchema,
  openBackendFromInput,
} from '../cli/_shared.js';
import { outcomeFromError } from './codex/contract.js';
import { summarizeTarget, targetSchema } from '../gbot.js';

export const sessionControlInputSchema = backendFlagsSchema
  .extend({
    sessionId: z.string().trim().min(1).max(256).optional(),
    target: z.string().min(1),
  })
  .strict();

export const sessionControlSuccessSchema = z
  .object({
    action: z.enum(['interrupt', 'fresh', 'rollback']),
    exitCode: z.literal(0),
    hadActiveRun: z.boolean().optional(),
    ok: z.literal(true),
    route: z.enum(['box', 'server']),
    sessionId: z.string().optional(),
    target: targetSchema,
  })
  .strict();

export const sessionControlResultSchema = z.union([
  sessionControlSuccessSchema,
  failureDocumentSchema,
]);

export type SessionControlAction = 'interrupt' | 'fresh' | 'rollback';

export async function runSessionControlCli(
  action: SessionControlAction,
  input: z.infer<typeof sessionControlInputSchema>,
  signal?: AbortSignal,
): Promise<{ text: string; value: z.infer<typeof sessionControlResultSchema> }> {
  try {
    const backend = await openBackendFromInput(input, { requiresGateway: true });
    const opts = { ...(input.sessionId ? { sessionId: input.sessionId } : {}), signal };
    const raw =
      action === 'interrupt'
        ? await backend.interrupt(input.target, opts)
        : action === 'fresh'
          ? await backend.fresh(input.target, opts)
          : await backend.rollback(input.target, opts);
    const target = summarizeTarget(raw.target);
    const route = raw.route === 'server' ? ('server' as const) : ('box' as const);
    const hadActiveRun = action === 'interrupt' ? Boolean((raw as { hadActiveRun?: boolean }).hadActiveRun) : undefined;
    const value: z.infer<typeof sessionControlSuccessSchema> = {
      action,
      exitCode: 0 as const,
      ...(hadActiveRun !== undefined ? { hadActiveRun } : {}),
      ok: true as const,
      route,
      ...(raw.sessionId ? { sessionId: raw.sessionId } : {}),
      target,
    };
    const verb =
      action === 'interrupt'
        ? hadActiveRun
          ? 'Interrupted active run on'
          : 'No active run to interrupt on'
        : action === 'fresh'
          ? 'Started fresh conversation on'
          : 'Rolled back conversation on';
    const text = `${verb} ${target.kind} ${target.name} (${target.id}) via ${route}${raw.sessionId ? ` [session ${raw.sessionId}]` : ''}.`;
    return { text, value };
  } catch (error) {
    const value = outcomeFromError(error);
    return { text: value.error, value };
  }
}
