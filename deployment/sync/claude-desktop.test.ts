import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./claude-desktop";
import { Directory, SyncError } from "./files";

const TOKEN = "test-admission-token";
const PORT = 10100;
let root: string;
let library: string;
let meta: string;
let payload: Record<string, unknown>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-claude-desktop-"));
  library = join(root, "configLibrary");
  meta = join(library, "_meta.json");
  payload = {
    inferenceProvider: "gateway",
    inferenceCredentialKind: "static",
    inferenceGatewayBaseUrl: "http://hub:10100",
    inferenceGatewayApiKey: "ocx",
    modelDiscoveryEnabled: false,
    inferenceModels: [
      { name: "claude-sonnet-1", labelOverride: "A routed model",
        anthropicFamilyTier: "sonnet", isFamilyDefault: true, supports1m: true },
    ],
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function invoke(apply = true, token = TOKEN): string {
  const output: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line) => output.push(String(line)));
  try {
    run(root, PORT, apply, token, payload);
    return output.join("\n");
  } finally {
    log.mockRestore();
  }
}

function readJson(path: string) {
  return JSON.parse(readFileSync(path, "utf8"));
}

test("models-only sync preserves the existing HTTPS gateway, credential and active profile", () => {
  const syncModels = (apply: boolean) => run(root, PORT, apply, TOKEN, payload, true);
  expect(() => syncModels(true)).toThrow(SyncError);
  expect(existsSync(library)).toBe(false);
  invoke();
  const metadata = readFileSync(meta);
  const file = join(library, readJson(meta).appliedId + ".json");
  const previous = { ...readJson(file), inferenceGatewayBaseUrl: "https://ocx.test:8443",
    inferenceGatewayApiKey: "desktop-protected", inferenceModels: [] };
  writeFileSync(file, JSON.stringify(previous));
  syncModels(false);
  expect(readJson(file)).toEqual(previous);
  syncModels(true);
  expect(readJson(file)).toEqual({ ...previous, inferenceModels: payload.inferenceModels });
  expect(readFileSync(meta)).toEqual(metadata);
});

test("creates and activates the profile with a redacted, write-free preview and rerun", () => {
  const config = join(root, "config.json");
  const original = '{"preferences":{"theme":"dark"}}';
  writeFileSync(config, original);
  const preview = invoke(false);
  expect(readdirSync(root)).toEqual(["config.json"]);
  const applied = invoke();
  const id = readJson(meta).appliedId;
  const profile = join(library, id + ".json");
  expect(readJson(meta).entries).toEqual([{ id, name: "opencodex" }]);
  expect(readJson(profile)).toEqual({
    ...payload,
    inferenceGatewayBaseUrl: "http://127.0.0.1:10100",
    inferenceGatewayApiKey: TOKEN,
  });
  const profileBytes = readFileSync(profile);
  const metaBytes = readFileSync(meta);
  const repeated = invoke() + invoke(false);
  expect(repeated).toContain("configLibrary/_meta.json: unchanged");
  expect(repeated).toContain("configLibrary/<profile-id>.json: unchanged");
  expect(readFileSync(profile)).toEqual(profileBytes);
  expect(readFileSync(meta)).toEqual(metaBytes);
  expect(readdirSync(library).sort()).toEqual([id + ".json", "_meta.json"].sort());
  expect(preview).toContain("Claude Desktop sync (dry-run)");
  expect(preview).toContain("create and activate OpenCodex profile");
  expect(preview).toContain("configLibrary/<profile-id>.json: create");
  expect(preview).toContain("Published origin: http://127.0.0.1:10100");
  expect(preview).toContain("Configured model count: 1");
  for (const privateValue of [TOKEN, "http://hub:10100", "A routed model", id]) {
    expect(preview + applied + repeated).not.toContain(privateValue);
  }
  expect(payload.inferenceGatewayApiKey).toBe("ocx");
  expect(readFileSync(config, "utf8")).toBe(original);
});

