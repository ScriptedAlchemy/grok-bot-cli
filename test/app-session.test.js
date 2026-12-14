import assert from "node:assert/strict";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  GATEWAY_DESCRIPTOR_TTL_MS,
  KEYCHAIN_TIMEOUT_MS,
  hasGrokBotAppCredentials,
  inspectGrokBotAppCredentials,
  loadGrokBotAppCredentials,
  grokBotAppVersion,
  decryptSafeStorageString,
  decryptWindowsSafeStorageString,
  grokBotGatewayDescriptorPath,
  hasGrokBotGatewaySession,
  inspectGrokBotGatewaySession,
  loadGrokBotGatewaySession,
} from "../src/core/app-session.js";

const ENCRYPTED_DESCRIPTOR =
  "djEwddBm+U69UF2IJtIUtedNqMB3bQt7HsRw7MLWRkw/IfnMK+c4czCXq82JKPNsdsP3Bp2fX8HoGPZFsa7k+JOmbIkBanQwl4yiy9v7iOA+mE4rtGqYbYD9jJc+/9YnhcGjvSxCxD8fKbJLbHifTwroGQ==";
const ENCRYPTED_INCOMPLETE_DESCRIPTOR =
  "djEwddBm+U69UF2IJtIUtedNqMB3bQt7HsRw7MLWRkw/IfnWb2TrPAofoKysOC2KnKLJ";
const WINDOWS_KEY = Buffer.from("demo-safe-storage-key-32-bytes!!");
const WINDOWS_ENCRYPTED_DESCRIPTOR =
  "djEwZGVtby1ub25jZTEyUN+Gpc6/+RfJzyx52epPxU9Qlzo9TQNAJD6QHtsCaTCTBxssiBtRPJzcylXxQTjOJdPlxMjVIjlxWhW7WfcfxPjJiVIr8J3dZZA7J1dF9uSYG6iDLXHAotC+0gDB7k81WdJmrbloEC+sslxz+AeU6VW3B5E5yYepIfkEdw==";
const WINDOWS_LOCAL_STATE = {
  os_crypt: { encrypted_key: Buffer.from("DPAPIdemo-dpapi-blob").toString("base64") },
};

function writeWrappedDescriptor(wrapped) {
  const home = mkdtempSync(join(tmpdir(), "gbot-home-"));
  const descriptorPath = join(
    home,
    "Library/Application Support/Grok Bot/gateway-descriptor.json",
  );
  mkdirSync(dirname(descriptorPath), { recursive: true });
  writeFileSync(descriptorPath, JSON.stringify(wrapped));
  return home;
}

function writeWindowsAppData(
  localState,
  appData = mkdtempSync(join(tmpdir(), "gbot-appdata-")),
  wrapped = { version: 2, entries: { primary: { encrypted: WINDOWS_ENCRYPTED_DESCRIPTOR } } },
) {
  const dir = join(appData, "Grok Bot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "gateway-descriptor.json"),
    JSON.stringify(wrapped),
  );
  writeFileSync(join(dir, "Local State"), JSON.stringify(localState));
  return appData;
}

function unprotectDemoKey(blob) {
  assert.equal(blob.toString("utf8"), "demo-dpapi-blob");
  return WINDOWS_KEY;
}

test("decrypts an Electron Safe Storage v10 string", () => {
  const clear = decryptSafeStorageString(
    ENCRYPTED_DESCRIPTOR,
    "demo-password",
  );

  assert.deepEqual(JSON.parse(clear), {
    baseUrl: "https://box.example",
    token: "gateway-token",
    headers: { "x-anyrun-network-token": "route-token" },
  });
});

test("loads the signed-in Grok Bot gateway without manual tokens", () => {
  const home = mkdtempSync(join(tmpdir(), "gbot-home-"));
  const descriptorPath = join(
    home,
    "Library/Application Support/Grok Bot/gateway-descriptor.json",
  );
  mkdirSync(dirname(descriptorPath), { recursive: true });
  writeFileSync(
    descriptorPath,
    JSON.stringify({ version: 1, encrypted: ENCRYPTED_DESCRIPTOR }),
  );

  const session = loadGrokBotGatewaySession({
    platform: "darwin",
    home,
    getKeychainPassword: () => "demo-password",
  });

  assert.deepEqual(session, {
    gatewayUrl: "https://box.example",
    gatewayToken: "gateway-token",
    headers: { "x-anyrun-network-token": "route-token" },
  });
});

