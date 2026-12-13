import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Chromium OSCrypt: "v10" = fixed password (macOS: the Keychain password; Linux: "peanuts"),
// "v11" = Linux Secret Service password. macOS stretches with 1003 PBKDF2 rounds, Linux with 1.
// Windows v10 uses AES-256-GCM with a DPAPI-wrapped key from Local State (not PBKDF2).
const SAFE_STORAGE_PREFIX_V10 = "v10";
const SAFE_STORAGE_PREFIX_V11 = "v11";
const SAFE_STORAGE_PREFIX_V10_BUF = Buffer.from(SAFE_STORAGE_PREFIX_V10);
const LINUX_BASIC_TEXT_PASSWORD = "peanuts";
const SUPPORTED_PLATFORMS = new Set(["darwin", "linux", "win32"]);
export const GATEWAY_DESCRIPTOR_TTL_MS = 10080 * 60 * 1000; // 7 days (matches Desktop 1.11.1)
export const KEYCHAIN_TIMEOUT_MS = 5_000;

class GrokBotGatewaySessionError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "GrokBotGatewaySessionError";
    this.code = code;
    if (details && typeof details === "object") {
      Object.assign(this, details);
    }
  }
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function createSecretDecryptor({ platform, home, env, getKeychainPassword, unprotectData }) {
  let windowsKey;
  let cachedPassword;
  return (encrypted) => {
    if (platform === "win32") {
      if (windowsKey === undefined) {
        windowsKey = readWindowsSafeStorageKey(home, env, unprotectData);
      }
      return decryptWindowsSafeStorageString(encrypted, windowsKey);
    }
    const prefix = Buffer.from(encrypted, "base64").subarray(0, 3).toString("latin1");
    if (platform === "linux" && prefix === SAFE_STORAGE_PREFIX_V10) {
      return decryptSafeStorageString(encrypted, LINUX_BASIC_TEXT_PASSWORD, platform);
    }
    if (cachedPassword === undefined) {
      cachedPassword = getKeychainPassword(platform);
    }
    return decryptSafeStorageString(encrypted, cachedPassword, platform);
  };
}

function resolveAccountScopeKey(entriesMap, { home, platform, env, decrypt }) {
  let selected;
  try {
    selected = activeAppAccount({ home, platform, env });
  } catch {
    return null;
  }
  if (!selected?.key) return null;
  const acct = selected.key;
  if (Object.hasOwn(entriesMap, acct)) return acct;

  const keys = Object.keys(entriesMap);
  const scopedKeys = keys.filter(
    (k) => k.startsWith(`${acct}:`) || k.startsWith(`${acct}/`) || k.startsWith(`${acct}|`) || k.startsWith(`${acct}#`),
  );
  if (scopedKeys.length === 0) return null;

  const encryptedTeam = selected.account?.["cursor-selected-team-id"];
  if (typeof encryptedTeam === "string" && encryptedTeam) {
    let teamId;
    try {
      teamId = decrypt(encryptedTeam).trim();
    } catch {
      return null;
    }
    if (!/^[1-9][0-9]*$/.test(teamId) || !Number.isSafeInteger(Number(teamId))) {
      return null;
    }
    for (const candidate of [`${acct}:${teamId}`, `${acct}::${teamId}`, `${acct}/${teamId}`, `${acct}|${teamId}`, `${acct}#${teamId}`]) {
      if (Object.hasOwn(entriesMap, candidate)) return candidate;
    }
    return null;
  }

  for (const candidate of [`${acct}:personal`, `${acct}::personal`, `${acct}:default`, `${acct}::default`, `${acct}:none`, `${acct}:`]) {
    if (Object.hasOwn(entriesMap, candidate)) return candidate;
  }
  return null;
}

