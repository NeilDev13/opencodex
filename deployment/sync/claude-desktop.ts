import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Directory, publish, SyncError, type Change } from "./files";
import { isObject, parseStrictJson } from "./json";

const LIMIT = 4 * 1024 * 1024;
const META = "_meta.json";
const OWNED = new Set([
  "inferenceProvider", "inferenceCredentialKind", "inferenceGatewayBaseUrl",
  "inferenceGatewayApiKey", "modelDiscoveryEnabled", "inferenceModels",
]);

function gatewayProfile(port: number, token: string, payload: Record<string, unknown>) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SyncError("The published port must be an integer from 1 through 65535.");
  }
  if (typeof token !== "string" || !token || /[^!-~]/.test(token)
      || token === "ocx" || token === "opencodex-loopback") {
    throw new SyncError("A data-plane admission token is required.");
  }
  if (!isObject(payload) || Object.keys(payload).some((key) => !OWNED.has(key))
      || payload.inferenceProvider !== "gateway" || payload.inferenceCredentialKind !== "static"
      || typeof payload.modelDiscoveryEnabled !== "boolean") {
    throw new SyncError("Expected a hub-generated Claude Desktop gateway profile.");
  }
  const models = payload.inferenceModels;
  if (Object.hasOwn(payload, "inferenceModels")) {
    if (!Array.isArray(models)) throw new SyncError("Invalid generated model list.");
    const seen = new Set<string>();
    for (const row of models) {
      const name = isObject(row) ? row.name : undefined;
      const label = isObject(row) ? row.labelOverride : undefined;
      if (typeof name !== "string" || !/^claude-[a-z0-9-]+(?![\s\S])/.test(name)
          || seen.has(name) || typeof label !== "string" || label.length > 80 || /[\[\]]/.test(label)
          || !["opus", "fable", "sonnet", "haiku"].includes(row.anthropicFamilyTier)) {
        throw new SyncError("Invalid generated model row.");
      }
      seen.add(name);
    }
  } else if (!payload.modelDiscoveryEnabled) {
    throw new SyncError("A static gateway profile requires its generated model list.");
  }

  return {
    ...payload,
    inferenceGatewayBaseUrl: "http://127.0.0.1:" + port,
    inferenceGatewayApiKey: token,
  };
}

function readObject(raw: Buffer | null, fallback: Record<string, unknown>) {
  const value = raw === null ? fallback : parseStrictJson(raw);
  if (!isObject(value)) throw new SyncError("Expected a Claude Desktop JSON object.");
  return value;
}

function json(value: unknown, sorted: boolean): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "number" && !Number.isFinite(item)) throw new TypeError("Invalid JSON number.");
    if (sorted && isObject(item)) {
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
    }
    return item;
  }, sorted ? undefined : 2);
}

function verifyLibrary(path: string, library: Directory): void {
  try {
    const current = new Directory(path);
    try {
      const expected = statSync(library.path, { bigint: true });
      const actual = statSync(current.path, { bigint: true });
      if (expected.dev === actual.dev && expected.ino === actual.ino) return;
    } finally {
      current.close();
    }
  } catch {
    throw new SyncError("Claude Desktop configLibrary moved during sync.");
  }
  throw new SyncError("Claude Desktop configLibrary moved during sync.");
}

function openLibrary(path: string, apply: boolean): Directory | null {
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
    if (!apply) return null;
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return new Directory(path);
}

