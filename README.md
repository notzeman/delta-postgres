<picture>
  <source media="(prefers-color-scheme: light)" srcset="assets/readme/hero-light.svg">
  <img alt="DeltaPostgres: scheduled, encrypted, deduplicated backups for every PostgreSQL container on your Docker hosts" src="assets/readme/hero-dark.svg" width="100%">
</picture>

<p>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-5B9BE6?style=flat-square"></a>
  <img alt="Runs on Docker Compose" src="https://img.shields.io/badge/runs%20on-Docker%20Compose-5B9BE6?style=flat-square">
  <img alt="BorgBackup 1.2" src="https://img.shields.io/badge/storage-BorgBackup-F0A93B?style=flat-square">
  <img alt="PostgreSQL" src="https://img.shields.io/badge/backs%20up-PostgreSQL-5B9BE6?style=flat-square">
</p>

DeltaPostgres is a self-hosted dashboard that finds the PostgreSQL containers on your Docker hosts, dumps them on a schedule, and keeps every dump in an encrypted, deduplicated [Borg](https://www.borgbackup.org/) repository. Each run is a full logical dump, but Borg only stores the chunks that changed.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="assets/readme/screenshot-overview-light.png">
  <img alt="DeltaPostgres overview: 274.8 MB of dumps stored as 12.3 MB of new data, a 22.3× deduplication ratio, with managed projects, storage growth and recent jobs" src="assets/readme/screenshot-overview-dark.png" width="100%">
</picture>

<sub>A demo project after four backups: 274.8 MB of dumps, 12.3 MB actually stored.</sub>

## Why DeltaPostgres

- **Full dumps at incremental cost.** Each database is dumped in PostgreSQL's custom format with the configured compression (`none` by default). Compression is inside the archive, so every `databases/<name>.dump` is restorable as-is, and Borg still deduplicates unchanged data and compresses the repository.
- **Zero-config discovery.** Every Docker Compose project on each connected host is scanned. Projects that contain PostgreSQL are added automatically with their databases and `POSTGRES_USER`.
- **One encrypted repository per project.** Each project gets its own `repokey-blake2` Borg repo, its own schedule and its own retention.
- **Safe restores by default.** Restores go into a new scratch database. Overwriting a live database requires typing its name.
- **Many hosts, one console.** Connect remote Docker hosts over SSH with a username and password, or over TCP/mutual TLS. Discovery, backups and restores are scoped per server.

> [!NOTE]
> This is logical backup with deduplicated storage, not WAL-level point-in-time recovery. If you need PITR, pair it with a tool such as pgBackRest.

## How it works

<picture>
  <source media="(prefers-color-scheme: light)" srcset="assets/readme/how-it-works-light.svg">
  <img alt="Backup pipeline: 1 dump databases with pg_dumpall -g and pg_dump -Fc --compress; 2 stage globals.sql, one dump per database and manifest.json; 3 borg create with zstd and repokey-blake2; 4 borg prune and borg compact" src="assets/readme/how-it-works-dark.svg" width="100%">
</picture>

For each run the dashboard executes inside the target container:

```bash
pg_dumpall -U <user> --globals-only
pg_dump    -U <user> -Fc --compress=<method> -d <database>   # one per selected database
```

It writes a manifest, then creates one Borg archive and applies retention:

```bash
borg create --stats --json --compression auto,zstd,3 <repo>::<timestamp> .
borg prune  --keep-daily 7 --keep-weekly 4 --keep-monthly 6 <repo>
borg compact <repo>
```

The dashboard's own state lives in a separate PostgreSQL 17 container, which is labelled so it never appears in discovery.

## Quick start

You need a Linux host with Docker and Docker Compose.

**1. Clone and create `.env`**

```bash
git clone https://github.com/notzeman/delta-postgres.git
cd delta-postgres

cat > .env <<EOF
SESSION_SECRET=$(openssl rand -hex 32)
DASHBOARD_DB_PASSWORD=$(openssl rand -hex 24)
BORG_PASSPHRASE=$(openssl rand -hex 32)
SECRETS_KEY=$(openssl rand -hex 32)
COOKIE_SECURE=false
# Comma-separated hosts allowed to reach the dashboard, like Django.
ALLOWED_HOSTS=localhost,127.0.0.1
DASHBOARD_PORT=8095
EOF
chmod 600 .env
```

> [!IMPORTANT]
> Store `BORG_PASSPHRASE` in a password manager now. Without it, your backups cannot be restored.

**2. Start the stack**

```bash
mkdir -p data backups
docker compose up -d --build
```

**3. Create the first admin**

```bash
docker compose exec dashboard npm run create-admin
```

The command prompts for a username and a password of at least 8 characters. There are no default credentials.

**4. Run your first backup**

Open your configured domain and sign in. Requests are matched against `ALLOWED_HOSTS`; add every IP or domain you serve the dashboard from. Your PostgreSQL Compose projects are already listed under **Projects → Managed**. Open one and choose **Back up now**.

Check health at any time:

```bash
curl -s http://127.0.0.1:8095/api/health | jq
```

<p align="center">
  <img alt="Project page for the storefront demo: container, Docker server, PostgreSQL 17.11, schedule, last backup, repository size, retention and live database sizes" src="assets/readme/screenshot-project.png" width="100%">
</p>

## Using it

### Projects and discovery

- New Compose projects are picked up on startup, every five minutes, and whenever you choose **Rescan**.
- Auto-discovery only considers containers with a Compose project label (`com.docker.compose.project`). Standalone `docker run` PostgreSQL containers are never auto-added; create them through `POST /api/projects` with a container name if needed.
- Opening **Managed** doesn't trigger a scan. Discovery runs on **Rescan** or when you open **Detected** or **Ignored**.
- Compose projects without PostgreSQL are listed under **Detected → Other Compose projects**.
- **Add project** takes one field, the path to a `docker-compose.yml` (or its directory) on the Docker host. It finds the Compose project started from that path, picks its PostgreSQL container, user and primary database, and creates the project with the global schedule, retention and compression. It fails if no started Compose project matches the path or the project has no PostgreSQL container.
- The trash button **moves a project to Ignored**. Its archives, jobs and Borg repo are kept, and later scans won't re-add it. Restore it from **Ignored**.
- Projects with backups turned off appear under the **Disabled** tab. Use the power button on a project card, or the **Disabled (no backups)** schedule option, to toggle them.
- Turn off auto-add in **Settings → Global defaults**.

Opt a container out of discovery with a label:

```yaml
labels:
  backup.ignore: "true"   # or: backup.enable: "false"
```

If a container is recreated, its ID changes. Backups and restores re-resolve the container by name and Compose labels automatically, and **Refresh container** on the project page fixes it by hand.

### Docker servers

**Local Docker** is added automatically from `DOCKER_SOCKET`. Add remote hosts on the **Servers** page:

- **SSH** — the simplest option: an IP/hostname, SSH username, and SSH password. Port defaults to `22`. The SSH user must be in the `docker` group (or otherwise allowed to use Docker). Passwords are encrypted at rest with `SECRETS_KEY`.
  - The dashboard keeps **one persistent SSH connection per server** (with keepalive and automatic reconnect) and opens a lightweight channel per Docker API call, instead of logging in for every request. Channels go straight to the remote `/var/run/docker.sock` via OpenSSH stream-local forwarding; if the server disallows that (`AllowStreamLocalForwarding no`), it falls back to `docker system dial-stdio` over the same connection.
  - The server's **SSH host key is pinned** on first connect (trust on first use) and shown on the server card. If the key ever changes, the connection is refused rather than sending the password to a possible impostor. After a legitimate reinstall, verify the new fingerprint (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the host) and use **Edit → Reset host key**. Changing the host or port resets it automatically.
- **TCP / TLS** — `http` on port 2375, or `https` on 2376 with an optional CA certificate, client certificate and key.
- Connections are tested before saving, and credentials are encrypted at rest with `SECRETS_KEY`
- Container lists and database sizes are cached per server (30 s / 2 min) and invalidated instantly by the Docker events stream, so dashboards that poll never hammer the remote host. **Rescan** always fetches live data.
- **Scan now** discovers and auto-adds a server's PostgreSQL projects immediately
- Removing a server deletes its project records after a second confirmation. Borg repositories stay on disk.

### Backup safety

Backups are designed to be read-only against your projects:

- The only commands run inside a source container are `pg_dumpall --globals-only` and `pg_dump -Fc`. No `INSERT`, `UPDATE`, `DELETE`, `DROP`, or other writes happen during a backup.
- Every discovery and backup session is opened with `default_transaction_read_only=on`, so PostgreSQL itself rejects any write, even one caused by a bug. Sessions are tagged `application_name=delta-postgres` so you can spot them in `pg_stat_activity`. Discovery queries also have a 30 s `statement_timeout`.
- **Canceling a running backup stops `pg_dump` inside the container** (SIGTERM, which ends its database session cleanly). Docker keeps an exec running after the client disconnects, so this is done explicitly; the same happens if the connection drops mid-dump, so no unattended dump is left running on the source host.
- Newly discovered or added projects are scheduled for the **next cron occurrence**; adding a project never starts an immediate backup.
- Only projects that are **enabled** and not **ignored** are considered. Disabled projects are never backed up.
- **One backup per Docker server runs at a time.** The concurrency setting caps total jobs, but a single source host never gets parallel dumps.
- `pg_dump` uses `--lock-wait-timeout=30s`, so it aborts rather than waiting behind a DDL lock and blocking your application.
- Restores are **manual only** and every restore requires typing `CONFIRM` in a warning modal (enforced by the API too). Importing a dump only adds it to the backups list, and nothing is restored on a schedule.
- Retention and pruning operate only inside the project's Borg repository. Source databases are never touched.

### Restore

Open a project and choose **Restore**:

1. Pick a backup. The dump for the project's primary database is selected from it automatically.
2. By default the restore goes into a new database named `restore_<db>_<date>`; existing databases are untouched.
3. Optionally enable **Overwrite** to drop the primary database and restore in place (connected clients are disconnected).
4. Click **Restore**. A warning modal shows the server, container, backup and target, and every restore (new database or overwrite) requires typing `CONFIRM`. The API enforces the same confirmation, so it can't be skipped by calling it directly.

The dump is extracted from Borg and restored with `pg_restore` (or `psql` for plain SQL) inside the container.

### Import and export

All transfers are per project and use PostgreSQL custom-format `.dump` files.

- **Take current snapshot** (project header) runs a live `pg_dump -Fc` of the project's default database and downloads it. Nothing is stored. Compression comes from the project's **Snapshot compression** setting (global default: `none`), with `none`, `gzip`, `lz4` and `zstd` available. The same setting is used when scheduled backups dump each database, so archive members are compressed inside the custom format.
- **Import dump file** (`+` in the **Backups** tab) accepts a single `.dump` file, validates the `PGDMP` header, and adds it to the project's **Backups** list. The exact filename is kept as the backup label. Nothing is restored automatically; restore it from the **Restore** tab like any other backup.
- **Download** on a backup row extracts the selected `databases/<name>.dump` and downloads it. If an archive contains multiple database dumps, a picker lists each `.dump`. The file is a standard custom-format `.dump` — any compression is inside the PostgreSQL archive — so `pg_restore` reads it directly. Archives created before the compression setting was applied may still contain uncompressed dumps.
- Imported rows show an **imported** pill. Use the pen icon on a backup row to rename its label inline; the internal Borg archive name stays stable.

A Borg archive is one backup run: it contains `globals.sql`, `manifest.json`, and one `databases/<name>.dump` per selected database. Projects that back up a single database therefore have exactly one `.dump` per archive. If the project's **Databases** setting lists multiple databases, the archive contains one `.dump` per database.

#### Command-line scripts

Two scripts in the project root work on local Docker PostgreSQL containers. They're meant for local use, so **they never ask for confirmation**: an existing target database is replaced or wiped straight away. Run either one with no arguments to pick from numbered menus, or pass the choices directly.

```bash
# Pick a dump (.dump with any compression, .sql or .sql.gz from this folder), a container
# and a target database (defaults to the name stored in the dump)
./pg_restore.sh
./pg_restore.sh orders.dump orders_restored          # skip the dump/database menus
./pg_restore.sh -c orders-db -j 4 orders.dump orders # parallel restore into a given container

# Drop and recreate a database empty, keeping its owner
./reset_database.sh
./reset_database.sh -c orders-db orders_restored
```

A menu is skipped when there's only one choice. If the target is DeltaPostgres's own database (the `dashboard-db` service), both scripts stop the dashboard first and start it again afterwards. After a wipe, run `docker compose exec dashboard npm run create-admin`. Borg repositories in `./backups` are not touched.

The target server must run the same or a newer PostgreSQL major version than the one that made the dump, and `lz4`/`zstd`-compressed dumps need PostgreSQL 16+.

Imported archives keep their original timestamps and are subject to retention. If an imported archive falls on the same day as an existing one, the next `borg prune` may remove one of them.

### Users and roles

`npm run create-admin` creates an **Administrator**. Administrators manage everyone else from **Users & roles** in the sidebar (or click your name, then the **Users** / **Roles** tabs).

- Every user has exactly one role. A role is a set of granular permissions, such as *View projects*, *Back up now*, *Take current snapshot*, *Restore snapshots*, *Delete snapshots*, *Manage servers* or *Change settings*. Sensitive ones are flagged in the role editor, and dependencies (for example *View projects*) are added automatically.
- Built-in roles: **Administrator** (always has every permission and can't be edited), **Operator** (day-to-day backups, with no delete, restore, settings or access management), and **Viewer** (read-only). A sample **Snapshot only** role can see projects and use **Take current snapshot**, nothing else. Create your own, or duplicate one as a starting point.
- Every API endpoint is checked on the server. Hidden buttons are a convenience, not the protection. Role changes apply immediately. Deactivating a user, resetting their password, or a user changing their own password signs that user out everywhere.
- Someone with *Manage users & roles* who isn't an Administrator can only grant permissions they hold themselves. Nobody can change their own role, deactivate or delete themselves, or remove the last active Administrator.
- Everyone can change their display name and password on the **My profile** tab.

## Configuration

Schedules, timezone, concurrency, retention, retry attempts/delay, compression (Borg archives and snapshot downloads), the notification webhook and auto-add are set on the dashboard's **Settings** page. The `.env` file holds secrets and ports only.

Global retry and compression values are inherited by all projects by default. A project can override them independently with the **Use global retry settings** and **Use global compression settings** checkboxes in its **Settings** tab.

Each project's **Settings → Schedule** dropdown also includes **Disabled (no backups)**. Selecting it disables the project, clears its next run, and cancels any queued backups. Pick a schedule or **Inherit global schedule** to re-enable it.

| Variable | Required | Purpose | Generate |
|---|---|---|---|
| `SESSION_SECRET` | Yes | Signs login cookies. Rotating it signs everyone out. | `openssl rand -hex 32` |
| `DASHBOARD_DB_PASSWORD` | Yes | Password for the dashboard's own Postgres | `openssl rand -hex 24` |
| `BORG_PASSPHRASE` | Yes | Encrypts every Borg repository. **Unrecoverable if lost.** | `openssl rand -hex 32` |
| `SECRETS_KEY` | Yes | Encrypts stored remote Docker SSH passwords and TLS credentials | `openssl rand -hex 32` |
| `COOKIE_SECURE` | No | Set to `true` when serving over HTTPS | `false` / `true` |
| `ALLOWED_HOSTS` | No | Comma-separated IPs/domains allowed in the `Host` header. Empty or `*` allows all. | `localhost,127.0.0.1` |
| `DASHBOARD_PORT` | No | Host port published by Compose | `8095` |

<details>
<summary><strong>Optional overrides</strong></summary>

| Variable | Default | Purpose |
|---|---|---|
| `APP_UID` / `APP_GID` | auto-detected | Runtime UID/GID (`id -u` / `id -g`) |
| `DOCKER_GID` | socket GID | Docker socket group (`stat -c '%g' /var/run/docker.sock`) |
| `PORT` | `8080` | Container HTTP port |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker socket path |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `DATABASE_URL` | built by Compose | External metadata database |
| `DATA_DIR` | `/data` | Runtime state directory |
| `BACKUP_ROOT` | `/backups` | Borg repository root |

The entrypoint starts as root only long enough to detect the owner of `./data` and the Docker socket group, fix ownership, and drop privileges. You only need `APP_UID`, `APP_GID` or `DOCKER_GID` for rootless Docker, a custom socket, or unusual host ownership.

</details>

<details>
<summary><strong>Secret handling</strong></summary>

- `.env` is gitignored. Keep it `chmod 600`.
- Changing `BORG_PASSPHRASE` doesn't re-encrypt existing repositories. Use `borg key export` for a portable key backup.
- `SECRETS_KEY` must stay stable. Changing it invalidates stored SSH passwords and TLS certificates, and you'll have to re-enter them on the **Servers** page.
- `DASHBOARD_DB_PASSWORD` must match the actual Postgres role. If you change it after the volume exists, update the role inside `dashboard-db` too.

</details>

<details>
<summary><strong>Data layout</strong></summary>

```text
data/
  logs/job-<id>.log
  secrets/session.secret
  secrets/borg.passphrase        # only when BORG_PASSPHRASE is not set
  staging/                       # temporary dumps, cleaned after each run
backups/
  <project-slug>/repo/           # local server
  servers/<server-slug>/<project-slug>/repo/   # remote servers
```

</details>

## Security

> [!WARNING]
> The dashboard has root-equivalent control over every Docker host it connects to. Don't expose it to the public internet.

- Keep it on a private network, a VPN, or behind a reverse proxy with authentication and TLS.
- Restrict which hostnames can reach the dashboard with `ALLOWED_HOSTS`. It accepts a comma-separated list of IPs and domains, matching Django semantics. Remove an IP or domain here to block requests that use it in the `Host` header. An empty value (or `*`) disables the check.
- The port is published on all interfaces by default so a reverse proxy or direct IP access can work. Use `ALLOWED_HOSTS` to gate access, and restrict the port in your cloud firewall or security group as well, since Docker port publishing bypasses `ufw`.
- Plain `http` Docker API access is unauthenticated. Prefer mutual TLS, or keep the API on a private network or WireGuard tunnel.
- Passwords are bcrypt-hashed in the metadata database. Sessions use an httpOnly JWT cookie that is re-validated against the user's current status and role on every request. Logins are rate limited, and logins plus user and role changes are audit logged.
- Access is role-based (see [Users and roles](#users-and-roles)). Every API route must declare its required permission, and the server refuses to start if one doesn't.

## Limits

- **One scheduler.** The in-process queue assumes a single dashboard replica.
- **One container per project.** A project maps to one PostgreSQL container, which can hold many databases.
- **Logical dumps only.** Consistency is per database, and there's no WAL or PITR.
- **Local disk.** Repositories live in `./backups`. Free space is shown in the health panel.

## Troubleshooting

<details>
<summary><code>No admin user configured</code> on the login page</summary>

```bash
docker compose exec dashboard npm run create-admin   # first user
docker compose exec dashboard npm run reset-admin    # forgotten password
```

</details>

<details>
<summary><code>permission denied</code> on <code>/var/run/docker.sock</code></summary>

The entrypoint detects the socket GID automatically. With a custom socket or rootless Docker, set `DOCKER_GID` and recreate the container. To check the runtime user:

```bash
docker compose exec dashboard sh -c 'grep -E "^(Uid|Gid|Groups)" /proc/1/status'
```

</details>

<details>
<summary><code>no such container</code> after recreating a Compose service</summary>

Backup and restore re-resolve the container by name, then by Compose project and service. Choose **Refresh container** on the project page to repair it by hand.

</details>

<details>
<summary>An archive disappears after prune</summary>

Retention may have pruned an imported archive that shared a day with another one. Refresh the archive list from **Restore** or **Backups → Sync** and choose an archive that still exists.

</details>

<details>
<summary><code>role ... does not exist</code> from <code>pg_dump</code></summary>

Set the project's PostgreSQL user in its settings, or make sure `POSTGRES_USER` is set on the container.

</details>

<details>
<summary>Borg lock errors</summary>

A previous run may still hold the lock. Check `docker compose logs dashboard`, then run `borg break-lock <repo>` inside the container.

</details>

<details>
<summary>A remote Docker server shows as offline</summary>

Check that the Docker Engine API is reachable from the dashboard container, that the host and port are right (22 for SSH, 2375 for `http`, 2376 for `https`), and that credentials or TLS certificates match. **Servers → Test** shows the exact error. For SSH, confirm the user is in the `docker` group: `ssh user@host 'docker version'`.

</details>

## Development

```bash
docker compose up -d dashboard-db          # metadata database only
npm install && npm --prefix web install

# Terminal 1: API on :8080
DATABASE_URL=postgres://dashboard:<password>@localhost:5432/backup_dashboard \
SESSION_SECRET=dev-secret BORG_PASSPHRASE=dev-passphrase \
npm run dev:server

# Terminal 2: Vite on :5173, proxies /api
npm run dev:web

# Terminal 3: create an admin (the API creates the schema on startup)
DATABASE_URL=postgres://dashboard:<password>@localhost:5432/backup_dashboard \
npm run create-admin:dev
```

`npm run build` builds both apps, and the API serves `web/dist` in production. `npm run typecheck` checks both.

```text
src/                 Fastify API, Docker and Borg services, scheduler, job queue
web/                 React 19 + Vite + Tailwind dashboard
assets/readme/       README artwork (generate.py rebuilds the SVGs)
Dockerfile           Multi-stage build: React, TypeScript and the Borg runtime
docker-compose.yml   Dashboard + metadata Postgres
```

<details>
<summary><strong>API overview</strong></summary>

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/auth/login` | Sign in |
| `GET` | `/api/health` | Docker, Borg, database and disk health |
| `GET` | `/api/stats` | Dashboard totals and chart data |
| `GET` | `/api/discovery` | Detected Compose projects (`?serverId=`) |
| `GET` | `/api/containers` | Containers for manual add (`?serverId=`) |
| `GET/POST` | `/api/servers` | List or add Docker servers |
| `PATCH/DELETE` | `/api/servers/:id` | Update or remove a Docker server |
| `POST` | `/api/servers/test` | Test a connection before saving |
| `POST` | `/api/servers/:id/test` | Test an existing server |
| `POST` | `/api/servers/:id/scan` | Discover and auto-add projects on a server |
| `GET/POST` | `/api/projects` | List or create projects (`?serverId=`) |
| `POST` | `/api/projects/from-compose` | Create a project from a compose file path (`{ path, serverId? }`) |
| `GET/PATCH/DELETE` | `/api/projects/:id` | Project details, update, remove |
| `POST` | `/api/projects/:id/backup` | Queue a manual backup |
| `POST` | `/api/backups` | Queue all enabled projects |
| `GET` | `/api/projects/:id/archives` | Archive catalog |
| `PATCH` | `/api/projects/:id/archives/:name` | Rename an archive label |
| `GET` | `/api/projects/:id/archives/:name/dump` | Download a database `.dump` from an archive |
| `POST` | `/api/projects/:id/archives/:name/verify` | Verify an archive (`borg check --verify-data`) |
| `POST` | `/api/projects/:id/restore` | Restore a database |
| `GET` | `/api/projects/:id/dump` | Take a live `.dump` snapshot |
| `POST` | `/api/projects/:id/import-dump` | Import a `.dump` file |
| `GET` | `/api/jobs` | Job history |
| `GET` | `/api/jobs/:id` | Job details and log tail |
| `GET/PATCH` | `/api/settings` | Global defaults |

</details>

## License

[MIT](LICENSE) © notzeman