function selectDescriptorEntry(wrapped, { accountScope, home, platform, env, decrypt } = {}) {
  if (wrapped.version != null && ![1, 2, 3, 4].includes(wrapped.version)) {
    throw new GrokBotGatewaySessionError(
      "UNSUPPORTED_VERSION",
      `Unsupported Grok Bot gateway descriptor version ${wrapped.version}.`,
    );
  }
  let entry;
  let entryKey;
  if (wrapped.version === 2 || wrapped.version === 3 || wrapped.version === 4) {
    const entriesMap = wrapped.entries && typeof wrapped.entries === "object" && !Array.isArray(wrapped.entries)
      ? wrapped.entries
      : {};
    const keys = Object.keys(entriesMap);
    if (keys.length === 0) {
      throw new GrokBotGatewaySessionError(
        "EMPTY_ENTRIES",
        "Grok Bot gateway descriptor has no saved gateway entries.",
      );
    }
    if (typeof accountScope === "string" && accountScope) {
      if (Object.hasOwn(entriesMap, accountScope)) {
        entryKey = accountScope;
        entry = entriesMap[accountScope];
      } else {
        throw new GrokBotGatewaySessionError(
          "AMBIGUOUS_ENTRIES",
          "Grok Bot gateway descriptor has no entry matching the requested account scope.",
        );
      }
    } else if (keys.length === 1) {
      entryKey = keys[0];
      entry = entriesMap[entryKey];
    } else {
      const matched = decrypt
        ? resolveAccountScopeKey(entriesMap, { home, platform, env, decrypt })
        : null;
      if (!matched) {
        throw new GrokBotGatewaySessionError(
          "AMBIGUOUS_ENTRIES",
          "Grok Bot gateway descriptor has multiple saved gateway entries and no active entry selection.",
        );
      }
      entryKey = matched;
      entry = entriesMap[matched];
    }
  } else {
    entry = wrapped;
  }
  const encrypted = entry?.encrypted;
  if (typeof encrypted !== "string" || !encrypted) {
    throw new GrokBotGatewaySessionError(
      "MISSING_ENCRYPTED_PAYLOAD",
      "Grok Bot gateway descriptor is missing an encrypted payload.",
    );
  }
  return {
    entryKey,
    encrypted,
    savedAtMs: finiteNumber(entry?.savedAtMs),
  };
}

function safeStorageKey(password, platform) {
  const iterations = platform === "linux" ? 1 : 1003;
  return crypto.pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1");
}

export function decryptSafeStorageString(encryptedBase64, password, platform = "darwin") {
  const encrypted = Buffer.from(encryptedBase64, "base64");
  const prefix = encrypted.subarray(0, 3).toString("latin1");
  const linuxBasicText = platform === "linux" && prefix === SAFE_STORAGE_PREFIX_V10;
  const keyring = prefix === SAFE_STORAGE_PREFIX_V10 || (platform === "linux" && prefix === SAFE_STORAGE_PREFIX_V11);
  if (!keyring) {
    throw new Error("Unsupported Grok Bot Safe Storage format.");
  }

  const key = safeStorageKey(linuxBasicText ? LINUX_BASIC_TEXT_PASSWORD : password, platform);
  const decipher = crypto.createDecipheriv(
    "aes-128-cbc",
    key,
    Buffer.alloc(16, 32),
  );
  return Buffer.concat([
    decipher.update(encrypted.subarray(3)),
    decipher.final(),
  ]).toString("utf8");
}

// Windows Chromium Safe Storage: "v10" + 12-byte nonce + AES-256-GCM ciphertext + 16-byte tag.
export function decryptWindowsSafeStorageString(encryptedBase64, key) {
  const encrypted = Buffer.from(encryptedBase64, "base64");
  if (!encrypted.subarray(0, 3).equals(SAFE_STORAGE_PREFIX_V10_BUF)) {
    throw new Error("Unsupported Grok Bot Safe Storage format.");
  }

  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    encrypted.subarray(3, 15),
  );
  decipher.setAuthTag(encrypted.subarray(-16));
  return Buffer.concat([
    decipher.update(encrypted.subarray(15, -16)),
    decipher.final(),
  ]).toString("utf8");
}

