import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncCodex } from "./codex";
import { SyncError } from "./files";

const CONFIG = "config.toml";
const CATALOG = "opencodex-catalog.json";
const GENERATED = "generated-catalog.json";
const CONFIG_BACKUP = ".opencodex-sync-config.toml.bak";
const CATALOG_BACKUP = ".opencodex-sync-opencodex-catalog.json.bak";
const MODEL = "openrouter/vendor.model:free";
const PROVIDER_CONFIG = `model = "${MODEL}"
model_reasoning_effort = "xhigh"
model_provider = "opencodex"
model_catalog_json = "/home/bun/.codex/generated-catalog.json"
experimental_realtime_ws_base_url = "http://hub:10100/v1"
openai_api_key = "source-root-secret"
unrelated_integer = 9223372036854775807

[model_providers.opencodex]
name = "source-name"
base_url = "http://hub:10100/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = true
capabilities = { cyber_access_programs = true, unknown = "source-capability-secret" }
env_key = "WRONG_TOKEN_ENV"
experimental_bearer_token = "source-provider-secret"
http_headers = { Authorization = "source-header-secret" }

[profiles.other]
model = "source-profile-model"
`;
const NATIVE_CONFIG = 'openai_base_url = "http://hub:10100/v1"\n';
const HOST_CONFIG = `# keep this comment
model = "host-model"
model_reasoning_effort = "medium"
openai_api_key = "host-secret"

[model_providers.opencodex]
supports_websockets = true
capabilities = { cyber_access_programs = false, host_capability = true }

[profiles.local]
model = "local-model"
`;
const ROSTER = Buffer.from(JSON.stringify({
  models: [{ slug: MODEL, input_modalities: ["text", "image"] }],
}));

let temporary: string;
let stack: string;
let host: string;

beforeEach(() => {
  temporary = mkdtempSync(join(tmpdir(), "opencodex-sync-"));
  stack = join(temporary, "stack");
  host = join(temporary, "host");
  mkdirSync(stack);
  mkdirSync(host);
  writeFileSync(join(stack, CATALOG), ROSTER);
  writeFileSync(join(stack, GENERATED), ROSTER);
  writeFileSync(join(host, CONFIG), HOST_CONFIG);
});

afterEach(() => rmSync(temporary, { recursive: true, force: true }));

function runSync(config: string, apply = false): string {
  writeFileSync(join(stack, CONFIG), config);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    syncCodex(stack, host, 12345, apply);
    return log.mock.calls.map(args => args.join(" ")).join("\n");
  } finally {
    log.mockRestore();
  }
}

function hostBytes(name: string): Buffer {
  return readFileSync(join(host, name));
}

type HostConfig = Record<string, unknown> & {
  model_providers: {
    opencodex: {
      name: string;
      base_url: string;
      wire_api: string;
      requires_openai_auth: boolean;
      env_key: string;
      supports_websockets: boolean;
      capabilities: Record<string, unknown>;
    };
  };
};

function hostConfig(): HostConfig {
  return Bun.TOML.parse(new TextDecoder().decode(hostBytes(CONFIG))) as HostConfig;
}