for (const version of [2, 3, 4]) {
  test(`loads a version ${version} Grok Bot gateway entry`, () => {
    const savedAtMs = Date.now() - 60_000;
    const home = writeWrappedDescriptor({
      version,
      entries: {
        primary: {
          encrypted: ENCRYPTED_DESCRIPTOR,
          savedAtMs,
        },
      },
    });

    const session = loadGrokBotGatewaySession({
      platform: "darwin",
      home,
      getKeychainPassword: () => "demo-password",
    });

    assert.deepEqual(session, {
      gatewayUrl: "https://box.example",
      gatewayToken: "gateway-token",
      headers: { "x-anyrun-network-token": "route-token" },
    });
    assert.deepEqual(inspectGrokBotGatewaySession({
      platform: "darwin",
      home,
      getKeychainPassword: () => "demo-password",
    }), {
      present: true,
      usable: true,
      path: grokBotGatewayDescriptorPath(home, "darwin"),
      version,
      entryCount: 1,
      savedAtMs,
      savedAt: new Date(savedAtMs).toISOString(),
    });
  });

  test(`rejects a version ${version} descriptor with no entries`, () => {
    const home = writeWrappedDescriptor({ version, entries: {} });

    assert.throws(
      () => loadGrokBotGatewaySession({
        platform: "darwin",
        home,
        getKeychainPassword: () => "demo-password",
      }),
      (error) => {
        assert.equal(error.name, "GrokBotGatewaySessionError");
        assert.equal(error.code, "EMPTY_ENTRIES");
        assert.match(error.message, /no saved gateway entries/i);
        return true;
      },
    );
  });

  test(`rejects a version ${version} descriptor with ambiguous entries`, () => {
    const home = writeWrappedDescriptor({
      version,
      entries: {
        first: { encrypted: ENCRYPTED_DESCRIPTOR, savedAtMs: 1 },
        second: { encrypted: ENCRYPTED_DESCRIPTOR, savedAtMs: 2 },
      },
    });

    assert.throws(
      () => loadGrokBotGatewaySession({
        platform: "darwin",
        home,
        getKeychainPassword: () => "demo-password",
      }),
      (error) => {
        assert.equal(error.name, "GrokBotGatewaySessionError");
        assert.equal(error.code, "AMBIGUOUS_ENTRIES");
        assert.match(error.message, /multiple saved gateway entries/i);
        return true;
      },
    );
  });

  test(`rejects a version ${version} gateway entry without an encrypted payload`, () => {
    const home = writeWrappedDescriptor({
      version,
      entries: { primary: { savedAtMs: 1 } },
    });

    assert.throws(
      () => loadGrokBotGatewaySession({
        platform: "darwin",
        home,
        getKeychainPassword: () => "demo-password",
      }),
      (error) => {
        assert.equal(error.name, "GrokBotGatewaySessionError");
        assert.equal(error.code, "MISSING_ENCRYPTED_PAYLOAD");
        assert.match(error.message, /missing an encrypted payload/i);
        return true;
      },
    );
  });
}

test("rejects an unsupported gateway descriptor version", () => {
  const home = writeWrappedDescriptor({
    version: 5,
    encrypted: ENCRYPTED_DESCRIPTOR,
  });

  assert.throws(
    () => loadGrokBotGatewaySession({
      platform: "darwin",
      home,
      getKeychainPassword: () => "demo-password",
    }),
    (error) => {
      assert.equal(error.name, "GrokBotGatewaySessionError");
      assert.equal(error.code, "UNSUPPORTED_VERSION");
      assert.match(error.message, /unsupported .*gateway descriptor version 5/i);
      return true;
    },
  );
});

test("rejects an incomplete decrypted gateway descriptor", () => {
  const home = writeWrappedDescriptor({
    version: 2,
    entries: { primary: { encrypted: ENCRYPTED_INCOMPLETE_DESCRIPTOR } },
  });

  assert.throws(
    () => loadGrokBotGatewaySession({
      platform: "darwin",
      home,
      getKeychainPassword: () => "demo-password",
    }),
    (error) => {
      assert.equal(error.name, "GrokBotGatewaySessionError");
      assert.equal(error.code, "INCOMPLETE_DESCRIPTOR");
      assert.match(error.message, /decrypted .*gateway descriptor is incomplete/i);
      return true;
    },
  );
});

test("reports a present but unusable Grok Bot app session", () => {
  const home = writeWrappedDescriptor({ version: 2, entries: {} });

  const status = inspectGrokBotGatewaySession({
    platform: "darwin",
    home,
    getKeychainPassword: () => "demo-password",
  });

  assert.deepEqual(status, {
    present: true,
    usable: false,
    path: grokBotGatewayDescriptorPath(home, "darwin"),
    version: 2,
    entryCount: 0,
    code: "EMPTY_ENTRIES",
    error: "Grok Bot gateway descriptor has no saved gateway entries.",
    hint: status.hint,
  });
  assert.match(status.hint, /box sleeps|gateway-descriptor\.json/i);
});

