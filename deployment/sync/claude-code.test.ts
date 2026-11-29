import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./claude-code";
import { SyncError } from "./files";

const TOKEN = "a".repeat(64);
const ORIGIN = "http://127.0.0.1:10123";
const PAYLOAD = {
  ANTHROPIC_BASE_URL: "https://generated.invalid",
  ANTHROPIC_AUTH_TOKEN: "generated-secret",
  ANTHROPIC_MODEL: "provider/model",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "provider/sonnet",
  ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: "Sonnet (OpenCodex)",
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
  IS_SANDBOX: "1",
  CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
  OPENCODEX_API_AUTH_TOKEN: "must-not-be-imported",
  PATH: "must-not-be-imported",
  ANTHROPIC_API_KEY: "must-not-be-imported",
};

let host: string;
let target: string;
let backup: string;
beforeEach(() => {
  host = mkdtempSync(join(tmpdir(), "ocx-claude-code-"));
  target = join(host, "settings.json");
  backup = join(host, ".opencodex-sync-settings.json.bak");
});
afterEach(() => rmSync(host, { recursive: true, force: true }));

function invoke(apply = false): string {
  const output: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line) => output.push(String(line)));
  try {
    run(host, 10123, apply, TOKEN, PAYLOAD);
    return output.join("\n");
  } finally {
    log.mockRestore();
  }
}

test("apply preserves unrelated large integer settings exactly", () => {
  writeFileSync(target, '{"foreign":9223372036854775807}');
  invoke(true);
  expect(readFileSync(target, "utf8")).toContain("9223372036854775807");
});

test("dry run preserves host bytes and redacts credentials", () => {
  const original = JSON.stringify({
    theme: "dark",
    env: {
      SOME_OTHER_API_KEY: "fixture-unrelated-secret",
      ANTHROPIC_API_KEY: "fixture-conflicting-secret",
      ANTHROPIC_MODEL: "old-model",
    },
  });
  writeFileSync(target, original);
  const output = invoke();
  for (const expected of ["dry-run", "Loopback origin: " + ORIGIN, "Changed setting keys:",
    "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "Removed setting keys: ANTHROPIC_API_KEY"]) {
    expect(output).toContain(expected);
  }
  for (const secret of [TOKEN, "fixture-unrelated-secret", "fixture-conflicting-secret",
    PAYLOAD.ANTHROPIC_AUTH_TOKEN, PAYLOAD.ANTHROPIC_BASE_URL]) {
    expect(output).not.toContain(secret);
  }
  expect(readFileSync(target, "utf8")).toBe(original);
  expect(readdirSync(host)).toEqual(["settings.json"]);
});

test("apply allowlists generated settings, replaces auth and keeps unrelated data", () => {
  const original = {
    theme: "dark",
    permissions: { allow: ["Bash(*)"] },
    env: {
      SOME_OTHER_API_KEY: "fixture-unrelated-secret",
      ANTHROPIC_API_KEY: "fixture-conflicting-secret",
      ANTHROPIC_AUTH_TOKEN: "old-token",
      ANTHROPIC_BASE_URL: "https://old.invalid",
      ANTHROPIC_MODEL: "old-model",
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
      IS_SANDBOX: "0",
      PATH: "host-path",
    },
  };
  const prior = JSON.stringify(original, null, 2);
  writeFileSync(target, prior);
  expect(invoke(true)).toContain("Removed setting keys: ANTHROPIC_API_KEY, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST");
  expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({
    theme: original.theme,
    permissions: original.permissions,
    env: {
      SOME_OTHER_API_KEY: "fixture-unrelated-secret",
      ANTHROPIC_AUTH_TOKEN: TOKEN,
      ANTHROPIC_BASE_URL: ORIGIN,
      ANTHROPIC_MODEL: PAYLOAD.ANTHROPIC_MODEL,
      ANTHROPIC_DEFAULT_SONNET_MODEL: PAYLOAD.ANTHROPIC_DEFAULT_SONNET_MODEL,
      ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: PAYLOAD.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME,
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
      IS_SANDBOX: "0",
      PATH: "host-path",
    },
  });
  expect(readFileSync(backup, "utf8")).toBe(prior);
  expect(invoke(true)).not.toContain(TOKEN);
});

test("unchanged settings keep their original bytes", () => {
  const raw = '{ "env" : ' + JSON.stringify({
    ANTHROPIC_MODEL: PAYLOAD.ANTHROPIC_MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL: PAYLOAD.ANTHROPIC_DEFAULT_SONNET_MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: PAYLOAD.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME,
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
    ANTHROPIC_BASE_URL: ORIGIN,
    ANTHROPIC_AUTH_TOKEN: TOKEN,
    UNRELATED_SECRET: "keep-private",
  }) + ' }\n';
  writeFileSync(target, raw);
  expect(invoke(true)).toContain("Claude settings: unchanged");
  expect(readFileSync(target, "utf8")).toBe(raw);
  expect(existsSync(backup)).toBe(false);
});

test("first write and repeat are idempotent", () => {
  invoke(true);
  const written = readFileSync(target);
  expect(existsSync(backup)).toBe(false);
  expect(invoke(true)).toContain("unchanged");
  expect(readFileSync(target)).toEqual(written);
  expect(readdirSync(host)).toEqual(["settings.json"]);
});

test("rejects invalid settings and duplicate decoded keys without writing", () => {
  for (const original of ["{bad", "[]", '{"env":[]}', '{"theme":1,"theme":2}',
    '{"nested":{"theme":1,"\\u0074heme":2}}', Buffer.from([0x22, 0xff, 0x22])]) {
    const bytes = typeof original === "string" ? Buffer.from(original) : original;
    writeFileSync(target, bytes);
    expect(() => invoke(true)).toThrow(SyncError);
    expect(readFileSync(target)).toEqual(bytes);
    expect(readdirSync(host)).toEqual(["settings.json"]);
  }
});