test("previews, applies, and repeats the provider route", () => {
  const oldCatalog = Buffer.from('{"models":[{"slug":"old"}]}');
  writeFileSync(join(host, CATALOG), oldCatalog);
  const preview = runSync(PROVIDER_CONFIG);
  expect(preview).toContain(`model = "${MODEL}"`);
  expect(preview).toContain('model_reasoning_effort = "xhigh"');
  expect(preview).toContain('base_url = "http://127.0.0.1:12345/v1"');
  expect(runSync(PROVIDER_CONFIG.replace("supports_websockets = true", "supports_websockets = false")))
    .toContain("supports_websockets = false");
  expect(preview).toContain("capabilities.cyber_access_programs = true");
  for (const value of ["secret", "host-model", "WRONG_TOKEN_ENV"]) {
    expect(preview).not.toContain(value);
  }
  expect(hostBytes(CONFIG)).toEqual(Buffer.from(HOST_CONFIG));
  expect(hostBytes(CATALOG)).toEqual(oldCatalog);
  expect(readdirSync(host)).toHaveLength(2);

  runSync(PROVIDER_CONFIG, true);
  const config = hostConfig();
  const provider = config.model_providers.opencodex;
  expect(provider).toEqual({
    name: "OpenCodex",
    base_url: "http://127.0.0.1:12345/v1",
    wire_api: "responses",
    requires_openai_auth: false,
    env_key: "OPENCODEX_API_AUTH_TOKEN",
    supports_websockets: true,
    capabilities: { cyber_access_programs: true, host_capability: true },
  });
  expect(config.model_catalog_json).toBe(CATALOG);
  expect(config.model).toBe(MODEL);
  expect(config.model_reasoning_effort).toBe("xhigh");
  expect(config.experimental_realtime_ws_base_url).toBe(provider.base_url);
  expect(config.openai_api_key).toBe("host-secret");
  expect(config).not.toHaveProperty("unrelated_integer");
  expect(config.profiles).toEqual({ local: { model: "local-model" } });
  const installed = hostBytes(CONFIG);
  expect(installed.toString()).toContain("# keep this comment");
  expect(hostBytes(CATALOG)).toEqual(ROSTER);
  expect(hostBytes(CATALOG_BACKUP)).toEqual(oldCatalog);
  expect(runSync(PROVIDER_CONFIG, true)).toContain("Routing keys: unchanged");
  expect(hostBytes(CONFIG)).toEqual(installed);
  expect(hostBytes(CONFIG_BACKUP)).toEqual(Buffer.from(HOST_CONFIG));
});

test("syncs the native route with missing or unsafe model defaults", () => {
  for (const defaults of [
    "",
    'model = "sk-exampleFakeKey"\nmodel_reasoning_effort = "invalid"\n',
    'model = "unknown-model"\nmodel_reasoning_effort = true\n',
  ]) {
    const output = runSync(NATIVE_CONFIG + defaults, true);
    const config = hostConfig();
    expect(output).not.toContain("sk-exampleFakeKey");
    expect(config.model).toBe("host-model");
    expect(config.model_reasoning_effort).toBe("medium");
    const provider = config.model_providers.opencodex;
    expect(config.openai_base_url).toBe(provider.base_url);
    expect(provider.requires_openai_auth).toBe(true);
    expect(provider.supports_websockets).toBe(false);
    expect(provider.capabilities.cyber_access_programs).toBe(true);
  }
});

