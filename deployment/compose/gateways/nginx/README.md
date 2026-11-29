# HTTPS access through nginx

This guide puts nginx in front of the OpenCodex hub for HTTPS access from another machine. It covers the HTTP API and streamed HTTP responses (including SSE). It does not cover WebSocket proxying; this setup must not be treated as providing WebSocket support.

The nginx Compose overlay publishes the API at `https://ocx.test:8443` by default. nginx terminates TLS and forwards HTTP to the hub on the private Compose network. Keep the hub's own published port bound to loopback; do not expose it directly to the network.

## Local use

Run these commands from the repository root. Include the nginx overlay whenever managing the HTTPS stack. Add `ocx.test` to the hosts file on the client machine so it resolves to loopback (`127.0.0.1`). On Windows, edit `C:\Windows\System32\drivers\etc\hosts` as Administrator and add:

```text
127.0.0.1 ocx.test
```

Create the certificate once on a fresh installation. From Windows PowerShell with OpenSSL on PATH:

```powershell
New-Item -ItemType Directory -Force .tmp/nginx-tls | Out-Null
openssl req -x509 -nodes -newkey rsa:2048 -sha256 -days 30 -subj '/CN=ocx.test' -addext 'subjectAltName=DNS:ocx.test' -keyout .tmp/nginx-tls/privkey.pem -out .tmp/nginx-tls/fullchain.pem
```

In a POSIX shell:

```sh
mkdir -p .tmp/nginx-tls
openssl req -x509 -nodes -newkey rsa:2048 -sha256 -days 30 \
  -keyout .tmp/nginx-tls/privkey.pem \
  -out .tmp/nginx-tls/fullchain.pem \
  -subj '/CN=ocx.test' \
  -addext 'subjectAltName=DNS:ocx.test'
```

The certificate directory defaults to `./.tmp/nginx-tls`, containing `fullchain.pem` and `privkey.pem`. The private key is a secret; keep it out of source control and limit who can read it. `.tmp` is intended for local scratch data.

Start the hub with the nginx overlay:

```sh
docker compose -f compose.yaml -f deployment/compose/desktop.yaml -f deployment/compose/gateways/nginx/compose.yaml up -d --wait nginx
```

The defaults are `OPENCODEX_HTTPS_BIND=127.0.0.1` and `OPENCODEX_HTTPS_PORT=8443`. Override them in the shell or the repository's ignored `.env` file before starting, for example:

```dotenv
OPENCODEX_HTTPS_BIND=127.0.0.1
OPENCODEX_HTTPS_PORT=8443
OPENCODEX_TLS_DIR=./.tmp/nginx-tls
```

`OPENCODEX_HTTPS_BIND` controls the host address nginx publishes on; `OPENCODEX_HTTPS_PORT` controls its host port. `OPENCODEX_TLS_DIR` selects the host directory mounted into nginx for the certificate and key. Use an absolute path if running Compose from a different project directory. Recreate nginx after changing these values or replacing its certificate:

```sh
docker compose -f compose.yaml -f deployment/compose/desktop.yaml -f deployment/compose/gateways/nginx/compose.yaml up -d --force-recreate nginx
```

Because the local certificate is self-signed, tell curl to trust that certificate explicitly. `--resolve` both selects the local address and preserves the correct HTTPS hostname for certificate validation and SNI:

```sh
curl -i --noproxy "*" --resolve ocx.test:8443:127.0.0.1 \
  --cacert .tmp/nginx-tls/fullchain.pem \
  https://ocx.test:8443/v1/models
```

Expect HTTP 401 for this unauthenticated request. A valid hub data-plane token supplied in the Authorization bearer header should return HTTP 200. The dashboard and management routes return 404 through this listener. The hosts entry is optional for the curl test because --resolve supplies the address. Clients must trust the certificate (or its issuing CA) themselves. Do not disable certificate verification as a workaround.

## VPS deployment

Use a DNS name that resolves to the VPS, such as `ocx.example.com`, and provision a publicly trusted certificate on the VPS using your chosen ACME client or certificate manager. Certificate issuance and renewal happen outside this Compose setup. Configure nginx with the certificate's full chain as `fullchain.pem` and its matching private key as `privkey.pem`, in the directory supplied through `OPENCODEX_TLS_DIR`.

The host directory should be accessible to the nginx container's worker, which runs as UID 101. A typical arrangement is a root-owned directory with search permission for UID 101, a certificate readable by that worker, and a private key readable only by root and the nginx worker's group (for example, directory mode `0750`, certificate mode `0644`, and key mode `0640`, with the key's group set appropriately). Do not make the private key world-readable. Confirm the actual ownership and access in your deployment; host UID/GID mapping and SELinux can affect bind-mount permissions.

Set the public listener and certificate directory in the VPS `.env`, for example:

```dotenv
OPENCODEX_HTTPS_BIND=0.0.0.0
OPENCODEX_HTTPS_PORT=8443
OPENCODEX_TLS_DIR=/etc/opencodex/tls
```

Keep OPENCODEX_BIND_ADDRESS=127.0.0.1 for the separate hub listener. If you use the standard public HTTPS port, set `OPENCODEX_HTTPS_PORT=443` and ensure nothing else owns that port. Start nginx and the hub with the overlay:

```sh
docker compose -f compose.yaml -f deployment/compose/desktop.yaml -f deployment/compose/gateways/nginx/compose.yaml up -d --wait nginx
```

Open only the chosen HTTPS port in the VPS firewall and any cloud security group. Keep the hub's direct API port private and loopback-bound. Restrict dashboard access to a private network, VPN, or trusted source IPs at the firewall or nginx layer. The dashboard is an administrative interface; HTTPS alone does not make it appropriate for unrestricted public access. Do not expose the admin token or data-plane admission token in URLs, shell history, logs, screenshots, or public configuration.

For certificate renewal, have the external certificate manager renew into a staging directory on the same filesystem, validate the new pair, then atomically move both files into the mounted TLS directory. Reload nginx only after both files are in place:

```sh
docker compose -f compose.yaml -f deployment/compose/desktop.yaml -f deployment/compose/gateways/nginx/compose.yaml exec nginx nginx -t
docker compose -f compose.yaml -f deployment/compose/desktop.yaml -f deployment/compose/gateways/nginx/compose.yaml exec nginx nginx -s reload
```

The exact staging and atomic replacement commands depend on the certificate manager. Ensure the staged files and final files remain readable by UID 101. If reload fails, restore the previous valid certificate and key and reload again.

## Connecting clients

The existing Windows sync workflow is designed for the local Docker Desktop setup: it writes a loopback URL and is not a remote VPS configuration tool. Do not use that sync unchanged for a remote VPS. For a remote client, use the product's supported manual URL/configuration flow and set its HTTPS API base URL to the VPS hostname and published port (for example, `https://ocx.example.com:8443`). Claude Desktop and Claude Code use the HTTPS origin. For Codex, append /v1 to the provider base URL and use HTTP streaming. Install or trust the certificate authority on that client where needed.

Use the hub data-plane admission token for API clients, and keep it private. The admin token is for management and must not be given to API clients. Do not put either token in the URL. Use each client's supported secret store or protected environment variable, and rotate/revoke credentials if they are exposed.
