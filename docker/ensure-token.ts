import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readServiceApiTokenState, writeServiceApiTokenFile } from "../src/lib/service-secrets";

const state = readServiceApiTokenState();
if (state.kind === "unsafe") throw new Error(state.reason);
if (state.kind === "absent") {
  // Only adapt the untouched upstream seed. Restoring a configured volume
  // without its admission token must preserve the operator's settings.
  const path = join(process.env.OPENCODEX_HOME!, "config.json");
  if (existsSync(path) && readFileSync(path).equals(readFileSync(new URL("./config.json", import.meta.url)))) {
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.runtimeRole = "standalone";
    config.usageLedgerMaxBytes = 256 * 1024 ** 2;
    config.storageCleanupPolicy = {
      enabled: true,
      trigger: { archivedBytesOver: 5 * 1024 ** 3 },
      target: { reduceToBytes: 4 * 1024 ** 3 },
      schedule: "daily",
      mode: "permanent",
    };
    const staged = path + ".desktop-init";
    writeFileSync(staged, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
    renameSync(staged, path);
  }
  writeServiceApiTokenFile(randomBytes(32).toString("hex"));
}