function encryptLinuxSafeStorage(clear, prefix, password) {
  // Chromium OSCrypt on Linux: PBKDF2-SHA1, "saltysalt", ONE iteration, AES-128-CBC, IV = 16 spaces.
  const key = crypto.pbkdf2Sync(password, "saltysalt", 1, 16, "sha1");
  const cipher = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 32));
  return Buffer.concat([
    Buffer.from(prefix, "latin1"),
    cipher.update(clear, "utf8"),
    cipher.final(),
  ]).toString("base64");
}

const LINUX_DESCRIPTOR = JSON.stringify({
  baseUrl: "https://box.example/",
  token: "gateway-token",
  headers: { "x-anyrun-network-token": "route-token" },
});

function writeLinuxDescriptor(encrypted, env = {}) {
  const home = mkdtempSync(join(tmpdir(), "gbot-home-"));
  const descriptorPath = grokBotGatewayDescriptorPath(home, "linux", env);
  mkdirSync(dirname(descriptorPath), { recursive: true });
  writeFileSync(descriptorPath, JSON.stringify({ version: 2, entries: { primary: { encrypted } } }));
  return home;
}

test("loads a Linux v11 descriptor with the Secret Service password", () => {
  const home = writeLinuxDescriptor(
    encryptLinuxSafeStorage(LINUX_DESCRIPTOR, "v11", "keyring-password"),
  );
  let platformAsked = null;

  const session = loadGrokBotGatewaySession({
    platform: "linux",
    home,
    env: {},
    getKeychainPassword: (platform) => {
      platformAsked = platform;
      return "keyring-password";
    },
  });

  assert.equal(platformAsked, "linux");
  assert.deepEqual(session, {
    gatewayUrl: "https://box.example",
    gatewayToken: "gateway-token",
    headers: { "x-anyrun-network-token": "route-token" },
  });
});

test("loads a Linux v10 (basic_text) descriptor without touching the keyring", () => {
  const home = writeLinuxDescriptor(
    encryptLinuxSafeStorage(LINUX_DESCRIPTOR, "v10", "peanuts"),
  );
  let keychainRead = false;

  const session = loadGrokBotGatewaySession({
    platform: "linux",
    home,
    env: {},
    getKeychainPassword: () => {
      keychainRead = true;
      return "unused";
    },
  });

  assert.equal(keychainRead, false);
  assert.equal(session.gatewayToken, "gateway-token");
});

test("honours XDG_CONFIG_HOME for the Linux descriptor", () => {
  const configHome = mkdtempSync(join(tmpdir(), "gbot-xdg-"));
  const env = { XDG_CONFIG_HOME: configHome };
  writeLinuxDescriptor(encryptLinuxSafeStorage(LINUX_DESCRIPTOR, "v10", "peanuts"), env);

  assert.equal(hasGrokBotGatewaySession({ platform: "linux", home: "/tmp/unused", env }), true);
  assert.equal(
    grokBotGatewayDescriptorPath("/tmp/unused", "linux", env),
    join(configHome, "Grok Bot/gateway-descriptor.json"),
  );
});

test("rejects a wrong Secret Service password on Linux as unusable", () => {
  const home = writeLinuxDescriptor(
    encryptLinuxSafeStorage(LINUX_DESCRIPTOR, "v11", "keyring-password"),
  );

  const status = inspectGrokBotGatewaySession({
    platform: "linux",
    home,
    env: {},
    getKeychainPassword: () => "wrong-password",
  });

  assert.equal(status.present, true);
  assert.equal(status.usable, false);
  assert.equal(status.code, "UNUSABLE_SESSION");
});

test("does not probe app credentials on unsupported platforms", () => {
  let keychainRead = false;

  const session = loadGrokBotGatewaySession({
    platform: "freebsd",
    home: "/tmp/unused",
    getKeychainPassword: () => {
      keychainRead = true;
      return "unused";
    },
  });

  assert.equal(session, null);
  assert.equal(keychainRead, false);
});

test("decrypts a Windows Electron Safe Storage v10 string", () => {
  const clear = decryptWindowsSafeStorageString(
    WINDOWS_ENCRYPTED_DESCRIPTOR,
    WINDOWS_KEY,
  );

  assert.deepEqual(JSON.parse(clear), {
    baseUrl: "https://box.example",
    token: "gateway-token",
    headers: { "x-anyrun-network-token": "route-token" },
  });
});