function grokBotAppDataPath(home, platform, env = {}) {
  if (platform === "win32") {
    const appData = env.APPDATA || join(home, "AppData/Roaming");
    return join(appData, "Grok Bot");
  }
  if (platform === "linux") {
    const configHome = env.XDG_CONFIG_HOME || join(home, ".config");
    return join(configHome, "Grok Bot");
  }
  return join(home, "Library/Application Support/Grok Bot");
}

export function grokBotGatewayDescriptorPath(home = homedir(), platform = process.platform, env = process.env) {
  return join(grokBotAppDataPath(home, platform, env), "gateway-descriptor.json");
}

function sessionEnv({ env = process.env, appData } = {}) {
  // Windows tests pass appData directly; empty string clears APPDATA to exercise the home fallback.
  if (appData !== undefined) return { ...env, APPDATA: appData };
  return env;
}

export function hasGrokBotGatewaySession({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  appData,
} = {}) {
  return (
    SUPPORTED_PLATFORMS.has(platform) &&
    existsSync(grokBotGatewayDescriptorPath(home, platform, sessionEnv({ env, appData })))
  );
}

const APP_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;

function validAppVersion(version) {
  return typeof version === "string" && APP_VERSION_PATTERN.test(version) ? version : null;
}

// The running app records its own version here on every platform.
function desktopStatusAppVersion(home, platform, env) {
  const path = join(grokBotAppDataPath(home, platform, env), "desktop-status.json");
  if (!existsSync(path)) return null;
  try {
    return validAppVersion(JSON.parse(readFileSync(path, "utf8")).appVersion);
  } catch {
    return null;
  }
}

function macAppBundleVersion(home) {
  for (const root of [join(home, "Applications"), "/Applications"]) {
    const plist = join(root, "Grok Bot.app/Contents/Info.plist");
    if (!existsSync(plist)) continue;
    try {
      const version = execFileSync(
        "/usr/libexec/PlistBuddy",
        ["-c", "Print :CFBundleShortVersionString", plist],
        { encoding: "utf8", timeout: KEYCHAIN_TIMEOUT_MS },
      ).trim();
      if (validAppVersion(version)) return version;
    } catch {
      continue;
    }
  }
  return null;
}

// EnsureSandBox rejects client versions the backend considers outdated, so
// report the installed app's version rather than a fixed one.
export function grokBotAppVersion({ home = homedir(), platform = process.platform, env = process.env, appData } = {}) {
  if (!SUPPORTED_PLATFORMS.has(platform)) return null;
  return (
    desktopStatusAppVersion(home, platform, sessionEnv({ env, appData })) ??
    (platform === "darwin" ? macAppBundleVersion(home) : null)
  );
}

export function hasGrokBotAppCredentials(options = {}) {
  try {
    const active = activeAppAccount(options)?.account;
    return typeof active?.["cursor-access-token"] === "string" && Boolean(active["cursor-access-token"]);
  } catch {
    return false;
  }
}

function runBoundedSecretCommand(file, args, options, label) {
  try {
    return execFileSync(file, args, { ...options, timeout: KEYCHAIN_TIMEOUT_MS });
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ETIMEDOUT") {
      throw new GrokBotGatewaySessionError(
        "KEYCHAIN_TIMEOUT",
        `Timed out after ${KEYCHAIN_TIMEOUT_MS}ms waiting for ${label}.`,
      );
    }
    throw error;
  }
}

function readKeychainPassword(platform = process.platform) {
  if (platform === "linux") {
    return runBoundedSecretCommand(
      "secret-tool",
      ["lookup", "xdg:schema", "chrome_libsecret_os_crypt_password_v2", "application", "Grok Bot"],
      { encoding: "utf8" },
      "Linux Secret Service (secret-tool)",
    ).trimEnd();
  }
  return runBoundedSecretCommand(
    "/usr/bin/security",
    ["find-generic-password", "-w", "-s", "Grok Bot Safe Storage"],
    { encoding: "utf8" },
    "macOS Keychain (security)",
  ).trimEnd();
}

