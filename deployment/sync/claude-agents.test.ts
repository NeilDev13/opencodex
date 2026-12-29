import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./claude-agents";

const name = "ocx-gpt-6-1-terra.md";
const content = "---\nname: terra\n---\n\n<!-- generated-by: opencodex -->\n<!-- ocx-route: terra -->\n\nWorker — résumé.\n";
const payload = { files: [{ name, content }] };
let host: string;
beforeEach(() => { host = mkdtempSync(join(tmpdir(), "ocx-agent-test-")); });
afterEach(() => rmSync(host, { recursive: true, force: true }));

test("preview writes nothing; apply copies the original UTF-8 bytes without pruning other agents", () => {
  writeFileSync(join(host, "custom.md"), "my agent");
  writeFileSync(join(host, "ocx-self.md"), "my picker agent");
  writeFileSync(join(host, "ocx-stale.md"), content);
  run(host, false, payload);
  expect(existsSync(join(host, name))).toBe(false);
  run(host, true, payload);
  expect(readFileSync(join(host, name)).equals(Buffer.from(content))).toBe(true);
  expect(readFileSync(join(host, "custom.md"), "utf8")).toBe("my agent");
  expect(readFileSync(join(host, "ocx-self.md"), "utf8")).toBe("my picker agent");
  expect(existsSync(join(host, "ocx-stale.md"))).toBe(true);
  run(host, true, payload);
  expect(readdirSync(host).sort()).toEqual(["custom.md", name, "ocx-self.md", "ocx-stale.md"].sort());
});

test("agent CLI previews an export without an admission-token mount", () => {
  const result = Bun.spawnSync({
    cmd: [process.execPath, join(import.meta.dir, "cli.ts"), "claude-agents", "--port", "10100", "--dry-run", "--empty-home"],
    stdin: Buffer.from(JSON.stringify({ client: "claude-agents", payload })),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain(`create: ${name}`);
});

test("updates and backs up owned files but leaves identical files alone", () => {
  writeFileSync(join(host, name), content + "Prior\n");
  run(host, true, payload);
  expect(readFileSync(join(host, name), "utf8")).toBe(content);
  const backup = join(host, `.opencodex-sync-${name}.bak`);
  expect(readFileSync(backup, "utf8")).toBe(content + "Prior\n");
  run(host, true, payload);
  expect(readFileSync(backup, "utf8")).toBe(content + "Prior\n");
});

test("refuses a foreign file or symlink without applying earlier entries", () => {
  const conflict = join(host, "ocx-collision.md");
  const input = { files: [...payload.files, { name: "ocx-collision.md", content }] };
  writeFileSync(conflict, "user-owned");
  expect(() => run(host, true, input)).toThrow("not owned by OpenCodex");
  expect(existsSync(join(host, name))).toBe(false);
  expect(readFileSync(conflict, "utf8")).toBe("user-owned");
  symlinkSync(conflict, join(host, name));
  expect(() => run(host, true, payload)).toThrow();
  expect(readFileSync(conflict, "utf8")).toBe("user-owned");
});

test("rejects traversal, duplicate, non-generated, and client self entries", () => {
  for (const files of [
    [{ name: "../ocx-escape.md", content }],
    [{ name: "ocx-trailing.md\n", content }],
    [{ name: "ocx-self.md", content }],
    [{ name, content: "not generated" }],
    [payload.files[0], payload.files[0]],
  ]) expect(() => run(host, true, { files })).toThrow("Invalid or duplicate");
  expect(readdirSync(host)).toEqual([]);
});
