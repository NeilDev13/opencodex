// Run via bun run - in the hub so aliases and model slots come from its version.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./src/config";
import { buildClaudeEnv, fetchClaudeCodeState } from "./src/cli/claude";
import { desktop3pModelOptions, generateDesktop3pConfig } from "./src/claude/desktop-3p";
import { buildDesktopDiscoveryInputs } from "./src/claude/desktop-discovery-inputs";
import { desktopVisibleNativeSlugs } from "./src/codex/catalog";
import { resolveAdmittedCodexModelEntitlements } from "./src/codex/model-entitlement-admission";
import { fetchAllModels } from "./src/server/management-api";

const config = loadConfig();
const port = config.port ?? 10100;
const client = process.argv.at(-1);
let payload;
if (client === "claude-code") {
  const state = await fetchClaudeCodeState(config, port);
  if (config.claudeCode?.enabled === false || state.enabled === false) {
    throw new Error("Enable Claude Code routing in OpenCodex before syncing.");
  }
  const env = buildClaudeEnv(config, {
    baseUrl: `http://127.0.0.1:${port}`,
    admissionToken: "ocx-export-placeholder",
  }, {}, state.contextWindows, { forceAvailable: state.forceAvailable });
  delete env.ANTHROPIC_AUTH_TOKEN;
  payload = env;
} else if (client === "claude-desktop") {
  if (config.clientIntegrations?.["claude-desktop"] === false) {
    throw new Error("Enable the Claude Desktop integration in OpenCodex before syncing.");
  }
  const [models, modelEntitlements] = await Promise.all([
    fetchAllModels(config), resolveAdmittedCodexModelEntitlements(config, { clientVersion: null }),
  ]);
  const inputs = buildDesktopDiscoveryInputs({
    config, models, modelEntitlements, desktopNativeCandidates: desktopVisibleNativeSlugs(config),
  });
  payload = generateDesktop3pConfig(port, inputs.nativeSlugs, inputs.routedModels,
    "ocx-export-placeholder", "static", config.claudeCode?.desktopProfile,
    inputs.nativeContextCap, desktop3pModelOptions(config.claudeCode));
} else if (client === "claude-agents") {
  if (config.claudeCode?.enabled === false || config.claudeCode?.injectAgents === false) {
    throw new Error("Enable Claude Code routing and agent generation in the hub before syncing agents.");
  }
  const state = await fetchClaudeCodeState(config, port);
  if (state.enabled !== true) throw new Error("Could not verify Claude Code routing in the running hub.");
  const { buildClaudeAgentDefs, syncClaudeAgentDefs } = await import("./src/claude/agents-inject");
  // Export only featured agents. The hub's picker default does not own the client's ocx-self.
  const defs = buildClaudeAgentDefs(config, state.contextWindows).filter(def => def.file !== "ocx-self.md");
  const scratch = mkdtempSync(join(tmpdir(), "ocx-export-agents-"));
  try {
    const written = syncClaudeAgentDefs(defs, scratch);
    if (written === null || written.length !== defs.length) throw new Error("Hub did not generate the complete agent roster.");
    payload = { files: written.map(name => ({ name, content: readFileSync(join(scratch, "agents", name), "utf8") })) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
} else {
  throw new Error("Expected claude-code, claude-desktop, or claude-agents");
}
console.log(JSON.stringify({ client, payload }));