function unprotectWithDpapi(blob) {
  const script =
    "Add-Type -AssemblyName System.Security; " +
    "$blob = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); " +
    "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($blob, $null, 'CurrentUser'))";
  const out = runBoundedSecretCommand(
    join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32/WindowsPowerShell/v1.0/powershell.exe",
    ),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { input: blob.toString("base64"), encoding: "utf8" },
    "Windows DPAPI (powershell.exe)",
  );
  return Buffer.from(out.trim(), "base64");
}

function readWindowsSafeStorageKey(home, env, unprotectData) {
  const path = join(grokBotAppDataPath(home, "win32", env), "Local State");
  const encryptedKey = existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8")).os_crypt?.encrypted_key
    : null;
  const blob = Buffer.from(
    typeof encryptedKey === "string" ? encryptedKey : "",
    "base64",
  );
  if (blob.subarray(0, 5).toString("latin1") !== "DPAPI") {
    throw new GrokBotGatewaySessionError(
      "MISSING_SAFE_STORAGE_KEY",
      "Grok Bot Local State has no Safe Storage key.",
    );
  }
  return unprotectData(blob.subarray(5));
}

// Read only the explicitly selected account; never guess from the account roster.
function activeAppAccount({ home = homedir(), platform = process.platform, env = process.env, appData } = {}) {
  if (!SUPPORTED_PLATFORMS.has(platform)) return null;
  const path = join(grokBotAppDataPath(home, platform, sessionEnv({ env, appData })), "sand-secrets.json");
  if (!existsSync(path)) return null;
  const stored = JSON.parse(readFileSync(path, "utf8"));
  if (stored.version != null && stored.version !== 1) {
    throw new GrokBotGatewaySessionError("UNSUPPORTED_CREDENTIALS", "Unsupported Grok Bot account storage version.");
  }
  const accounts = JSON.parse(stored["cursor-accounts"] ?? "null");
  if (typeof accounts?.active !== "string" || !Object.hasOwn(accounts.accounts ?? {}, accounts.active)) return null;
  return { key: accounts.active, account: accounts.accounts[accounts.active] };
}

export function grokBotActiveAccountKey(options = {}) {
  return activeAppAccount(options)?.key ?? null;
}

export function loadGrokBotAppCredentials({
  home = homedir(), platform = process.platform, env = process.env, appData,
  expectedAccountKey,
  getKeychainPassword = readKeychainPassword, unprotectData = unprotectWithDpapi,
} = {}) {
  const effectiveEnv = sessionEnv({ env, appData });
  const selected = activeAppAccount({ home, platform, env: effectiveEnv });
  if (!selected) return null;
  if (expectedAccountKey !== undefined && selected.key !== expectedAccountKey) {
    throw new GrokBotGatewaySessionError("ACCOUNT_CHANGED", "Grok Bot active account changed; reconnect refused.");
  }
  const encryptedToken = selected.account?.["cursor-access-token"];
  if (typeof encryptedToken !== "string" || !encryptedToken) {
    throw new GrokBotGatewaySessionError("INCOMPLETE_CREDENTIALS", "Grok Bot active account has no access token.");
  }
  const decrypt = createSecretDecryptor({ platform, home, env: effectiveEnv, getKeychainPassword, unprotectData });
  const accessToken = decrypt(encryptedToken).trim();
  const encryptedTeam = selected.account["cursor-selected-team-id"];
  const teamId = encryptedTeam == null ? undefined : decrypt(encryptedTeam);
  if (!accessToken) {
    throw new GrokBotGatewaySessionError("INCOMPLETE_CREDENTIALS", "Grok Bot active account has no access token.");
  }
  if (teamId !== undefined && (!/^[1-9][0-9]*$/.test(teamId) || !Number.isSafeInteger(Number(teamId)))) {
    throw new GrokBotGatewaySessionError("INVALID_TEAM", "Grok Bot active account has an invalid selected team.");
  }
  return { accessToken, accountKey: selected.key, ...(teamId === undefined ? {} : { teamId }) };
}

