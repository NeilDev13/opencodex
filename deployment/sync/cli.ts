import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { syncCodex } from "./codex";
import * as code from "./claude-code";
import * as desktop from "./claude-desktop";
import * as agents from "./claude-agents";
import { Directory, SyncError } from "./files";
import { isObject, parseStrictJson } from "./json";

async function readExport(client: string) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const part of Bun.stdin.stream()) {
    length += part.byteLength;
    if (length > 4 * 1024 ** 2) throw new SyncError("Export exceeds the size limit.");
    chunks.push(Buffer.from(part));
  }
  const doc = parseStrictJson(Buffer.concat(chunks));
  if (!isObject(doc) || doc.client !== client || !isObject(doc.payload)) {
    throw new SyncError("Unexpected Claude export. Regenerate it using the running hub.");
  }
  return doc.payload;
}

function admissionToken() {
  const directory = new Directory("/run");
  try {
    const token = directory.read("opencodex-token", 4098)?.toString("utf8").trim();
    if (!token || token.length > 4096 || /[\x00-\x20]/u.test(token)) {
      throw new SyncError("Invalid hub admission token.");
    }
    return token;
  } finally { directory.close(); }
}

async function main() {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2), allowPositionals: true,
    options: { "dry-run": { type: "boolean" }, apply: { type: "boolean" }, port: { type: "string" },
      "models-only": { type: "boolean" }, "empty-home": { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  const usage = "Usage: sync [claude-code|claude-desktop|claude-agents --port PORT [--empty-home]] (--dry-run|--apply) [--models-only (claude-desktop)]";
  if (values.help) { console.log(usage); return; }
  const apply = Boolean(values.apply);
  const client = positionals[0];
  if (apply === Boolean(values["dry-run"]) || positionals.length > 1 ||
      (client && !["claude-code", "claude-desktop", "claude-agents"].includes(client)) ||
      (values["models-only"] && client !== "claude-desktop") ||
      (!client && (values.port || values["empty-home"])) || (apply && values["empty-home"])) {
    throw new SyncError(usage);
  }
  const raw = client ? values.port : (process.env.OPENCODEX_PORT ?? "10100");
  if (!raw || !/^\d{1,5}$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
    throw new SyncError("Port must be an integer from 1 through 65535.");
  }
  const port = Number(raw);
  if (!client) { syncCodex("/stack", "/host", port, apply); return; }
  const payload = await readExport(client);
  const scratch = values["empty-home"] ? mkdtempSync(join(tmpdir(), "sync-preview-")) : undefined;
  try {
    const home = scratch ?? "/host";
    if (client === "claude-agents") {
      agents.run(home, apply, payload);
    } else {
      const token = admissionToken();
      if (client === "claude-code") code.run(home, port, apply, token, payload);
      else desktop.run(home, port, apply, token, payload, values["models-only"]);
    }
  } finally {
    if (scratch) rmdirSync(scratch);
  }
}

try { await main(); }
catch (err) {
  // Parser and filesystem errors can contain document fragments or paths.
  console.error("Sync failed: " + (err instanceof SyncError ? err.message : "Invalid input or inaccessible files."));
  process.exitCode = 1;
}
