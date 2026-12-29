# OpenCodex on Docker Desktop

Run these PowerShell commands from the repository root with Docker Desktop in Linux containers mode. Pass both Compose files explicitly. Bare `docker compose` selects the upstream stack, not this deployment. The Desktop overlay keeps the `opencodex-desktop` project name to reuse existing volumes. The `hub` service runs OpenCodex in its standalone role so it injects routing into the stack's Codex home. Windows reaches the proxy through a loopback-only published port.

## Start

```powershell
docker compose -f compose.yaml -f deployment/compose/desktop.yaml up -d --build --wait
docker compose -f compose.yaml -f deployment/compose/desktop.yaml build sync
docker compose -f compose.yaml -f deployment/compose/desktop.yaml port hub 10100
docker compose -f compose.yaml -f deployment/compose/desktop.yaml ps --all
docker compose -f compose.yaml -f deployment/compose/desktop.yaml run --rm --no-deps codex --version
```

The default Windows port is 10100. To select another, put `OPENCODEX_PORT=10190` in the repository's local `.env` before starting or recreating the service. Keep the same value for config sync. The internal port is always 10100. The process generates an owner-only admission token on first start.

The `hub`, `codex-install`, `codex`, and `sync` containers default to `Asia/Ho_Chi_Minh` (equivalent to `Asia/Saigon`). Set `TZ` in the local `.env` to use another time zone.

`codex-install` exits successfully once it has published the CLI and its companion binaries to the `codex-bin` named volume. Both the proxy and the on-demand Codex service mount the binaries read-only. The optional runner shares the proxy's network namespace, so their generated loopback route works in either container. The runner mounts the admission token read-only.

## Connect an account

Sign in interactively from your own terminal. The first command signs in the native Codex CLI in the shared `codex-state` home. The second adds a provider account to the default OpenCodex pool. The pool and native CLI have separate account stores.

```powershell
docker compose -f compose.yaml -f deployment/compose/desktop.yaml run --rm --no-deps -T codex login --device-auth
docker compose -f compose.yaml -f deployment/compose/desktop.yaml exec hub bun run src/cli/index.ts account login codex --device
docker compose -f compose.yaml -f deployment/compose/desktop.yaml exec hub bun run src/cli/index.ts sync --local-only
```

For a different provider, use its OpenCodex configuration and login workflow, then run the same stack-local sync command to regenerate the catalog. Check the running proxy with `docker compose -f compose.yaml -f deployment/compose/desktop.yaml logs --tail 50 hub` or request `/readyz` on its published port.

## Sync to Windows

To test a live response from the Windows CLI before syncing its config, run this from the repository root:

```powershell
pwsh -File .\deployment\windows\Test-OpenCodex.ps1
```

The launcher locates the installed CLI or the desktop app's bundled executable, reads the published port from Compose, and loads the admission token for this launch. If needed, pass `-Model <model-id>` to select a model served by your provider. In Codex, ask it to reply with OK without using tools.

