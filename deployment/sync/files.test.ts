import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Directory } from "./files";

test("a concurrent CLI apply respects the directory lock and can retry after release", () => {
  const scratch = mkdtempSync(join(tmpdir(), "sync-lock-"));
  const host = new Directory(scratch);
  try {
    writeFileSync(join(scratch, "settings.json"), "{}\n");
    const script = `
      import { run } from "./claude-code";
      import { SyncError } from "./files";
      try { run(process.argv.at(-1), 10100, true, "synthetic-test-token", {}); }
      catch (err) {
        if (err instanceof SyncError && err.message.includes("lock")) process.exit(5);
        throw err;
      }
    `;
    const other = () => Bun.spawnSync([process.execPath, "-e", script, scratch], { cwd: import.meta.dir });
    const owner = new Directory(scratch);
    try {
      owner.lock();
      expect(other().exitCode).toBe(5);
      expect(readdirSync(scratch)).toEqual(["settings.json"]);
      expect(host.read("settings.json", 100)?.toString()).toBe("{}\n");
    } finally { owner.close(); }
    expect(other().exitCode).toBe(0);
    expect(host.read(".opencodex-sync-settings.json.bak", 100)?.toString()).toBe("{}\n");
  } finally {
    host.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
