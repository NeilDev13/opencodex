import { Directory, publish, SyncError, type Change } from "./files";
import { isObject } from "./json";

const LIMIT = 64 * 1024;
const MAX_FEATURED = 5;
const NAME = /^ocx-[a-z0-9]+(?:-[a-z0-9]+)*\.md(?![\s\S])/u;
const MARKER = "<!-- generated-by: opencodex -->";

// This consumer transports the hub renderer's bytes; it does not construct agent Markdown.
function entries(payload: Record<string, unknown>): Array<{ name: string; bytes: Buffer }> {
  if (!Array.isArray(payload.files) || payload.files.length > MAX_FEATURED) {
    throw new SyncError("Unexpected Claude agent export.");
  }
  const seen = new Set<string>();
  return payload.files.map(value => {
    if (!isObject(value) || typeof value.name !== "string" || value.name.length > 240 ||
        !NAME.test(value.name) || value.name === "ocx-self.md" || seen.has(value.name) ||
        typeof value.content !== "string" || !value.content.includes(MARKER) || value.content.includes("\0")) {
      throw new SyncError("Invalid or duplicate generated Claude agent file.");
    }
    const bytes = Buffer.from(value.content, "utf8");
    if (bytes.length > LIMIT) throw new SyncError("Generated Claude agent file exceeds the sync size limit.");
    seen.add(value.name);
    return { name: value.name, bytes };
  });
}

export function run(host: string, apply: boolean, payload: Record<string, unknown>): void {
  const incoming = entries(payload);
  const directory = new Directory(host);
  try {
    if (apply) directory.lock();
    const changes: Change[] = [];
    const lines: string[] = [];
    for (const { name, bytes } of incoming) {
      const before = directory.read(name, LIMIT);
      if (before !== null && !before.toString("utf8").includes(MARKER)) {
        throw new SyncError(`Refusing to replace a Claude agent not owned by OpenCodex: ${name}`);
      }
      if (before?.equals(bytes)) {
        lines.push(`unchanged: ${name}`);
        continue;
      }
      changes.push({ name, before, after: bytes, limit: LIMIT });
      lines.push(`${before === null ? "create" : "update"}: ${name}`);
    }
    if (apply && changes.length > 0) publish(directory, changes);
    console.log(`Claude agents (${apply ? "apply" : "dry-run"}): ${changes.length} change(s)`);
    for (const line of lines) console.log(line);
  } finally {
    directory.close();
  }
}