test("merges and reactivates the existing profile with one backup per changed file", () => {
  mkdirSync(library);
  const entries = [{ id: "foreign", name: "Other" }, { id: "owned", name: "opencodex", extra: 1 }];
  const originalMeta = { appliedId: "foreign", entries, version: 3 };
  const foreign = join(library, "foreign.json");
  const profile = join(library, "owned.json");
  const originalProfile = '{"foreignSetting":false,"foreignInteger":9223372036854775807,"inferenceModels":[]}';
  const profileBackup = join(library, ".opencodex-sync-owned.json.bak");
  writeFileSync(meta, JSON.stringify(originalMeta));
  writeFileSync(foreign, '{"untouched":true}');
  writeFileSync(profile, originalProfile);

  expect(invoke()).toContain("activate existing OpenCodex profile");
  expect(readJson(meta)).toEqual({ ...originalMeta, appliedId: "owned" });
  expect(readFileSync(foreign, "utf8")).toBe('{"untouched":true}');
  expect(readJson(profile).foreignSetting).toBe(false);
  expect(readFileSync(profile, "utf8")).toContain("9223372036854775807");
  expect(readFileSync(profileBackup, "utf8")).toBe(originalProfile);
  expect(readJson(join(library, ".opencodex-sync-_meta.json.bak"))).toEqual(originalMeta);

  const old = readFileSync(profile);
  delete payload.inferenceModels;
  payload.modelDiscoveryEnabled = true;
  invoke(true, "rotated-token");
  expect(readFileSync(profileBackup)).toEqual(old);
  expect(readJson(profile)).not.toHaveProperty("inferenceModels");
  expect(readdirSync(library).filter((name) => name.endsWith(".bak"))).toHaveLength(2);
  expect(readdirSync(library).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

// The writer closes a reopened directory on each verification. Inject the
// fault only once the first target is visible, so rollback has work to undo.
function afterProfilePublished(action: () => void) {
  const close = Directory.prototype.close;
  return spyOn(Directory.prototype, "close").mockImplementation(function (this: Directory) {
    close.call(this);
    if (readdirSync(library).some((name) => name.endsWith(".json") && name !== "_meta.json")) {
      action();
    }
  });
}

test("a failure before metadata publication rolls back the new profile", () => {
  mkdirSync(library);
  const original = '{"entries":[]}';
  writeFileSync(meta, original);
  let injected = false;
  const close = afterProfilePublished(() => {
    if (injected) return;
    injected = true;
    throw Object.assign(new Error(TOKEN), { code: "EACCES" });
  });
  try {
    expect(() => invoke()).toThrow(SyncError);

  } finally {
    close.mockRestore();
  }
  expect(injected).toBe(true);
  expect(readdirSync(library).filter((name) => name.endsWith(".json"))).toEqual(["_meta.json"]);
  expect(readFileSync(meta, "utf8")).toBe(original);
  expect(readdirSync(library).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

test("a library swap cannot redirect publication or rollback", () => {
  mkdirSync(library);
  const moved = join(root, "renamed-library");
  const destination = join(root, "unrelated");
  const sentinel = join(destination, "_meta.json");
  mkdirSync(destination);
  writeFileSync(sentinel, '{"unrelated":true}');
  const close = afterProfilePublished(() => {
    renameSync(library, moved);
    symlinkSync(destination, library, "dir");
  });
  try {
    expect(() => invoke()).toThrow(SyncError);
  } finally {
    close.mockRestore();
  }
  expect(readdirSync(moved)).toEqual([]);
  expect(readdirSync(destination)).toEqual(["_meta.json"]);
  expect(readFileSync(sentinel, "utf8")).toBe('{"unrelated":true}');
  expect(() => invoke(false)).toThrow(SyncError);
});

test("invalid tokens and unsafe metadata leave host files alone", () => {
  for (const token of ["", "ocx", "opencodex-loopback", "line\nbreak"]) {
    expect(() => invoke(true, token)).toThrow(SyncError);
  }
  expect(existsSync(library)).toBe(false);
  mkdirSync(library);
  for (const raw of ['{"entries":[{"name":"opencodex","id":"../escape"}]}', '{"entries":[],"entries":[]}']) {
    writeFileSync(meta, raw);
    expect(() => invoke()).toThrow(SyncError);
    expect(readFileSync(meta, "utf8")).toBe(raw);
    expect(readdirSync(library)).toEqual(["_meta.json"]);
  }
});