test("loads the signed-in Grok Bot gateway on Windows", () => {
  const appData = writeWindowsAppData(WINDOWS_LOCAL_STATE);

  const session = loadGrokBotGatewaySession({
    platform: "win32",
    home: "/tmp/unused",
    appData,
    unprotectData: unprotectDemoKey,
  });

  assert.deepEqual(session, {
    gatewayUrl: "https://box.example",
    gatewayToken: "gateway-token",
    headers: { "x-anyrun-network-token": "route-token" },
  });
});

test("loads a version 3 Windows descriptor through the DPAPI key provider", () => {
  const savedAtMs = Date.now() - 60_000;
  const appData = writeWindowsAppData(WINDOWS_LOCAL_STATE, undefined, {
    version: 3,
    entries: {
      primary: { encrypted: WINDOWS_ENCRYPTED_DESCRIPTOR, savedAtMs },
    },
  });
  let keyReads = 0;

  const session = loadGrokBotGatewaySession({
    platform: "win32",
    home: "/tmp/unused",
    appData,
    unprotectData: (blob) => {
      keyReads += 1;
      return unprotectDemoKey(blob);
    },
  });

  assert.equal(keyReads, 1);
  assert.deepEqual(session, {
    gatewayUrl: "https://box.example",
    gatewayToken: "gateway-token",
    headers: { "x-anyrun-network-token": "route-token" },
  });
});

test("reports a version 3 Windows app session as usable", () => {
  const savedAtMs = Date.now() - 60_000;
  const appData = writeWindowsAppData(WINDOWS_LOCAL_STATE, undefined, {
    version: 3,
    entries: { primary: { encrypted: WINDOWS_ENCRYPTED_DESCRIPTOR, savedAtMs } },
  });

  assert.deepEqual(inspectGrokBotGatewaySession({
    platform: "win32",
    home: "/tmp/unused",
    appData,
    unprotectData: unprotectDemoKey,
  }), {
    present: true,
    usable: true,
    path: grokBotGatewayDescriptorPath("/tmp/unused", "win32", { APPDATA: appData }),
    version: 3,
    entryCount: 1,
    savedAtMs,
    savedAt: new Date(savedAtMs).toISOString(),
  });
});

for (const [label, entries, code] of [
  ["empty entries", {}, "EMPTY_ENTRIES"],
  ["ambiguous entries", {
    first: { encrypted: WINDOWS_ENCRYPTED_DESCRIPTOR, savedAtMs: 1 },
    second: { encrypted: WINDOWS_ENCRYPTED_DESCRIPTOR, savedAtMs: 2 },
  }, "AMBIGUOUS_ENTRIES"],
  ["missing encrypted payload", { primary: { savedAtMs: 1 } }, "MISSING_ENCRYPTED_PAYLOAD"],
]) {
  test(`rejects version 3 Windows ${label} before unprotecting the key`, () => {
    const appData = writeWindowsAppData(WINDOWS_LOCAL_STATE, undefined, { version: 3, entries });

    assert.throws(() => loadGrokBotGatewaySession({
      platform: "win32",
      home: "/tmp/unused",
      appData,
      unprotectData: () => assert.fail("Invalid entries must not access the DPAPI key"),
    }), (error) => error.code === code);
  });
}

test("rejects a version 3 Windows descriptor with a tampered authentication tag", () => {
  const tampered = Buffer.from(WINDOWS_ENCRYPTED_DESCRIPTOR, "base64");
  tampered[tampered.length - 1] ^= 1;
  const appData = writeWindowsAppData(WINDOWS_LOCAL_STATE, undefined, {
    version: 3,
    entries: { primary: { encrypted: tampered.toString("base64"), savedAtMs: Date.now() } },
  });

  const status = inspectGrokBotGatewaySession({
    platform: "win32",
    home: "/tmp/unused",
    appData,
    unprotectData: unprotectDemoKey,
  });

  assert.equal(status.present, true);
  assert.equal(status.usable, false);
  assert.equal(status.code, "UNUSABLE_SESSION");
});

test("falls back to AppData/Roaming under home when APPDATA is unset", () => {
  const home = mkdtempSync(join(tmpdir(), "gbot-home-"));
  writeWindowsAppData(WINDOWS_LOCAL_STATE, join(home, "AppData/Roaming"));

  const session = loadGrokBotGatewaySession({
    platform: "win32",
    home,
    appData: "",
    unprotectData: unprotectDemoKey,
  });

  assert.equal(session.gatewayUrl, "https://box.example");
});

