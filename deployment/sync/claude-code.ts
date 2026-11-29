import { Directory, publish, SyncError } from "./files";
import { isObject, parseStrictJson } from "./json";

const SETTINGS = "settings.json";
const LIMIT = 2 * 1024 * 1024;
const ALLOWED = new Set([
  "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME", "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
  "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME", "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
  "CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL_FORCE",
  "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY", "CLAUDE_CODE_ALWAYS_ENABLE_EFFORT",
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS", "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "ENABLE_TOOL_SEARCH", "DISABLE_COMPACT",
]);

function readSettings(raw: Buffer | null): Record<string, unknown> {
  let document: unknown;
  try {
    document = raw === null ? {} : parseStrictJson(raw);
  } catch {
    throw new SyncError("Host Claude settings are invalid JSON.");
  }
  if (!isObject(document)) throw new SyncError("Host Claude settings must be a JSON object.");
  if (Object.hasOwn(document, "env") && !isObject(document.env)) {
    throw new SyncError("Host Claude settings env must be a JSON object.");
  }
  return document;
}

export function run(
  host: string, port: number, apply: boolean, token: string, payload: Record<string, unknown>,
): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SyncError("Claude sync port must be an integer from 1 through 65535.");
  }
  if (typeof token !== "string" || !token || /[\0\r\n]/.test(token)) {
    throw new SyncError("Hub admission token is invalid.");
  }

  const directory = new Directory(host);
  try {
    if (apply) directory.lock();
    const before = directory.read(SETTINGS, LIMIT);
    if (!isObject(payload)) throw new SyncError("Generated Claude environment must be an object.");
    const document = readSettings(before);
    const oldEnv = document.env as Record<string, unknown> | undefined ?? {};
    const env = { ...oldEnv };
    for (const [key, value] of Object.entries(payload)) {
      if (ALLOWED.has(key) && typeof value === "string" && !value.includes("\0")) env[key] = value;
    }
    delete env.ANTHROPIC_API_KEY;
    delete env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST;
    const origin = "http://127.0.0.1:" + port;
    env.ANTHROPIC_BASE_URL = origin;
    env.ANTHROPIC_AUTH_TOKEN = token;

    const changed = Object.keys(env).filter((key) => !Object.hasOwn(oldEnv, key) || env[key] !== oldEnv[key]).sort();
    const removed = Object.keys(oldEnv).filter((key) => !Object.hasOwn(env, key)).sort();
    if (!changed.length && !removed.length) {
      console.log("Claude settings: unchanged");
      return;
    }

    const after = Buffer.from(JSON.stringify({ ...document, env }, null, 2) + "\n");
    if (after.length > LIMIT) throw new SyncError("Merged Claude settings exceed the size limit.");
    console.log("Mode: " + (apply ? "apply" : "dry-run"));
    console.log("Loopback origin: " + origin);
    console.log("Changed setting keys: " + (changed.join(", ") || "none"));
    console.log("Removed setting keys: " + (removed.join(", ") || "none"));
    if (apply) publish(directory, [{ name: SETTINGS, before, after, limit: LIMIT }]);
  } finally {
    directory.close();
  }
}