test("preserves BOM, CRLF, and unrelated inline capabilities", () => {
  writeFileSync(join(host, CONFIG), '\ufeffmodel_providers = { opencodex = { capabilities = { extra = true } } }\r\n');
  runSync(PROVIDER_CONFIG, true);
  const installed = hostBytes(CONFIG);
  expect(installed.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  expect(installed.toString().replaceAll("\r\n", "")).not.toContain("\n");
  expect(hostConfig().model_providers.opencodex.capabilities)
    .toEqual({ extra: true, cyber_access_programs: true });
});

test("copies extended effort and an explicitly disabled capability", () => {
  const source = PROVIDER_CONFIG.replace('"xhigh"', '"max"')
    .replace("cyber_access_programs = true", "cyber_access_programs = false");
  expect(runSync(source, true)).toContain('model_reasoning_effort = "max"');
  const config = hostConfig();
  expect(config.model_reasoning_effort).toBe("max");
  expect(config.model_providers.opencodex.capabilities.cyber_access_programs).toBe(false);
});

test("syncs only the route from a fresh stack without a catalog", () => {
  unlinkSync(join(stack, CATALOG));
  unlinkSync(join(stack, GENERATED));
  unlinkSync(join(host, CONFIG));
  const source = `model_provider = "opencodex"

[model_providers.opencodex]
base_url = "http://hub:10100/v1"
wire_api = "responses"
requires_openai_auth = true
capabilities = { cyber_access_programs = true }
`;
  expect(runSync(source)).toContain("source has no catalog");
  expect(readdirSync(host)).toEqual([]);
  expect(runSync(source, true)).toContain("source has no catalog");
  expect(readdirSync(host)).toEqual([CONFIG]);
  const installed = hostConfig();
  expect(installed.model_provider).toBe("opencodex");
  expect(installed.model_providers.opencodex.base_url).toBe("http://127.0.0.1:12345/v1");
  expect(installed).not.toHaveProperty("model_catalog_json");
  expect(installed).not.toHaveProperty("model");

  writeFileSync(join(host, CONFIG), 'model_catalog_json = "my-pinned-catalog.json"\n' + HOST_CONFIG);
  writeFileSync(join(host, CATALOG), "existing catalog bytes");
  expect(runSync(source, true)).not.toContain("my-pinned-catalog.json");
  expect(hostConfig().model_catalog_json).toBe("my-pinned-catalog.json");
  expect(hostConfig().model).toBe("host-model");
  expect(hostBytes(CATALOG)).toEqual(Buffer.from("existing catalog bytes"));
  expect(readdirSync(host)).not.toContain(CATALOG_BACKUP);

  expect(runSync('model = "gpt-5.6"\n' + source, true)).toContain('model = "gpt-5.6"');
  expect(hostConfig().model).toBe("gpt-5.6");
  for (const unsafe of ["sk-fixtureSecret", "a".repeat(64), "https://example.invalid/?key=secret"]) {
    expect(runSync(`model = "${unsafe}"\n` + source, true)).not.toContain(unsafe);
    expect(hostConfig().model).toBe("gpt-5.6");
  }
});

test("refuses a missing explicit catalog even when the legacy catalog exists", () => {
  const source = NATIVE_CONFIG + 'model_catalog_json = "missing-catalog.json"\n';
  expect(() => runSync(source, true)).toThrow("Stack catalog is missing");
  expect(hostBytes(CONFIG)).toEqual(Buffer.from(HOST_CONFIG));
  expect(readdirSync(host)).not.toContain(CATALOG);
});

test("refuses catalog credentials, invalid JSON rosters, and path escapes", () => {
  for (const raw of [
    '{"models":[{"slug":"safe","metadata":{"api_key":"fixture-secret"}}]}',
    '{"models":[{"slug":"safe","description":"Bearer abcdef0123456789"}]}',
    '{"models":[{"slug":"safe","api_key":"fixture-secret","api_key":""}]}',
    '{"models":[{"slug":"safe","api_key":"fixture-secret","api_\\u006bey":""}]}',
    JSON.stringify({ models: [{ slug: "safe", description: "a".repeat(64) }] }),
    '{"models":[{"slug":"safe"},{"slug":"safe"}]}',
    '{"models":[]}',
  ]) {
    writeFileSync(join(stack, CATALOG), raw);
    let thrown: unknown;
    try {
      runSync(NATIVE_CONFIG, true);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SyncError);
    expect(String(thrown)).not.toContain("fixture-secret");
  }
  const escaped = NATIVE_CONFIG + 'model_catalog_json = "../secret-catalog.json"\n';
  expect(() => runSync(escaped, true)).toThrow("Stage the source as a sibling");
  expect(readdirSync(host)).toEqual([CONFIG]);
  expect(hostBytes(CONFIG)).toEqual(Buffer.from(HOST_CONFIG));
});

test("refuses a host config symlink without modifying its target", () => {
  unlinkSync(join(host, CONFIG));
  const target = join(stack, "unrelated.toml");
  writeFileSync(target, HOST_CONFIG);
  symlinkSync(target, join(host, CONFIG));
  expect(() => runSync(NATIVE_CONFIG, true)).toThrow(SyncError);
  expect(readFileSync(target)).toEqual(Buffer.from(HOST_CONFIG));
  expect(readdirSync(host)).not.toContain(CATALOG);
});