function loadGrokBotGatewaySessionDetailed({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  appData,
  accountScope,
  nowMs = Date.now(),
  getKeychainPassword = readKeychainPassword,
  unprotectData = unprotectWithDpapi,
} = {}) {
  if (!SUPPORTED_PLATFORMS.has(platform)) return null;

  const effectiveEnv = sessionEnv({ env, appData });
  const path = grokBotGatewayDescriptorPath(home, platform, effectiveEnv);
  if (!existsSync(path)) return null;

  const wrapped = JSON.parse(readFileSync(path, "utf8"));
  const decrypt = createSecretDecryptor({ platform, home, env: effectiveEnv, getKeychainPassword, unprotectData });
  const { encrypted, savedAtMs } = selectDescriptorEntry(wrapped, {
    accountScope,
    home,
    platform,
    env: effectiveEnv,
    decrypt,
  });
  const effectiveNow = finiteNumber(nowMs) ?? Date.now();
  if (savedAtMs !== undefined && effectiveNow - savedAtMs > GATEWAY_DESCRIPTOR_TTL_MS) {
    throw new GrokBotGatewaySessionError(
      "EXPIRED_DESCRIPTOR",
      "Grok Bot gateway descriptor has expired (older than 7 days).",
      { stale: true, savedAtMs, ageMs: effectiveNow - savedAtMs },
    );
  }

  const clear = decrypt(encrypted);
  const descriptor = JSON.parse(clear);
  if (!descriptor.baseUrl || !descriptor.token) {
    throw new GrokBotGatewaySessionError(
      "INCOMPLETE_DESCRIPTOR",
      "Decrypted Grok Bot gateway descriptor is incomplete.",
    );
  }
  const authorizationRefreshAtMs = finiteNumber(descriptor.authorizationRefreshAtMs);
  if (authorizationRefreshAtMs !== undefined && effectiveNow >= authorizationRefreshAtMs) {
    throw new GrokBotGatewaySessionError(
      "EXPIRED_DESCRIPTOR",
      "Grok Bot gateway descriptor authorization has expired.",
      {
        stale: true,
        ...(savedAtMs !== undefined ? { savedAtMs, ageMs: Math.max(0, effectiveNow - savedAtMs) } : {}),
        authorizationRefreshAtMs,
      },
    );
  }

  return {
    session: {
      gatewayUrl: String(descriptor.baseUrl).replace(/\/$/, ""),
      gatewayToken: String(descriptor.token),
      headers: descriptor.headers ?? {},
    },
    meta: {
      ...(savedAtMs !== undefined ? { savedAtMs, savedAt: new Date(savedAtMs).toISOString() } : {}),
      ...(authorizationRefreshAtMs !== undefined
        ? {
            authorizationRefreshAtMs,
            authorizationRefreshAt: new Date(authorizationRefreshAtMs).toISOString(),
          }
        : {}),
    },
  };
}

export function loadGrokBotGatewaySession(options = {}) {
  return loadGrokBotGatewaySessionDetailed(options)?.session ?? null;
}

