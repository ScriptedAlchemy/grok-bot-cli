import { Agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';
import { z } from 'zod';

import {
  grokBotAppVersion,
  inspectGrokBotAppCredentials,
  inspectGrokBotGatewaySession,
} from '../core/app-session.js';
import { hasGatewayAuth, probeGateway } from '../core/gateway.js';
import {
  defaultCandidateRoots,
  looksLikeAgentsRoot,
  resolveAgentsRoot,
  StoreError,
} from '../core/store.js';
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
export const resultSchema = z.object({
  appVersion: z.string().nullable(),
  authSources: z.object({
    active: z.enum(['gateway-override', 'app-session', 'cursor-access-token', 'app-credentials', 'none']),
    appCredentials: z.boolean(),
    appSession: z.boolean(),
    cursorAccessToken: z.boolean(),
    gatewayOverride: z.boolean(),
  }).strict(),
  candidates: z.array(z.string()),
  found: z.array(z.string()),
  gatewayAuthPresent: z.boolean(),
  grokBotAppCredentials: z.record(z.string(), z.json()),
  grokBotAppSession: z.record(z.string(), z.json()),
  note: z.string(),
  probe: z.record(z.string(), z.json()).optional(),
  resolved: z.string().nullable(),
}).strict();

function stripUndefined(record: Record<string, unknown>): Record<string, z.infer<ReturnType<typeof z.json>>> {
  const out: Record<string, z.infer<ReturnType<typeof z.json>>> = {};
  for (const [key, val] of Object.entries(record)) {
    if (val !== undefined) out[key] = val as z.infer<ReturnType<typeof z.json>>;
  }
  return out;
}

export default async function doctor({ input }: CliRouteProps<typeof inputSchema>) {
  const candidates = defaultCandidateRoots().filter((c): c is string => typeof c === 'string');
  const found = candidates.filter(looksLikeAgentsRoot);
  let resolved: string | null = null;
  try {
    resolved = resolveAgentsRoot(input.dir);
  } catch (err) {
    if (!(err instanceof StoreError)) throw err;
  }
  const note = 'Live roster is on the box. A missing cached route can reconnect through the active Grok Bot account.';
  const gatewayAuthPresent = hasGatewayAuth();
  const grokBotAppSession = inspectGrokBotGatewaySession();
  const grokBotAppCredentials = inspectGrokBotAppCredentials();
  const appVersion = grokBotAppVersion();

  const gatewayOverride = Boolean(
    (process.env.GROK_BOT_GATEWAY_URL || '').trim() &&
    (process.env.GROK_BOT_GATEWAY_TOKEN || '').trim(),
  );
  const cursorAccessToken = Boolean((process.env.CURSOR_ACCESS_TOKEN || '').trim());
  const sessionRecoverable =
    !grokBotAppSession.present ||
    grokBotAppSession.code === 'EMPTY_ENTRIES' ||
    grokBotAppSession.code === 'EXPIRED_DESCRIPTOR';
  const active = gatewayOverride
    ? ('gateway-override' as const)
    : grokBotAppSession.usable
      ? ('app-session' as const)
      : cursorAccessToken
        ? ('cursor-access-token' as const)
        : sessionRecoverable && grokBotAppCredentials.usable
          ? ('app-credentials' as const)
          : ('none' as const);

  const authSources = {
    active,
    gatewayOverride,
    appSession: grokBotAppSession.usable,
    cursorAccessToken,
    appCredentials: grokBotAppCredentials.usable,
  };
  const sessionJson = stripUndefined(grokBotAppSession as Record<string, unknown>);
  const credentialsJson = stripUndefined(grokBotAppCredentials as Record<string, unknown>);
  const probeRaw = input.probe ? await probeGateway() : undefined;
  const probeJson = probeRaw ? stripUndefined(probeRaw as Record<string, unknown>) : undefined;
  const value = {
    resolved,
    found,
    candidates,
    gatewayAuthPresent,
    authSources,
    appVersion,
    grokBotAppSession: sessionJson,
    grokBotAppCredentials: credentialsJson,
    ...(probeJson ? { probe: probeJson } : {}),
    note,
  };

  const sessionMetaParts: string[] = [];
  if (typeof sessionJson.version === 'number') sessionMetaParts.push(`v${sessionJson.version}`);
  if (typeof sessionJson.savedAt === 'string') sessionMetaParts.push(`saved ${sessionJson.savedAt}`);
  if (sessionJson.stale === true) sessionMetaParts.push('stale');
  const sessionMeta = sessionMetaParts.length ? ` (${sessionMetaParts.join(', ')})` : '';

  const sessionCode = typeof sessionJson.code === 'string' ? ` [${sessionJson.code}]` : '';
  const sessionError = typeof sessionJson.error === 'string' ? sessionJson.error : '';
  const sessionHint = typeof sessionJson.hint === 'string' ? sessionJson.hint : '';
  const sessionLines: string[] = [];
  if (grokBotAppSession.usable) {
    sessionLines.push(`Grok Bot app session: usable${sessionMeta}`);
  } else if (grokBotAppSession.present) {
    sessionLines.push(`Grok Bot app session: present but unusable${sessionCode}${sessionMeta}: ${sessionError}`);
    if (sessionHint) sessionLines.push(`  hint: ${sessionHint}`);
  } else {
    sessionLines.push(`Grok Bot app session: not found${sessionCode}`);
    if (sessionHint) sessionLines.push(`  hint: ${sessionHint}`);
  }

  const credCode = typeof credentialsJson.code === 'string' ? ` [${credentialsJson.code}]` : '';
  const credHint = typeof credentialsJson.hint === 'string' ? credentialsJson.hint : '';
  const credLines: string[] = [];
  if (grokBotAppCredentials.usable) {
    credLines.push('Grok Bot active account credentials: present');
  } else {
    credLines.push(
      `Grok Bot active account credentials: ${grokBotAppCredentials.present ? 'present but unusable' : 'not found'}${credCode}`,
    );
    if (credHint) credLines.push(`  hint: ${credHint}`);
  }

  const probeLines: string[] = [];
  if (probeRaw) {
    const p = probeRaw as {
      ok: boolean;
      connected: boolean;
      connectMs: number;
      error?: string;
      hint?: string;
      health?: { ok: boolean; status?: number; latencyMs: number; reason?: string; error?: string };
      listAgents?: {
        ok: boolean;
        status?: number;
        latencyMs: number;
        bots?: number;
        groups?: number;
        harnesses?: Record<string, number>;
        reason?: string;
        error?: string;
        hint?: string;
      };
    };
    if (!p.connected) {
      probeLines.push(`live probe: failed to connect (${p.connectMs}ms): ${p.error ?? 'unknown error'}`);
      if (p.hint) probeLines.push(`  hint: ${p.hint}`);
    } else {
      probeLines.push(`live probe: ${p.ok ? 'ok' : 'degraded'} (connect ${p.connectMs}ms)`);
      const h = p.health;
      if (h) {
        const hDetail = [
          typeof h.status === 'number' ? String(h.status) : undefined,
          `${h.latencyMs}ms`,
          h.reason,
          h.error,
        ].filter(Boolean).join(', ');
        probeLines.push(`  health: ${h.ok ? 'ok' : 'failed'} (${hDetail})`);
      }
      const l = p.listAgents;
      if (l?.ok) {
        const harnessEntries = Object.entries(l.harnesses ?? {}).map(([k, v]) => `${k}=${v}`).join(', ');
        probeLines.push(
          `  listAgents: ok (${l.latencyMs}ms, ${l.bots ?? 0} bots, ${l.groups ?? 0} groups${harnessEntries ? `; harnesses: ${harnessEntries}` : ''})`,
        );
      } else if (l) {
        const lDetail = [
          typeof l.status === 'number' ? String(l.status) : undefined,
          `${l.latencyMs}ms`,
          l.reason,
          l.error,
        ].filter(Boolean).join(', ');
        probeLines.push(`  listAgents: failed (${lDetail})`);
        if (l.hint) probeLines.push(`  hint: ${l.hint}`);
      }
    }
  }

  const text = [
    `resolved: ${resolved ?? '(none)'}`,
    `gateway auth: ${gatewayAuthPresent ? `present (active: ${active})` : 'no'}`,
    ...sessionLines,
    ...credLines,
    ...(appVersion ? [`Grok Bot app version: ${appVersion}`] : []),
    ...probeLines,
    'found:',
    found.length ? found.map((p) => `  ${p}`).join('\n') : '  (none)',
    'candidates:',
    ...candidates.map((c) => `  ${c}`),
    note,
  ].join('\n');
  return (
    <Agent.Result value={value}>
      <Agent.Text>{text}</Agent.Text>
    </Agent.Result>
  );
}
