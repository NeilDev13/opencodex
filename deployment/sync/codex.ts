import { statSync } from "node:fs";
import { Directory, publish, SyncError, type Change } from "./files";
import { mergeConfig, parseSourceToml } from "./toml";
import { isObject, parseStrictJson } from "./json";

const CONFIG = "config.toml";
const CATALOG = "opencodex-catalog.json";
const CONFIG_LIMIT = 2 * 1024 * 1024;
const CATALOG_LIMIT = 256 * 1024 * 1024;
const ROOT_URLS = ["openai_base_url", "experimental_realtime_ws_base_url"];
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const MODEL_SLUG = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}(?![\s\S])/;
const CREDENTIAL_VALUE = /\b(?:sk-[A-Za-z0-9_-]{8,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}|AIza[A-Za-z0-9_-]{35}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|Bearer\s+[A-Za-z0-9._~-]{16,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;
const SERVICE_TOKEN = /^[0-9a-f]{64}(?![\s\S])/i;
const CREDENTIAL_KEYS = new Set([
  "accesstoken", "admintoken", "apikey", "apiauthtoken", "authorization", "authtoken",
  "clientsecret", "cookie", "experimentalbearertoken", "idtoken", "password",
  "privatekey", "refreshtoken", "secretkey",
]);

function table(value: unknown): Record<string, unknown> | undefined {
  if (isObject(value)) {
    return value;
  }
}

function parseSource(data: Buffer): Readonly<Record<string, unknown>> {
  try {
    return parseSourceToml(data);
  } catch {
    throw new SyncError("Stack config is invalid UTF-8 TOML.");
  }
}

function catalogName(binding: unknown): string {
  if (typeof binding !== "string") {
    throw new SyncError("Stack model_catalog_json must identify a catalog file in /stack.");
  }
  const name = binding.replace(/^\/(?:home\/bun\/\.codex|stack)\//, "");
  if (!/^[a-z0-9_-]*catalog[a-z0-9_.-]*\.json(?![\s\S])/i.test(name)) {
    throw new SyncError("Stage the source as a sibling *catalog*.json file in /stack and update its binding.");
  }
  return name;
}

function credentialLike(value: string): boolean {
  return CREDENTIAL_VALUE.test(value) || SERVICE_TOKEN.test(value);
}

function checkCatalogCredentials(value: unknown): void {
  if (typeof value === "string") {
    if (credentialLike(value)) throw new SyncError("Stack catalog contains credential-like data.");
  } else if (Array.isArray(value)) {
    for (const child of value) checkCatalogCredentials(child);
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      const populated = Array.isArray(child) ? child.length > 0
        : isObject(child) ? Object.keys(child).length > 0 : Boolean(child);
      if (CREDENTIAL_KEYS.has(normalized) && populated) {
        throw new SyncError("Stack catalog contains credential-like data.");
      }
      checkCatalogCredentials(key);
      checkCatalogCredentials(child);
    }
  }
}

function catalogSlugs(data: Buffer): Set<string> {
  try {
    if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) throw new Error();
    const document = parseStrictJson(data);
    const models = table(document)?.models;
    if (!Array.isArray(models) || models.length < 1 || models.length > 2000) throw new Error();

    const slugs = new Set<string>();
    for (const row of models) {
      const entry = table(row);
      const slug = entry?.slug;
      if (typeof slug !== "string" || !slug || slug !== slug.trim()
          || /[\x00-\x1f\x7f]|[\ud800-\udfff]/u.test(slug)
          || Buffer.byteLength(slug) > 512 || slugs.has(slug)) {
        throw new Error();
      }
      const modalities = entry?.input_modalities;
      if (modalities !== undefined && (!Array.isArray(modalities) || !modalities.length
          || modalities.some(value => value !== "text" && value !== "image" && value !== "audio"))) {
        throw new Error();
      }
      slugs.add(slug);
    }
    checkCatalogCredentials(document);
    return slugs;
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError("Stack catalog must contain valid JSON with a nonempty roster and unique model slugs.");
  }
}

function usableRoute(url: unknown): boolean {
  if (typeof url !== "string") return false;
  // Check the raw path before URL normalizes dot segments or backslashes.
  if (!/^https?:\/\/[^@/?#\\\s]+\/v1[?#]?(?![\s\S])/i.test(url)) return false;
  try {
    return Boolean(new URL(url).hostname);
  } catch {
    return false;
  }
}

function routeSettings(source: Readonly<Record<string, unknown>>, port: number, slugs: Set<string> | null) {
  const providerValue = table(source.model_providers)?.opencodex;
  const provider = providerValue === undefined ? {} : table(providerValue);
  if (!provider) throw new SyncError("Stack OpenCodex provider must be a TOML table.");

  const selected = source.model_provider ?? "openai";
  const url = selected === "opencodex" ? provider.base_url : source.openai_base_url;
  if ((selected !== "openai" && selected !== "opencodex") || !usableRoute(url)) {
    throw new SyncError("Stack config has no usable OpenCodex route. Generate it with ocx sync in the stack home.");
  }
  if (selected === "opencodex" && provider.wire_api !== "responses") {
    throw new SyncError("Stack OpenCodex provider must use the Responses API.");
  }

  const endpoint = `http://127.0.0.1:${port}/v1`;
  const root: Record<string, unknown> = { model_provider: "opencodex" };
  if (slugs !== null) root.model_catalog_json = CATALOG;
  for (const key of ROOT_URLS) {
    if (Object.hasOwn(source, key)) root[key] = endpoint;
  }
  const model = source.model;
  if (typeof model === "string" && MODEL_SLUG.test(model)
      && (slugs === null || slugs.has(model)) && !credentialLike(model)) {
    root.model = model;
  }
  const effort = source.model_reasoning_effort;
  if (typeof effort === "string" && EFFORTS.includes(effort)) root.model_reasoning_effort = effort;

  const fields: Record<string, unknown> = {
    name: "OpenCodex",
    base_url: endpoint,
    wire_api: "responses",
    requires_openai_auth: provider.requires_openai_auth !== false,
    env_key: "OPENCODEX_API_AUTH_TOKEN",
    supports_websockets: provider.supports_websockets === true,
    "capabilities.cyber_access_programs": table(provider.capabilities)?.cyber_access_programs !== false,
  };
  return { root, fields };
}

function sameBytes(left: Buffer | null, right: Buffer | null): boolean {
  return left === null || right === null ? left === right : left.equals(right);
}

function syncHomes(stack: Directory, host: Directory, port: number, apply: boolean): void {
  const stackStat = statSync(stack.path, { bigint: true });
  const hostStat = statSync(host.path, { bigint: true });
  if (stackStat.dev === hostStat.dev && stackStat.ino === hostStat.ino) {
    throw new SyncError("Stack and host must be separate Codex homes.");
  }
  if (apply) host.lock();

  const sourceConfig = stack.read(CONFIG, CONFIG_LIMIT);
  if (sourceConfig === null) {
    throw new SyncError("Missing /stack/config.toml. Run ocx sync against the shared Codex home, then rerun this tool.");
  }
  const source = parseSource(sourceConfig);
  const hasBinding = Object.hasOwn(source, "model_catalog_json");
  const sourceName = catalogName(hasBinding ? source.model_catalog_json : CATALOG);
  const catalog = stack.read(sourceName, CATALOG_LIMIT);
  if (catalog === null && hasBinding) {
    throw new SyncError("Stack catalog is missing. Generate or import it in the shared Codex home and retry.");
  }

  const slugs = catalog === null ? null : catalogSlugs(catalog);
  const { root, fields } = routeSettings(source, port, slugs);
  const original = host.read(CONFIG, CONFIG_LIMIT);
  const { output, changed } = mergeConfig(original, root, fields);
  if (output.length > CONFIG_LIMIT) throw new SyncError("Merged config exceeds the sync size limit.");

  const changes: Change[] = [];
  const oldCatalog = catalog === null ? null : host.read(CATALOG, CATALOG_LIMIT);
  const catalogUnchanged = sameBytes(oldCatalog, catalog);
  if (catalog !== null && !catalogUnchanged) {
    changes.push({ name: CATALOG, before: oldCatalog, after: catalog, limit: CATALOG_LIMIT });
  }
  if (changed.length) changes.push({ name: CONFIG, before: original, after: output, limit: CONFIG_LIMIT });

  if (apply && changes.length) {
    publish(host, changes, () => {
      if (!sameBytes(stack.read(CONFIG, CONFIG_LIMIT), sourceConfig)
          || !sameBytes(stack.read(sourceName, CATALOG_LIMIT), catalog)) {
        throw new SyncError("Stack changed during sync. Retry after its catalog and config are stable.");
      }
      if ((!changed.length && !sameBytes(host.read(CONFIG, CONFIG_LIMIT), original))
          || (catalog !== null && catalogUnchanged && !sameBytes(host.read(CATALOG, CATALOG_LIMIT), oldCatalog))) {
        throw new SyncError("Host changed during sync. Close Codex and retry.");
      }
    });
  }

  console.log(`Mode: ${apply ? "apply" : "dry-run"}`);
  console.log(changed.length ? "Routing keys:" : "Routing keys: unchanged");
  const prefix = "model_providers.opencodex.";
  for (const key of changed) {
    const values = key.startsWith(prefix) ? fields : root;
    const field = key.startsWith(prefix) ? key.slice(prefix.length) : key;
    if (Object.hasOwn(values, field)) console.log(`  ${key} = ${JSON.stringify(values[field])}`);
  }
  if (catalog === null) {
    console.log("Catalog: source has no catalog. Syncing the route only.");
  } else {
    const action = catalogUnchanged ? "unchanged" : oldCatalog === null ? "create" : "replace";
    console.log(`Catalog: ${action}, ${slugs?.size} models, ${catalog.length} bytes`);
  }
}

export function syncCodex(stackPath: string, hostPath: string, port: number, apply: boolean): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SyncError("OPENCODEX_PORT must be an integer from 1 through 65535.");
  }
  try {
    const stack = new Directory(stackPath);
    try {
      const host = new Directory(hostPath);
      try {
        syncHomes(stack, host, port, apply);
      } finally {
        host.close();
      }
    } finally {
      stack.close();
    }
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError("Sync operation refused. Check mount permissions, file types, and open handles.");
  }
}