export function descriptorErrorHint(code, version) {
  switch (code) {
    case "MISSING_DESCRIPTOR":
      return "No cached gateway descriptor found (this is common after the Grok Bot box sleeps). Open Grok Bot desktop, or rely on active account credentials / CURSOR_ACCESS_TOKEN.";
    case "UNSUPPORTED_PLATFORM":
      return "Grok Bot desktop app sessions are supported on macOS, Linux, and Windows only. Set GROK_BOT_GATEWAY_URL + GROK_BOT_GATEWAY_TOKEN or CURSOR_ACCESS_TOKEN.";
    case "UNSUPPORTED_VERSION":
      return `Upgrade grok-bot-cli to support gateway descriptor version ${version ?? "unknown"}, or set CURSOR_ACCESS_TOKEN / GROK_BOT_GATEWAY_URL + GROK_BOT_GATEWAY_TOKEN.`;
    case "EMPTY_ENTRIES":
      return "The cached gateway route was cleared (often when the Grok Bot box sleeps). Open Grok Bot desktop to refresh gateway-descriptor.json, sign in for automatic sand-secrets reconnect, or set CURSOR_ACCESS_TOKEN.";
    case "EXPIRED_DESCRIPTOR":
      return "The cached gateway descriptor is stale/expired. Open Grok Bot desktop to refresh gateway-descriptor.json, rely on active sand-secrets.json credentials for automatic reconnect, or set CURSOR_ACCESS_TOKEN.";
    case "AMBIGUOUS_ENTRIES":
      return "Multiple cached gateway entries exist without a matching active account scope. Sign in to the active account in Grok Bot desktop, or set CURSOR_ACCESS_TOKEN / GROK_BOT_GATEWAY_URL + GROK_BOT_GATEWAY_TOKEN.";
    case "KEYCHAIN_TIMEOUT":
      return "Timed out waiting for the OS keychain/keyring/DPAPI. Unlock your keyring (or avoid a blocked headless Secret Service), or set CURSOR_ACCESS_TOKEN.";
    case "MISSING_ENCRYPTED_PAYLOAD":
      return "Gateway descriptor is missing its encrypted payload. Re-open Grok Bot desktop to regenerate it.";
    case "INCOMPLETE_DESCRIPTOR":
      return "Decrypted gateway descriptor is missing baseUrl or token. Re-open Grok Bot desktop to refresh it.";
    case "MISSING_SAFE_STORAGE_KEY":
      return "Grok Bot Local State has no Safe Storage key. Launch Grok Bot desktop under this user account, or set CURSOR_ACCESS_TOKEN.";
    default:
      return "Failed to read or decrypt gateway-descriptor.json (keychain/keyring mismatch or corrupted file). Re-open Grok Bot desktop, or set CURSOR_ACCESS_TOKEN.";
  }
}