test("reports a Windows app session without a Safe Storage key", () => {
  const appData = writeWindowsAppData({ os_crypt: {} });

  const status = inspectGrokBotGatewaySession({
    platform: "win32",
    home: "/tmp/unused",
    appData,
    unprotectData: unprotectDemoKey,
  });

  assert.deepEqual(status, {
    present: true,
    usable: false,
    path: grokBotGatewayDescriptorPath("/tmp/unused", "win32", { APPDATA: appData }),
    version: 2,
    entryCount: 1,
    code: "MISSING_SAFE_STORAGE_KEY",
    error: "Grok Bot Local State has no Safe Storage key.",
    hint: status.hint,
  });
  assert.match(status.hint, /Safe Storage key/i);
});

function writeActiveAccount(active = "selected", version = 1) {
  const home = mkdtempSync(join(tmpdir(), "gbot-active-"));
  const dir = join(home, ".config/Grok Bot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "sand-secrets.json"), JSON.stringify({ version,
    "cursor-accounts": JSON.stringify({ active, accounts: {
      selected: { "cursor-access-token": encryptLinuxSafeStorage("selected-token", "v10", "peanuts"),
        "cursor-selected-team-id": encryptLinuxSafeStorage("42", "v10", "peanuts") },
      other: { "cursor-access-token": encryptLinuxSafeStorage("wrong-account-token", "v10", "peanuts") },
    } }),
  }));
  return { home, platform: "linux", env: {}, getKeychainPassword: () => { throw new Error("must not ask keyring for basic_text"); } };
}

test("missing route reconnect credentials select only the active account and its team", () => {
  const opts = writeActiveAccount();
  assert.equal(hasGrokBotGatewaySession(opts), false);
  assert.equal(hasGrokBotAppCredentials(opts), true);
  assert.deepEqual(loadGrokBotAppCredentials(opts), { accessToken: "selected-token", accountKey: "selected", teamId: "42" });
});

for (const active of [null, "missing"]) {
  test(`does not restore inactive saved accounts when active is ${active}`, () => {
    const opts = writeActiveAccount(active);
    assert.equal(hasGrokBotAppCredentials(opts), false);
    assert.equal(loadGrokBotAppCredentials(opts), null);
  });
}