function sync(path: string, library: Directory | null, apply: boolean, gateway: ReturnType<typeof gatewayProfile>, modelsOnly: boolean) {
  const oldMeta = library?.read(META, LIMIT) ?? null;
  const meta = readObject(oldMeta, { entries: [] });
  if (!Array.isArray(meta.entries)) throw new SyncError("Claude Desktop metadata requires an entries array.");
  const entries: unknown[] = meta.entries;
  const owned = entries.filter(isObject).filter((row) => row.name === "opencodex");
  const entry = owned.find((row) => row.id === meta.appliedId) ?? owned[0];
  const profileId = entry === undefined ? randomUUID() : entry.id;
  if (typeof profileId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}(?![\s\S])/.test(profileId)) {
    throw new SyncError("Unsafe OpenCodex profile ID.");
  }
  if (entries.some((row) => isObject(row) && row !== entry && typeof row.id === "string"
      && row.id.toLowerCase() === profileId.toLowerCase())) {
    throw new SyncError("OpenCodex profile ID conflicts with another entry.");
  }

  const profileName = profileId + ".json";
  const oldProfile = library?.read(profileName, LIMIT) ?? null;
  if (!entry && oldProfile !== null) throw new SyncError("New OpenCodex profile ID conflicts with an existing file.");
  const profile = readObject(oldProfile, {});
  const models = (gateway as Record<string, unknown>).inferenceModels;
  if (modelsOnly && (!entry || meta.appliedId !== profileId || profile.inferenceProvider !== "gateway" || !Array.isArray(models))) {
    throw new SyncError("Models-only sync requires an active OpenCodex gateway profile and a hub model list.");
  }
  const newProfile = modelsOnly ? { ...profile, inferenceModels: models } : {
    ...Object.fromEntries(Object.entries(profile).filter(([key]) => !OWNED.has(key))),
    ...gateway,
  };
  const newMeta = { ...meta, appliedId: profileId, entries: entry ? entries : [...entries, { id: profileId, name: "opencodex" }] };
  const snapshots = [
    { name: profileName, before: oldProfile, previous: profile, next: newProfile, display: "configLibrary/<profile-id>.json" },
    { name: META, before: oldMeta, previous: meta, next: newMeta, display: "configLibrary/_meta.json" },
  ];
  const changes: Change[] = [];
  for (const { name, before, previous, next } of snapshots) {
    if (json(previous, true) === json(next, true)) continue;
    const after = Buffer.from(json(next, false).replace(/[^\x00-\x7f]/g, (char) =>
      "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")) + "\n");
    if (after.length > LIMIT) throw new SyncError("Claude Desktop output exceeds the size limit.");
    changes.push({ name, before, after, limit: LIMIT });
  }

  const changedNames = new Set(changes.map(({ name }) => name));
  if (library !== null) {
    if (apply && changes.length) {
      publish(library, changes, () => {
        verifyLibrary(path, library);
        for (const { name, before } of snapshots) {
          if (changedNames.has(name)) continue;
          const current = library.read(name, LIMIT);
          if (before === null ? current !== null : current === null || !before.equals(current)) {
            throw new SyncError("Claude Desktop library changed during sync. Close Claude Desktop and retry.");
          }
        }
      });
    } else {
      verifyLibrary(path, library);
    }
  }

  console.log("Claude Desktop sync (" + (apply ? "apply" : "dry-run") + ")");
  console.log(modelsOnly ? "  Models only: preserve gateway settings" : "  Published origin: " + gateway.inferenceGatewayBaseUrl);
  if (modelsOnly && Array.isArray(models)) {
    for (const row of models) console.log("  " + row.name + " -> " + row.anthropicFamilyTier + (row.isFamilyDefault === true ? " (default)" : ""));
  }
  console.log("  Configured model count: " + (Array.isArray(models) ? models.length : "discovery only"));
  const activation = !entry ? "create and activate OpenCodex profile"
    : meta.appliedId !== profileId ? "activate existing OpenCodex profile" : "keep OpenCodex profile active";
  console.log("  Profile activation: " + activation);
  for (const { name, before, display } of snapshots) {
    const action = changedNames.has(name) ? (before === null ? "create" : "update") : "unchanged";
    console.log("  " + display + ": " + action);
  }
}

export function run(
  host: string, port: number, apply: boolean, token: string, payload: Record<string, unknown>, modelsOnly = false,
): void {
  try {
    const gateway = gatewayProfile(port, token, payload);
    const root = new Directory(host);
    try {
      if (apply) root.lock();
      const path = join(root.path, "configLibrary");
      const library = openLibrary(path, apply && !modelsOnly);
      try {
        sync(path, library, apply, gateway, modelsOnly);
      } finally {
        library?.close();
      }
    } finally {
      root.close();
    }
  } catch (error) {
    if (error instanceof SyncError) throw error;
    if (error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError) {
      throw new SyncError("Invalid Claude Desktop JSON data.");
    }
    throw new SyncError("Claude Desktop filesystem operation failed.");
  }
}
