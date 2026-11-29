# OpenCodex deployments

- [Docker Desktop on Windows](compose/README.md): local hub, Codex runner, and Windows client sync.
- [Nginx HTTPS gateway](compose/gateways/nginx/README.md): optional Compose overlay for the API listener.

The root Compose file remains the upstream default. Deployment overlays are selected explicitly. Keep local environment files, TLS keys, and credentials out of source control.
