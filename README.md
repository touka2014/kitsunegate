<p align="center">
  <img src="public/kitsunegate-mark.svg" width="128" alt="KitsuneGate">
</p>

<h1 align="center">KitsuneGate</h1>

<p align="center">English · <a href="README.zh-CN.md">简体中文</a></p>

KitsuneGate gives each proxy group its own SOCKS5 port. In the example below, port `11080` balances connections across two nodes, `11081` switches to a standby if the primary fails, and `11082` always uses the selected node. You can change the routes behind each port without changing your clients' proxy settings.

[Quick start](#quick-start) · [Traffic and speed tests](#traffic-and-speed-tests) · [Runtime logs](#runtime-logs) · [Upgrades](#upgrades) · [Clear Signals release notes](docs/releases/v0.3.1.md)

![Three example listeners using load balancing, failover and a fixed node](docs/screenshots/proxy-groups.png)

## How it works

On Linux, HAProxy accepts TCP connections on each group's listener. Xray connects to the outbound node selected for that connection. Import a share link, enter node details manually or paste an Xray outbound JSON object. Supported protocols include VLESS, VMess, Shadowsocks, Trojan, Hysteria2 and SOCKS.

| Policy | How KitsuneGate handles new connections |
| --- | --- |
| Load balancing | Distributes connections across healthy nodes using weighted least connections, round robin or random selection. |
| Failover | Uses the highest-priority healthy node and falls back to the next one when needed. Lower priority numbers come first. |
| Lowest latency | Keeps the current healthy route until a faster node beats the configured tolerance on two successive checks and the current route has served for at least a minute. An unhealthy route can be replaced immediately. |
| Fixed node | Uses only the selected node. If it goes down, new connections fail until it recovers or you choose another node. |

Health checks run through each node. Supply more than one HTTP or HTTPS target to try the next URL when a check fails. A second target helps when a test site is down. To keep a group available when a **node** goes down, give it another usable node and choose a policy that can switch routes.

KitsuneGate validates a new configuration before applying it. If a save fails in one group, a download through another group can finish on the same connection.

If another tab saves changes to the same group, node or settings first, the dashboard warns you when you try to save an older draft. Copy any edits you want to keep, reopen the editor and apply them to the latest configuration.

## Quick start

Use Docker Engine on Linux (AMD64 or ARM64). The supplied setup uses host networking, so the dashboard and group ports bind directly on the host. The dashboard password protects the management interface on port `8080`. The SOCKS5 listeners accept TCP connections without a password and have UDP disabled. Restrict those ports to trusted clients and limit dashboard access to administrators. Use HTTPS over untrusted networks.

### Docker Compose

Download the [Compose file](docker-compose.yml) into an empty directory.

```bash
curl -fsSLO https://raw.githubusercontent.com/touka2014/kitsunegate/main/docker-compose.yml
```

Create a file named `.env` alongside it. Set `KITSUNEGATE_ADMIN_PASSWORD` to a unique password. The default username is `kitsunegate`. Set `KITSUNEGATE_ADMIN_USER` to change it.

```bash
docker compose pull
docker compose up -d --no-build
```

Compose pulls `ghcr.io/touka2014/kitsunegate:latest` by default. To pin a build, choose a [published release](https://github.com/touka2014/kitsunegate/releases) and set `KITSUNEGATE_IMAGE` in `.env` to the full image reference. Image tags omit the leading `v`. See [Upgrades](#upgrades) for an example.

### Docker CLI

If you prefer `docker run`, create the same `.env` file and run the following command.

```bash
docker run -d --name kitsunegate --restart unless-stopped \
  --network host --env-file .env \
  -v "$PWD/deployment-data:/app/data" \
  ghcr.io/touka2014/kitsunegate:latest
```

### Connect a client

1. Open `http://<server-host>:8080` and sign in.
2. In **Proxy groups**, choose a group, set its listen address and port, and add an outbound node.
3. Run a health check. Once the node is healthy, point your client's SOCKS5 settings at the group's reachable address and port.
4. Open **Overview** to see connections and traffic on that port.

## Traffic and speed tests

When you see a spike in **Traffic trend**, drag across it to zoom in. **Traffic by port** ranks listeners by the bytes they transferred during the selected window. Zoom in again, step back one level or return to live traffic. You can also enter an exact time range within your retained history.

![The one-hour traffic chart and its matching port ranking for three example groups](docs/screenshots/overview.png)

To test an individual route, open **All nodes** and run a **Speed test**. Choose a download source and transfer limits. The test measures download and upload speeds, idle latency and latency during upload. Cloudflare handles the upload and latency measurements. Each speed test uses real bandwidth and runs only when you start it.

## Runtime logs

To investigate a connection problem, open **Runtime logs** and choose **Watch from now** before you retry. This sets a time filter and keeps the earlier records. The default **Since startup** view begins when the management service starts. Saving a group keeps that starting point.

| What you want to know | Where to look |
| --- | --- |
| Why did a group switch nodes? | In **Configuration and check events**, select the group and filter by **Route changes**. A confirmed switch between healthy nodes in **Lowest latency** mode appears as one event. Expand **Diagnostics** to see the matching HAProxy messages when available. |
| Why did a port stop accepting connections? | In **Core runtime logs**, filter by HAProxy and search for `has no server available`. Check the same time in the group's **Node check** events for failures and recovery. |
| What can I share? | **Export redacted summary** saves the current page as JSON. It includes times, categories, levels and counts. It omits message text, node names and addresses. |

You can group repeated errors and warnings on each page. **Hourly checks** groups consecutive routine successes per node. Time filters use the last check in a summary, so its count can include earlier checks. Failures and recoveries have separate entries.

To remove older records, open **Settings → Log cleanup**. Choose core logs or successful checks, set a cutoff and preview the batch. Only records older than both the cutoff and the current service startup qualify. Confirm within two minutes to permanently delete up to 10,000 records. Manual cleanup preserves failed checks, recovery events, configuration, traffic history and backups.

## Recovery and maintenance

If Xray or HAProxy exits unexpectedly, KitsuneGate tries to bring the proxy processes back with increasing delays, up to five attempts in five minutes. Connections handled by a failed process may need to reconnect. Check **Settings** for the last unexpected exit and **Runtime logs** for details.

| Endpoint | What it checks |
| --- | --- |
| `/readyz` | Whether the proxy engine is running. |
| `/readyz?maintenance=1` | Proxy readiness plus cleanup and backup status. The container health check uses this endpoint. |

In **Settings**, you can see when cleanup last succeeded and when KitsuneGate last verified a backup. You can also check for Xray and HAProxy updates separately. Each check contacts the component's official release listing and caches successful results for ten minutes. Checking for updates leaves the installed software and running processes unchanged.

### Data and backups

Both container examples store data in `./deployment-data`. KitsuneGate checks backups on startup and every six hours after a successful check. It verifies SQLite integrity, foreign keys and the ability to decrypt saved nodes, including disabled ones. It keeps the last three verified daily snapshots under `backups/` in the data directory. Snapshot dates use UTC.

Keep the database and its encryption key together. Snapshots include the generated `.secret` file. If you supply `KITSUNEGATE_SECRET` to the container yourself, save the value separately. Copy backups to another host so you can recover after a disk failure.

## Upgrades

Plan a short interruption for the container restart. For Compose, stop the service with `docker compose stop`, then back up `./deployment-data/`, `.env` and any separately supplied key. Keep your existing mounts and listener settings.

If KitsuneGate cannot decrypt existing nodes, startup stops. Check that you mounted the right data directory and supplied the matching key. Preserve the original files while you investigate.

To pin *Clear Signals* once its image is published, set `KITSUNEGATE_IMAGE=ghcr.io/touka2014/kitsunegate:0.3.1` in `.env`. From the same directory, run the following commands.

```bash
docker compose pull
docker compose up -d --no-build
docker compose ps
```

When upgrading from v0.1.x, allow extra time for the migration from sing-box to Xray. KitsuneGate checks enabled nodes on first startup. It disables incompatible nodes and records the reason in the event history so you can edit the saved configuration.

## Build from source

To try the code in this checkout, set your dashboard password in `.env` and build a local image.

```bash
KITSUNEGATE_IMAGE=kitsunegate:local docker compose up -d --build
```

For local development, use Node.js 24. The core installer supports Windows x64 and Linux x64/arm64 and requires `unzip` on Linux.

```bash
npm ci
npm run core:install
npm run dev
```

Open `http://localhost:3000` and sign in as `kitsunegate`. Unless you supply `KITSUNEGATE_ADMIN_PASSWORD` in the environment, the local API writes a generated password to `data/.admin-password`.

Run `npm run lint` and `npm test` to check your changes. The [isolation regression](.github/workflows/reliability.yml) runs in a disposable Linux container with a local SOCKS upstream. The [release workflow](.github/workflows/container.yml) builds AMD64 and ARM64 images and creates the GitHub Release when a version tag is pushed.

## License

KitsuneGate is an independent project distributed under the [MIT License](LICENSE).