function encryptWindowsSafeStorage(clear, key = WINDOWS_KEY) {
  const nonce = Buffer.from("demo-nonce12");
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const body = Buffer.concat([cipher.update(clear, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from("v10"), nonce, body, cipher.getAuthTag()]).toString("base64");
}

// Mirrors Grok Bot 0.70.x on Windows: no gateway-descriptor.json, and the
// active account record carries no selected team.
function writeWindowsActiveAccount(localState = WINDOWS_LOCAL_STATE) {
  const appData = mkdtempSync(join(tmpdir(), "gbot-win-active-"));
  const dir = join(appData, "Grok Bot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "Local State"), JSON.stringify(localState));
  writeFileSync(join(dir, "sand-secrets.json"), JSON.stringify({
    version: 1,
    "cursor-machine-id": encryptWindowsSafeStorage("machine"),
    "cursor-accounts": JSON.stringify({ active: "selected", accounts: {
      selected: {
        "cursor-access-token": encryptWindowsSafeStorage("selected-token"),
        "cursor-account-profile": encryptWindowsSafeStorage("{}"),
        "cursor-refresh-token": encryptWindowsSafeStorage("refresh"),
      },
      other: { "cursor-access-token": encryptWindowsSafeStorage("wrong-account-token") },
    } }),
  }));
  return { platform: "win32", home: "/tmp/unused", appData, unprotectData: unprotectDemoKey };
}

test("Windows: reconnect credentials come from the active account via the DPAPI Safe Storage key", () => {
  const opts = writeWindowsActiveAccount();
  assert.equal(hasGrokBotGatewaySession(opts), false);
  assert.equal(hasGrokBotAppCredentials(opts), true);
  assert.deepEqual(loadGrokBotAppCredentials(opts), { accessToken: "selected-token", accountKey: "selected" });
});

test("Windows: reconnect credentials need the Safe Storage key", () => {
  const opts = writeWindowsActiveAccount({ os_crypt: {} });
  assert.equal(hasGrokBotAppCredentials(opts), true);
  assert.throws(() => loadGrokBotAppCredentials(opts), (error) => {
    assert.equal(error.code, "MISSING_SAFE_STORAGE_KEY");
    return true;
  });
});

test("does not interpret unknown credential store versions", () => {
  const opts = writeActiveAccount("selected", 99);
  assert.equal(hasGrokBotAppCredentials(opts), false);
  assert.throws(() => loadGrokBotAppCredentials(opts), { code: "UNSUPPORTED_CREDENTIALS" });
});

test("reports the running app version from desktop-status.json on every platform", () => {
  const appData = mkdtempSync(join(tmpdir(), "gbot-status-"));
  const dir = join(appData, "Grok Bot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "desktop-status.json"), JSON.stringify({ version: 1, pid: 1, appVersion: "0.70.2", signedIn: true }));
  assert.equal(grokBotAppVersion({ platform: "win32", home: "/tmp/unused", appData }), "0.70.2");

  const home = mkdtempSync(join(tmpdir(), "gbot-status-home-"));
  const linuxDir = join(home, ".config/Grok Bot");
  mkdirSync(linuxDir, { recursive: true });
  writeFileSync(join(linuxDir, "desktop-status.json"), JSON.stringify({ appVersion: "not a version" }));
  assert.equal(grokBotAppVersion({ platform: "linux", home, env: {} }), null);
});

test("detects installed macOS app version instead of a fixed backend version", () => {
  const home = mkdtempSync(join(tmpdir(), "gbot-version-"));
  const dir = join(home, "Applications/Grok Bot.app/Contents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>0.68.1</string></dict></plist>`);
  if (process.platform === "darwin") assert.equal(grokBotAppVersion({ home, platform: "darwin" }), "0.68.1");
  assert.equal(grokBotAppVersion({ home, platform: "linux" }), null);
});

test("inspectGrokBotGatewaySession classifies missing descriptor, unsupported platform, and unsupported version", () => {
  const emptyHome = mkdtempSync(join(tmpdir(), "gbot-missing-"));
  const missing = inspectGrokBotGatewaySession({ platform: "linux", home: emptyHome, env: {} });
  assert.equal(missing.present, false);
  assert.equal(missing.usable, false);
  assert.equal(missing.code, "MISSING_DESCRIPTOR");
  assert.equal(missing.path, grokBotGatewayDescriptorPath(emptyHome, "linux", {}));
  assert.match(missing.hint, /box sleeps|CURSOR_ACCESS_TOKEN/i);

  const unsupportedPlatform = inspectGrokBotGatewaySession({ platform: "freebsd", home: emptyHome, env: {} });
  assert.equal(unsupportedPlatform.present, false);
  assert.equal(unsupportedPlatform.usable, false);
  assert.equal(unsupportedPlatform.code, "UNSUPPORTED_PLATFORM");
  assert.match(unsupportedPlatform.hint, /macOS, Linux, and Windows/i);

  const v5Home = writeWrappedDescriptor({ version: 5, entries: { only: { encrypted: ENCRYPTED_DESCRIPTOR, savedAtMs: 1_790_000_000_000 } } });
  const v5 = inspectGrokBotGatewaySession({ platform: "darwin", home: v5Home, getKeychainPassword: () => "demo-password" });
  assert.equal(v5.present, true);
  assert.equal(v5.usable, false);
  assert.equal(v5.code, "UNSUPPORTED_VERSION");
  assert.equal(v5.version, 5);
  assert.equal(v5.entryCount, 1);
  assert.equal(v5.savedAtMs, 1_790_000_000_000);
  assert.equal(v5.savedAt, new Date(1_790_000_000_000).toISOString());
  assert.match(v5.hint, /Upgrade grok-bot-cli.*version 5/i);
});

test("inspectGrokBotAppCredentials classifies missing, inactive, unsupported, corrupt, and usable credentials without leaking secrets", () => {
  const emptyHome = mkdtempSync(join(tmpdir(), "gbot-creds-empty-"));
  const missing = inspectGrokBotAppCredentials({ platform: "linux", home: emptyHome, env: {} });
  assert.equal(missing.present, false);
  assert.equal(missing.usable, false);
  assert.equal(missing.code, "MISSING_CREDENTIALS_FILE");

  const activeOpts = writeActiveAccount("selected", 1);
  const usable = inspectGrokBotAppCredentials(activeOpts);
  assert.equal(usable.present, true);
  assert.equal(usable.usable, true);
  assert.equal(JSON.stringify(usable).includes("selected-token"), false);
  assert.equal(JSON.stringify(usable).includes("selected"), false);

  const inactive = inspectGrokBotAppCredentials(writeActiveAccount(null, 1));
  assert.equal(inactive.present, true);
  assert.equal(inactive.usable, false);
  assert.equal(inactive.code, "NO_ACTIVE_ACCOUNT");

  const unsupported = inspectGrokBotAppCredentials(writeActiveAccount("selected", 9));
  assert.equal(unsupported.present, true);
  assert.equal(unsupported.usable, false);
  assert.equal(unsupported.code, "UNSUPPORTED_CREDENTIALS");
  assert.equal(unsupported.version, 9);

  const corruptHome = mkdtempSync(join(tmpdir(), "gbot-creds-corrupt-"));
  const dir = join(corruptHome, ".config/Grok Bot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "sand-secrets.json"), "{broken");
  const corrupt = inspectGrokBotAppCredentials({ platform: "linux", home: corruptHome, env: {} });
  assert.equal(corrupt.present, true);
  assert.equal(corrupt.usable, false);
  assert.equal(corrupt.code, "CORRUPT_CREDENTIALS");
});

test("enforces 7-day savedAtMs TTL before touching keychain and respects authorizationRefreshAtMs", () => {
  const nowMs = 1_800_000_000_000;
  const expiredSavedAtMs = nowMs - GATEWAY_DESCRIPTOR_TTL_MS - 1000;
  const expiredHome = writeWrappedDescriptor({
    version: 4,
    entries: {
      primary: { encrypted: ENCRYPTED_DESCRIPTOR, savedAtMs: expiredSavedAtMs },
    },
  });

  assert.throws(
    () => loadGrokBotGatewaySession({
      platform: "darwin",
      home: expiredHome,
      nowMs,
      getKeychainPassword: () => assert.fail("Expired savedAtMs must not touch keychain"),
    }),
    (error) => {
      assert.equal(error.code, "EXPIRED_DESCRIPTOR");
      assert.equal(error.stale, true);
      assert.equal(error.ageMs, GATEWAY_DESCRIPTOR_TTL_MS + 1000);
      return true;
    },
  );

  const inspectedExpired = inspectGrokBotGatewaySession({
    platform: "darwin",
    home: expiredHome,
    nowMs,
    getKeychainPassword: () => assert.fail("Expired savedAtMs must not touch keychain"),
  });
  assert.equal(inspectedExpired.usable, false);
  assert.equal(inspectedExpired.stale, true);
  assert.equal(inspectedExpired.code, "EXPIRED_DESCRIPTOR");
  assert.equal(inspectedExpired.ageMs, GATEWAY_DESCRIPTOR_TTL_MS + 1000);
  assert.match(inspectedExpired.hint, /stale\/expired/i);

  const authExpiredHome = mkdtempSync(join(tmpdir(), "gbot-auth-refresh-"));
  const authRefreshAtMs = nowMs - 5_000;
  const descriptorPath = grokBotGatewayDescriptorPath(authExpiredHome, "linux", {});
  mkdirSync(dirname(descriptorPath), { recursive: true });
  writeFileSync(
    descriptorPath,
    JSON.stringify({
      version: 4,
      entries: {
        primary: {
          savedAtMs: nowMs - 10_000,
          encrypted: encryptLinuxSafeStorage(
            JSON.stringify({
              baseUrl: "https://box.example",
              token: "gw-token",
              authorizationRefreshAtMs: authRefreshAtMs,
            }),
            "v10",
            "peanuts",
          ),
        },
      },
    }),
  );

  const inspectedAuthExpired = inspectGrokBotGatewaySession({
    platform: "linux",
    home: authExpiredHome,
    env: {},
    nowMs,
  });
  assert.equal(inspectedAuthExpired.usable, false);
  assert.equal(inspectedAuthExpired.stale, true);
  assert.equal(inspectedAuthExpired.code, "EXPIRED_DESCRIPTOR");
  assert.equal(inspectedAuthExpired.authorizationRefreshAtMs, authRefreshAtMs);
  assert.equal(inspectedAuthExpired.authorizationRefreshAt, new Date(authRefreshAtMs).toISOString());

  // When nowMs is before authorizationRefreshAtMs, descriptor is usable.
  const validSession = loadGrokBotGatewaySession({
    platform: "linux",
    home: authExpiredHome,
    env: {},
    nowMs: authRefreshAtMs - 1_000,
  });
  assert.equal(validSession.gatewayUrl, "https://box.example");
});

test("multi-account descriptor selects matching entry by active accountScope (accountKey and accountKey:teamId)", () => {
  const nowMs = Date.now();
  const home = mkdtempSync(join(tmpdir(), "gbot-multi-acct-"));
  const dir = join(home, ".config/Grok Bot");
  mkdirSync(dir, { recursive: true });

  const encRoute = (url) => encryptLinuxSafeStorage(JSON.stringify({ baseUrl: url, token: "tok" }), "v10", "peanuts");
  writeFileSync(
    join(dir, "gateway-descriptor.json"),
    JSON.stringify({
      version: 4,
      entries: {
        "acct-a": { encrypted: encRoute("https://a.example"), savedAtMs: nowMs },
        "acct-b": { encrypted: encRoute("https://b.example"), savedAtMs: nowMs },
      },
    }),
  );
  writeFileSync(
    join(dir, "sand-secrets.json"),
    JSON.stringify({
      version: 1,
      "cursor-accounts": JSON.stringify({
        active: "acct-b",
        accounts: {
          "acct-a": { "cursor-access-token": encryptLinuxSafeStorage("tok-a", "v10", "peanuts") },
          "acct-b": { "cursor-access-token": encryptLinuxSafeStorage("tok-b", "v10", "peanuts") },
        },
      }),
    }),
  );

  const matched = loadGrokBotGatewaySession({ platform: "linux", home, env: {}, nowMs });
  assert.equal(matched.gatewayUrl, "https://b.example");

  // Explicit accountScope selects the requested entry.
  const explicit = loadGrokBotGatewaySession({ platform: "linux", home, env: {}, nowMs, accountScope: "acct-a" });
  assert.equal(explicit.gatewayUrl, "https://a.example");

  // Team-scoped entries match active accountKey + decrypted teamId.
  writeFileSync(
    join(dir, "gateway-descriptor.json"),
    JSON.stringify({
      version: 4,
      entries: {
        "acct-b:10": { encrypted: encRoute("https://team10.example"), savedAtMs: nowMs },
        "acct-b:42": { encrypted: encRoute("https://team42.example"), savedAtMs: nowMs },
      },
    }),
  );
  writeFileSync(
    join(dir, "sand-secrets.json"),
    JSON.stringify({
      version: 1,
      "cursor-accounts": JSON.stringify({
        active: "acct-b",
        accounts: {
          "acct-b": {
            "cursor-access-token": encryptLinuxSafeStorage("tok-b", "v10", "peanuts"),
            "cursor-selected-team-id": encryptLinuxSafeStorage("42", "v10", "peanuts"),
          },
        },
      }),
    }),
  );
  const teamMatched = loadGrokBotGatewaySession({ platform: "linux", home, env: {}, nowMs });
  assert.equal(teamMatched.gatewayUrl, "https://team42.example");

  // Unmatched active account fails closed with AMBIGUOUS_ENTRIES (never guesses).
  writeFileSync(
    join(dir, "sand-secrets.json"),
    JSON.stringify({
      version: 1,
      "cursor-accounts": JSON.stringify({
        active: "acct-c",
        accounts: {
          "acct-c": { "cursor-access-token": encryptLinuxSafeStorage("tok-c", "v10", "peanuts") },
        },
      }),
    }),
  );
  assert.throws(
    () => loadGrokBotGatewaySession({ platform: "linux", home, env: {}, nowMs }),
    { code: "AMBIGUOUS_ENTRIES" },
  );
});

test("loadGrokBotAppCredentials reads keychain password once for token and teamId", () => {
  const home = mkdtempSync(join(tmpdir(), "gbot-single-keychain-"));
  const dir = join(home, ".config/Grok Bot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "sand-secrets.json"),
    JSON.stringify({
      version: 1,
      "cursor-accounts": JSON.stringify({
        active: "acct-1",
        accounts: {
          "acct-1": {
            "cursor-access-token": encryptLinuxSafeStorage("v11-token", "v11", "secret-pw"),
            "cursor-selected-team-id": encryptLinuxSafeStorage("77", "v11", "secret-pw"),
          },
        },
      }),
    }),
  );
  let reads = 0;
  const creds = loadGrokBotAppCredentials({
    platform: "linux",
    home,
    env: {},
    getKeychainPassword: () => {
      reads += 1;
      return "secret-pw";
    },
  });
  assert.equal(reads, 1, "must cache keychain password across token and teamId decryptions");
  assert.deepEqual(creds, { accessToken: "v11-token", accountKey: "acct-1", teamId: "77" });
});

test("keychain subprocess calls pass bounded timeout and classify ETIMEDOUT as KEYCHAIN_TIMEOUT", (t) => {
  const home = writeLinuxDescriptor(encryptLinuxSafeStorage(LINUX_DESCRIPTOR, "v11", "keyring-password"));
  const seenTimeouts = [];
  t.mock.method(childProcess, "execFileSync", (_file, _args, options) => {
    seenTimeouts.push(options?.timeout);
    const err = new Error("ETIMEDOUT");
    err.code = "ETIMEDOUT";
    throw err;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const inspected = inspectGrokBotGatewaySession({ platform: "linux", home, env: {} });
  assert.deepEqual(seenTimeouts, [KEYCHAIN_TIMEOUT_MS]);
  assert.equal(inspected.usable, false);
  assert.equal(inspected.code, "KEYCHAIN_TIMEOUT");
  assert.match(inspected.hint, /keyring|CURSOR_ACCESS_TOKEN/i);
});