The on-demand `sync` service merges the stack's route into the Windows user's active Codex home. It binds the directory so it can replace files atomically. The source volume is read-only and the service has no network. Docker Desktop may ask you to share the destination directory. Choose the intended home before running it. Set `HOST_CODEX_HOME` to override the default (`CODEX_HOME`, then the user's `.codex` directory). The destination directory must already exist.

```powershell
docker compose -f compose.yaml -f deployment/compose/desktop.yaml run --rm --no-deps sync --dry-run
# After reviewing the preview, close host Codex writers and apply.
docker compose -f compose.yaml -f deployment/compose/desktop.yaml run --rm --no-deps sync --apply
docker compose -f compose.yaml -f deployment/compose/desktop.yaml run --rm --no-deps sync --dry-run
```

The preview reports the proposed routing keys and catalog change. The merge preserves unrelated host settings such as trusted projects, MCP servers and plugins. It translates the endpoint to the Windows port and a generated catalog binding to a local filename. On replacement it keeps the previous version of each changed file alongside it as `.opencodex-sync-config.toml.bak` or `.opencodex-sync-opencodex-catalog.json.bak`. To roll back, close host Codex and restore the affected files from those backups. On first creation there is no previous file. Credentials, session history and databases stay in their respective homes.

The host CLI uses an environment variable for admission. In the PowerShell session that launches Codex, capture the token directly into the variable:

```powershell
$env:OPENCODEX_API_AUTH_TOKEN = docker compose -f compose.yaml -f deployment/compose/desktop.yaml exec -T hub cat /home/bun/.opencodex/service-api-token
if ($LASTEXITCODE -ne 0 -or !$env:OPENCODEX_API_AUTH_TOKEN) { throw 'Could not load the proxy admission token.' }
codex
```

An already-running desktop app has its original environment. Start a fresh process from the configured session to use the new settings. To run Codex entirely inside Docker, use `docker compose -f compose.yaml -f deployment/compose/desktop.yaml run --rm --no-deps codex`. Its default workspace is disposable. To work on a project inside the runner, explicitly mount that project as `/workspace`.

### Claude Code and Claude Desktop

Start the hub and configure your provider there. From PowerShell 7, preview either Windows client independently:

```powershell
pwsh -File .\deployment\windows\Sync-Claude.ps1 claude-code --dry-run
pwsh -File .\deployment\windows\Sync-Claude.ps1 claude-desktop --dry-run
```

Check the destination and proposed changes, then close the selected client. Run its command with `--apply`, then repeat `--dry-run` to verify. Restart Claude Code or fully quit and reopen Claude Desktop. Repeat the sync after changing the published port, model settings or admission token.

| Target | Windows destination | Effect of apply |
| --- | --- | --- |
| `claude-code` | `%CLAUDE_CONFIG_DIR%\settings.json`, defaulting to `%USERPROFILE%\.claude\settings.json` | Merges the Docker gateway URL, authentication and generated model settings into the user-level environment. |
| `claude-desktop` | `configLibrary` under `%CLAUDE_USER_DATA_DIR%`, defaulting to `%LOCALAPPDATA%\Claude-3p` as resolved in this checkout | Selects the OpenCodex gateway profile for Desktop and updates its model picker. Selecting this profile switches Desktop inference to gateway mode. Features that require claude.ai may be unavailable. |

To point at an alternate installation, pass `-HostDirectory 'C:\path\to\client-home'` (the directory containing `settings.json` or `configLibrary`). A missing home can be previewed before creation. Docker Desktop may ask permission to share an existing destination. Preview mounts it read-only. Apply writes the hub's **data-plane admission token** into the selected client's private settings so it can connect from Windows. Treat those files and their backups as credentials.

Apply keeps one `.opencodex-sync-<filename>.bak` per replaced file. To undo a change, close the client and restore the affected files. For Desktop, restore both the previous profile (if replaced) and `_meta.json` (if selection changed). A newly created file has no backup and can be removed to restore its original absence. Machine-managed Claude policies and higher-priority project settings may override user settings.

#### Sync featured Claude Code agents

In the running hub’s **Subagents** page, select the featured models you want on Windows. From the repository root, preview and then apply:

```powershell
pwsh -File .\deployment\windows\Sync-Claude.ps1 claude-agents --dry-run
pwsh -File .\deployment\windows\Sync-Claude.ps1 claude-agents --apply
pwsh -File .\deployment\windows\Sync-Claude.ps1 claude-agents --dry-run
```

This does not restart or recreate the hub. The running hub renders the roster with its own agent generator into a temporary directory. The launcher passes those files to a one-off `sync-claude-agents` container (`run --rm --no-deps`) with no network or token mount. No Windows `ocx` installation is required.

The destination is `agents` under `%CLAUDE_CONFIG_DIR%` (default `%USERPROFILE%\.claude`). To override it, pass the Claude Code home, not its `agents` subdirectory, via `-HostDirectory`. Apply updates only exported, marker-owned files and keeps backups beside any replacements. It leaves user-authored files, `ocx-self`, and files no longer in the roster alone. A colliding user-authored file stops the sync. Open a new Claude Code session to use the synced agents.

#### Sync Desktop model tiers after moving models

After moving models between tiers in the dashboard, click **Save** and check for **All changes saved**. Use `-ModelsOnly` on the active OpenCodex Desktop profile to keep a custom HTTPS URL and credentials. Check the proposed tiers and defaults in the preview. Fully quit Desktop before applying and reopen it afterward.

```powershell
pwsh -File .\deployment\windows\Sync-Claude.ps1 claude-desktop -ModelsOnly --dry-run
pwsh -File .\deployment\windows\Sync-Claude.ps1 claude-desktop -ModelsOnly --apply
```

#### When Claude Desktop shows only Default

1. Open **Developer → Configure Third-Party Inference…**. If the Developer menu is hidden, use **☰ → Help → Troubleshooting → Enable Developer Mode** first. Open the configuration menu at the top right and select **Show in Explorer**. The green **applied** badge identifies the selected profile. If it appears beside **Default**, Desktop currently has Default selected. [Anthropic single-machine setup](https://claude.com/docs/third-party/claude-desktop/installation#single-machine-setup)

2. Locate the `configLibrary` folder in Explorer. Use its **parent directory** as the sync destination. The example below uses the Windows default. If Explorer shows another location, set `$desktopHome` to that parent path before running the preview from the repository root.

   ```powershell
   $desktopHome = Join-Path $env:LOCALAPPDATA 'Claude-3p'
   pwsh -File .\deployment\windows\Sync-Claude.ps1 claude-desktop -HostDirectory $desktopHome --dry-run
   ```

3. Check the printed destination and proposed profile activation. Fully quit Claude Desktop from the system tray, apply the change, then preview again. Both the profile JSON and `_meta.json` should report `unchanged` on the final preview.

   ```powershell
   pwsh -File .\deployment\windows\Sync-Claude.ps1 claude-desktop -HostDirectory $desktopHome --apply
   pwsh -File .\deployment\windows\Sync-Claude.ps1 claude-desktop -HostDirectory $desktopHome --dry-run
   ```

4. Verify which profile is selected on disk. This reads only the library metadata and prints the selected name. Expect `opencodex`.

   ```powershell
   $meta = Get-Content -Raw -LiteralPath (Join-Path $desktopHome 'configLibrary\_meta.json') | ConvertFrom-Json
   $meta.entries | Where-Object { $_.id -eq $meta.appliedId } | Select-Object -ExpandProperty name
   ```

5. Reopen Claude Desktop, complete third-party onboarding if prompted and choose **Claude Desktop on 3P** if offered at sign-in. Check that **opencodex** has the **applied** badge and that **Gateway base URL** matches the preview's published origin. Send a short message and match its time and model to an HTTP 200 in the hub dashboard's **Request History**. A reply and a matching request confirm that this Desktop session uses the gateway. Upstream billing depends on the provider account configured in the hub.

For a local HTTPS domain or a public VPS inference endpoint, see the [Nginx gateway setup](gateways/nginx/README.md).

## Verify the sync service

The sync services run TypeScript on Bun in Linux containers. PowerShell remains the Windows launcher. To run the isolated sync regression suite (including TOML formatting, concurrent writers and rollback), build its test stage from the repository root:

```powershell
docker build --target test ./deployment/sync
```

## Storage and lifecycle

| Storage | Policy |
| --- | --- |
| Container stdout and stderr | Docker's local log driver rotates at 10 MB and keeps three files per container. |
| Temporary files | Each container has a 64 MiB `/tmp`. The two Codex consumers also have independent 64 MiB Codex temp and 32 MiB file-log mounts. These tmpfs contents expire when the container stops. |
| OpenCodex usage ledger | The fresh-volume configuration sets a 256 MiB ceiling. OpenCodex compacts the ledger as it crosses the ceiling. |
| Archived Codex sessions | While the proxy is running, its daily policy permanently trims eligible oldest archives toward 4 GiB when archives exceed 5 GiB. Upstream protections for pinned sessions and busy Codex operations apply. |
| Persistent data | `ocx-state` holds provider settings, pool credentials and usage. `codex-state` holds native login, injected configuration, catalogs, sessions and SQLite databases. Active sessions and databases can still grow. `codex-bin` keeps the current and previous CLI releases. |

`docker compose -f compose.yaml -f deployment/compose/desktop.yaml down` stops the Desktop stack and retains its named volumes. If you started Nginx, include its gateway overlay in the `down` command as well. Use `docker system df -v` to inspect usage, including image and build cache. Docker Desktop's Volumes view supports backups. Keep volume backups private because the state volumes contain account credentials. `docker compose -f compose.yaml -f deployment/compose/desktop.yaml down -v` deletes the project's named volumes, including logins and history.

To update, rebuild the images and run `docker compose -f compose.yaml -f deployment/compose/desktop.yaml up -d --wait` again. Preserve the Compose project name to reuse the same state. Existing settings take precedence over first-run defaults. After provider or port changes, regenerate the stack's catalog and preview the Windows sync again.
