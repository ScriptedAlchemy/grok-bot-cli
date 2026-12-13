import { z } from 'zod';

import {
  grokBotAppVersion,
  inspectGrokBotAppCredentials,
  inspectGrokBotGatewaySession,
} from './app-session.js';
import { hasGatewayAuth, probeGateway } from './gateway.js';
import {
  defaultCandidateRoots,
  looksLikeAgentsRoot,
  resolveAgentsRoot,
  StoreError,
} from './store.js';

export const doctorResultSchema = z.object({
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

export type DoctorResult = z.infer<typeof doctorResultSchema>;

function stripUndefined(record: Record<string, unknown>): Record<string, z.infer<ReturnType<typeof z.json>>> {
  const out: Record<string, z.infer<ReturnType<typeof z.json>>> = {};
  for (const [key, val] of Object.entries(record)) {
    if (val !== undefined) out[key] = val as z.infer<ReturnType<typeof z.json>>;
  }
  return out;
}

export async function collectDoctorReport(
  options: { readonly dir?: string; readonly probe?: boolean } = {},
): Promise<DoctorResult> {
  const candidates = defaultCandidateRoots().filter((c): c is string => typeof c === 'string');
  const found = candidates.filter(looksLikeAgentsRoot);
  let resolved: string | null = null;
  try {
    resolved = resolveAgentsRoot(options.dir);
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
  const probeRaw = options.probe ? await probeGateway() : undefined;
  const probeJson = probeRaw ? stripUndefined(probeRaw as Record<string, unknown>) : undefined;

  return {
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
}

export function formatDoctorReport(value: DoctorResult): string {
  const sessionJson = value.grokBotAppSession;
  const credentialsJson = value.grokBotAppCredentials;
  const sessionUsable = sessionJson.usable === true;
  const sessionPresent = sessionJson.present === true;
  const credUsable = credentialsJson.usable === true;
  const credPresent = credentialsJson.present === true;

  const sessionMetaParts: string[] = [];
  if (typeof sessionJson.version === 'number') sessionMetaParts.push(`v${sessionJson.version}`);
  if (typeof sessionJson.savedAt === 'string') sessionMetaParts.push(`saved ${sessionJson.savedAt}`);
  if (sessionJson.stale === true) sessionMetaParts.push('stale');
  const sessionMeta = sessionMetaParts.length ? ` (${sessionMetaParts.join(', ')})` : '';

  const sessionCode = typeof sessionJson.code === 'string' ? ` [${sessionJson.code}]` : '';
  const sessionError = typeof sessionJson.error === 'string' ? sessionJson.error : '';
  const sessionHint = typeof sessionJson.hint === 'string' ? sessionJson.hint : '';
  const sessionLines: string[] = [];
  if (sessionUsable) {
    sessionLines.push(`Grok Bot app session: usable${sessionMeta}`);
  } else if (sessionPresent) {
    sessionLines.push(`Grok Bot app session: present but unusable${sessionCode}${sessionMeta}: ${sessionError}`);
    if (sessionHint) sessionLines.push(`  hint: ${sessionHint}`);
  } else {
    sessionLines.push(`Grok Bot app session: not found${sessionCode}`);
    if (sessionHint) sessionLines.push(`  hint: ${sessionHint}`);
  }

  const credCode = typeof credentialsJson.code === 'string' ? ` [${credentialsJson.code}]` : '';
  const credHint = typeof credentialsJson.hint === 'string' ? credentialsJson.hint : '';
  const credLines: string[] = [];
  if (credUsable) {
    credLines.push('Grok Bot active account credentials: present');
  } else {
    credLines.push(
      `Grok Bot active account credentials: ${credPresent ? 'present but unusable' : 'not found'}${credCode}`,
    );
    if (credHint) credLines.push(`  hint: ${credHint}`);
  }

  const probeLines: string[] = [];
  if (value.probe) {
    const p = value.probe as {
      ok?: boolean;
      connected?: boolean;
      connectMs?: number;
      error?: string;
      hint?: string;
      health?: { ok?: boolean; status?: number; latencyMs?: number; reason?: string; error?: string };
      listAgents?: {
        ok?: boolean;
        status?: number;
        latencyMs?: number;
        bots?: number;
        groups?: number;
        harnesses?: Record<string, number>;
        reason?: string;
        error?: string;
        hint?: string;
      };
    };
    if (!p.connected) {
      probeLines.push(`live probe: failed to connect (${p.connectMs ?? 0}ms): ${p.error ?? 'unknown error'}`);
      if (p.hint) probeLines.push(`  hint: ${p.hint}`);
    } else {
      probeLines.push(`live probe: ${p.ok ? 'ok' : 'degraded'} (connect ${p.connectMs ?? 0}ms)`);
      const h = p.health;
      if (h) {
        const hDetail = [
          typeof h.status === 'number' ? String(h.status) : undefined,
          `${h.latencyMs ?? 0}ms`,
          h.reason,
          h.error,
        ].filter(Boolean).join(', ');
        probeLines.push(`  health: ${h.ok ? 'ok' : 'failed'} (${hDetail})`);
      }
      const l = p.listAgents;
      if (l?.ok) {
        const harnessEntries = Object.entries(l.harnesses ?? {}).map(([k, v]) => `${k}=${v}`).join(', ');
        probeLines.push(
          `  listAgents: ok (${l.latencyMs ?? 0}ms, ${l.bots ?? 0} bots, ${l.groups ?? 0} groups${harnessEntries ? `; harnesses: ${harnessEntries}` : ''})`,
        );
      } else if (l) {
        const lDetail = [
          typeof l.status === 'number' ? String(l.status) : undefined,
          `${l.latencyMs ?? 0}ms`,
          l.reason,
          l.error,
        ].filter(Boolean).join(', ');
        probeLines.push(`  listAgents: failed (${lDetail})`);
        if (l.hint) probeLines.push(`  hint: ${l.hint}`);
      }
    }
  }

  return [
    `resolved: ${value.resolved ?? '(none)'}`,
    `gateway auth: ${value.gatewayAuthPresent ? `present (active: ${value.authSources.active})` : 'no'}`,
    ...sessionLines,
    ...credLines,
    ...(value.appVersion ? [`Grok Bot app version: ${value.appVersion}`] : []),
    ...probeLines,
    'found:',
    value.found.length ? value.found.map((p) => `  ${p}`).join('\n') : '  (none)',
    'candidates:',
    ...value.candidates.map((c) => `  ${c}`),
    value.note,
  ].join('\n');
}