function readDescriptorMetadata(path) {
  let wrapped;
  try {
    wrapped = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
  if (!wrapped || typeof wrapped !== "object" || Array.isArray(wrapped)) return {};
  const meta = {};
  if (typeof wrapped.version === "number" && Number.isInteger(wrapped.version)) {
    meta.version = wrapped.version;
  }
  let savedAtMs;
  if (wrapped.entries && typeof wrapped.entries === "object" && !Array.isArray(wrapped.entries)) {
    const entries = Object.values(wrapped.entries);
    meta.entryCount = entries.length;
    if (entries.length === 1 && typeof entries[0]?.savedAtMs === "number" && Number.isFinite(entries[0].savedAtMs)) {
      savedAtMs = entries[0].savedAtMs;
    }
  } else if (typeof wrapped.savedAtMs === "number" && Number.isFinite(wrapped.savedAtMs)) {
    savedAtMs = wrapped.savedAtMs;
  }
  if (savedAtMs !== undefined) {
    meta.savedAtMs = savedAtMs;
    meta.savedAt = new Date(savedAtMs).toISOString();
  }
  return meta;
}

export function inspectGrokBotAppCredentials(options = {}) {
  const platform = options.platform ?? process.platform;
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    return {
      present: false,
      usable: false,
      code: "UNSUPPORTED_PLATFORM",
      hint: descriptorErrorHint("UNSUPPORTED_PLATFORM"),
    };
  }
  const home = options.home ?? homedir();
  const effectiveEnv = sessionEnv(options);
  const path = join(grokBotAppDataPath(home, platform, effectiveEnv), "sand-secrets.json");
  if (!existsSync(path)) {
    return {
      present: false,
      usable: false,
      path,
      code: "MISSING_CREDENTIALS_FILE",
      hint: "Sign in to Grok Bot desktop to enable automatic box-wake reconnection when gateway-descriptor.json is absent.",
    };
  }
  let stored;
  try {
    stored = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return {
      present: true,
      usable: false,
      path,
      code: "CORRUPT_CREDENTIALS",
      error: error instanceof Error ? error.message : String(error),
      hint: "Grok Bot account storage could not be parsed. Re-sign in to Grok Bot desktop or set CURSOR_ACCESS_TOKEN.",
    };
  }
  if (stored?.version != null && stored.version !== 1) {
    return {
      present: true,
      usable: false,
      path,
      ...(typeof stored.version === "number" ? { version: stored.version } : {}),
      code: "UNSUPPORTED_CREDENTIALS",
      error: "Unsupported Grok Bot account storage version.",
      hint: "Upgrade grok-bot-cli to support this Grok Bot account storage version, or set CURSOR_ACCESS_TOKEN.",
    };
  }
  let accounts;
  try {
    accounts = JSON.parse(stored?.["cursor-accounts"] ?? "null");
  } catch (error) {
    return {
      present: true,
      usable: false,
      path,
      code: "CORRUPT_CREDENTIALS",
      error: error instanceof Error ? error.message : String(error),
      hint: "Grok Bot account storage could not be parsed. Re-sign in to Grok Bot desktop or set CURSOR_ACCESS_TOKEN.",
    };
  }
  if (typeof accounts?.active !== "string" || !Object.hasOwn(accounts.accounts ?? {}, accounts.active)) {
    return {
      present: true,
      usable: false,
      path,
      code: "NO_ACTIVE_ACCOUNT",
      hint: "Grok Bot desktop has no signed-in active account. Open Grok Bot desktop and sign in.",
    };
  }
  const active = accounts.accounts[accounts.active];
  if (typeof active?.["cursor-access-token"] !== "string" || !active["cursor-access-token"]) {
    return {
      present: true,
      usable: false,
      path,
      code: "INCOMPLETE_CREDENTIALS",
      error: "Grok Bot active account has no access token.",
      hint: "Active Grok Bot account is missing its access token. Sign out and back in within Grok Bot desktop.",
    };
  }
  return { present: true, usable: true, path };
}

export function inspectGrokBotGatewaySession(options = {}) {
  const platform = options.platform ?? process.platform;
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    return {
      present: false,
      usable: false,
      code: "UNSUPPORTED_PLATFORM",
      hint: descriptorErrorHint("UNSUPPORTED_PLATFORM"),
    };
  }
  const home = options.home ?? homedir();
  const effectiveEnv = sessionEnv(options);
  const path = grokBotGatewayDescriptorPath(home, platform, effectiveEnv);
  if (!existsSync(path)) {
    return {
      present: false,
      usable: false,
      path,
      code: "MISSING_DESCRIPTOR",
      hint: descriptorErrorHint("MISSING_DESCRIPTOR"),
    };
  }
  const meta = readDescriptorMetadata(path);
  try {
    const detailed = loadGrokBotGatewaySessionDetailed(options);
    return { present: true, usable: true, path, ...meta, ...(detailed?.meta ?? {}) };
  } catch (error) {
    const isSessionError = error instanceof GrokBotGatewaySessionError;
    const code = isSessionError ? error.code : "UNUSABLE_SESSION";
    const extra = {};
    if (isSessionError) {
      if (error.stale === true) extra.stale = true;
      if (typeof error.savedAtMs === "number") {
        extra.savedAtMs = error.savedAtMs;
        extra.savedAt = new Date(error.savedAtMs).toISOString();
      }
      if (typeof error.ageMs === "number") extra.ageMs = error.ageMs;
      if (typeof error.authorizationRefreshAtMs === "number") {
        extra.authorizationRefreshAtMs = error.authorizationRefreshAtMs;
        extra.authorizationRefreshAt = new Date(error.authorizationRefreshAtMs).toISOString();
      }
    }
    return {
      present: true,
      usable: false,
      path,
      ...meta,
      ...extra,
      code,
      error: error instanceof Error ? error.message : String(error),
      hint: descriptorErrorHint(code, meta.version),
    };
  }
}
