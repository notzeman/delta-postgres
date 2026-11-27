import fs from "fs";
import path from "path";
import { pipeline } from "stream/promises";
import { z } from "zod";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "./config";
import {
  pool,
  getProjects,
  getProject,
  getProjectBySlug,
  getArchives,
  getJobs,
  getJob,
  getSettings,
  setSetting,
  audit,
  getIgnoredProjects,
  countUsers,
  type Project,
} from "./db";
import {
  verifyCredentials,
  signSession,
  setSessionCookie,
  clearSessionCookie,
  currentUser,
  getActor,
  checkLoginRate,
  resetLoginRate,
  toSessionUser,
  hasPermission,
} from "./auth";
import { registerAccessApi } from "./accessRoutes";
import {
  isPostgresImage,
  dockerVersion,
  containerDatabases,
  execStream,
  PG_READ_ONLY_ENV,
} from "./docker";
import {
  discoverProjects,
  inspectForManualAdd,
  composeProjectSummary,
  findComposeProjectByPath,
  ComposeLookupError,
} from "./discovery";
import { cachedContainers, cachedPgInfo, forgetServer } from "./containerCache";
import { autoImportDiscoveredProjects } from "./autoDiscover";
import { resolveProjectContainer } from "./containerResolver";
import {
  listServers,
  getServer,
  getLocalServer,
  serverStatus,
  closeServerConnection,
  toPublicServer,
  type ServerRow,
} from "./servers";
import { encryptSecret } from "./secrets";
import {
  normalizeSnapshotCompression,
  resolveSnapshotCompression,
  snapshotCompressionArgs,
} from "./compression";
import {
  borgVersion,
  repoSizeBytes,
  invalidateRepoSize,
  repoPath,
  listArchiveFiles,
  listArchives,
  createArchive,
  deleteArchive,
  checkArchive,
  extractArchiveFile,
  restoreDatabase,
} from "./borg";
import {
  createJob,
  enqueueProject,
  enqueueAll,
  cancelJob,
  claimServerForDump,
  releaseServerForDump,
  readJobLog,
  runningJobCount,
  syncProjectArchives,
} from "./jobs";
import {
  computeNextRun,
  recomputeProjectSchedule,
  recomputeAllSchedules,
} from "./scheduler";
import { slugify, formatBytes, ensureDir, rmrf, fileSize, hashFile } from "./utils";

function sendError(reply: FastifyReply, code: number, message: string) {
  return reply.code(code).send({ error: message });
}

function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function projectId(request: FastifyRequest): number {
  const value = Number((request.params as any).id);
  return Number.isFinite(value) ? value : 0;
}

function archiveName(request: FastifyRequest): string {
  return decodeURIComponent((request.params as any).name);
}

async function requireProject(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<Project | null> {
  const project = await getProject(projectId(request));
  if (!project) {
    sendError(reply, 404, "Project not found");
    return null;
  }
  return project;
}

function queryServerId(request: FastifyRequest): number | undefined {
  const value = Number((request.query as any)?.serverId);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

async function requireServer(
  id: number,
  reply: FastifyReply,
): Promise<ServerRow | null> {
  const server = await getServer(id);
  if (!server) {
    sendError(reply, 404, "Docker server not found");
    return null;
  }
  return server;
}

function safeDbFile(db: string): string {
  return `databases/${db.replace(/[^a-zA-Z0-9_.-]/g, "_")}.dump`;
}

export async function registerApi(app: FastifyInstance): Promise<void> {
  // ---------- Auth ----------
  app.post("/api/auth/login", { config: { access: "public" } }, async (request, reply) => {
    const ip = request.ip;
    if (!checkLoginRate(ip)) {
      return sendError(reply, 429, "Too many login attempts. Try again in a minute.");
    }
    const users = await countUsers();
    if (users === 0) {
      return sendError(
        reply,
        503,
        "No admin user configured. Run: docker compose exec dashboard npm run create-admin",
      );
    }
    const body = z
      .object({ username: z.string().min(1), password: z.string().min(1) })
      .safeParse(request.body);
    if (!body.success) return sendError(reply, 400, "Username and password are required");
    const user = await verifyCredentials(body.data.username, body.data.password);
    if (!user) {
      audit("anonymous", "login.failed", body.data.username).catch(() => {});
      return sendError(reply, 401, "Invalid credentials");
    }
    resetLoginRate(ip);
    setSessionCookie(reply, signSession(user));
    await pool.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [user.id]);
    await audit(user.username, "login.success", user.username);
    return { user: toSessionUser(user) };
  });

  app.post("/api/auth/logout", { config: { access: "public" } }, async (request, reply) => {
    clearSessionCookie(reply);
    await audit(getActor(request), "logout");
    return { ok: true };
  });

  app.get("/api/auth/me", { config: { access: "public" } }, async (request) => {
    return { user: currentUser(request) };
  });

  registerAccessApi(app);

  // ---------- Health ----------
  app.get("/api/health", { config: { access: "public" } }, async () => {
    const settings = await getSettings();
    const checks: Record<string, unknown> = {
      time: new Date().toISOString(),
      appVersion: config.appVersion,
      timezone: String(settings.timezone || config.timezone),
      worker: {
        running: runningJobCount(),
        concurrency: Number(settings.concurrency || config.concurrency),
      },
    };
    try {
      await pool.query("SELECT 1");
      checks.database = { ok: true };
    } catch (error) {
      checks.database = { ok: false, error: String(error) };
    }
    try {
      checks.docker = { ok: true, ...(await dockerVersion()) };
    } catch (error) {
      checks.docker = { ok: false, error: String(error) };
    }
    try {
      checks.borg = { ok: true, version: await borgVersion() };
    } catch (error) {
      checks.borg = { ok: false, error: String(error) };
    }
    try {
      const stat: any = (fs as any).statfsSync(config.backupRoot);
      const total = Number(stat.blocks) * Number(stat.bsize);
      const free = Number(stat.bavail) * Number(stat.bsize);
      checks.disk = {
        ok: free > 1024 * 1024 * 1024,
        total,
        free,
        usedPct: total ? Math.round(((total - free) / total) * 100) : 0,
      };
    } catch (error) {
      checks.disk = { ok: false, error: String(error) };
    }
    return checks;
  });

  // ---------- Docker servers ----------
  app.get("/api/servers", { config: { access: ["servers.view", "projects.view"] } }, async () => {
    const servers = await listServers();
    const counts = await pool.query<{ server_id: number; count: string }>(
      `SELECT server_id, count(*)::text AS count FROM projects
       WHERE ignored = false GROUP BY server_id`,
    );
    const countMap = new Map(counts.rows.map((row) => [row.server_id, Number(row.count)]));
    const result = await Promise.all(
      servers.map(async (server) => {
        const status = server.enabled
          ? await serverStatus(server)
          : { online: false, error: "Disabled" };
        return {
          ...toPublicServer(server),
          status,
          projectCount: countMap.get(server.id) || 0,
        };
      }),
    );
    return { servers: result };
  });

  app.post("/api/servers", { config: { access: "servers.manage" } }, async (request, reply) => {
    const schema = z.object({
      name: z.string().min(1).max(80),
      type: z.enum(["local", "tcp", "ssh"]),
      protocol: z.enum(["socket", "http", "https", "ssh"]).optional(),
      host: z.string().nullable().optional(),
      port: z.number().int().min(1).max(65535).nullable().optional(),
      socketPath: z.string().nullable().optional(),
      sshUsername: z.string().nullable().optional(),
      sshPassword: z.string().nullable().optional(),
      tlsCa: z.string().nullable().optional(),
      tlsCert: z.string().nullable().optional(),
      tlsKey: z.string().nullable().optional(),
      tlsVerify: z.boolean().optional(),
      enabled: z.boolean().optional(),
      skipTest: z.boolean().optional(),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || "Invalid body");
    const body = parsed.data;

    if (body.type === "local") {
      const local = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM servers WHERE type = 'local'`,
      );
      if (Number(local.rows[0]?.count || 0) > 0) {
        return sendError(reply, 400, "A local Docker server already exists");
      }
    }
    if (body.type === "tcp" && !body.host) {
      return sendError(reply, 400, "Host is required for a TCP Docker server");
    }
    if (body.type === "ssh") {
      if (!body.host) return sendError(reply, 400, "Server IP or hostname is required");
      if (!body.sshUsername) return sendError(reply, 400, "SSH username is required");
      if (!body.sshPassword) return sendError(reply, 400, "SSH password is required");
    }

    const protocol =
      body.type === "local" ? "socket" : body.type === "ssh" ? "ssh" : body.protocol || "http";
    const port =
      body.type === "local"
        ? null
        : body.type === "ssh"
          ? body.port ?? 22
          : body.port ?? (protocol === "https" ? 2376 : 2375);
    const temp: ServerRow = {
      id: 0,
      name: body.name,
      slug: slugify(body.name),
      type: body.type,
      protocol,
      host: body.type === "tcp" || body.type === "ssh" ? body.host || null : null,
      port,
      socket_path: body.type === "local" ? body.socketPath || config.dockerSocket : null,
      ssh_username: body.type === "ssh" ? body.sshUsername || null : null,
      ssh_password: body.type === "ssh" ? body.sshPassword || null : null,
      tls_ca: body.tlsCa || null,
      tls_cert: body.tlsCert || null,
      tls_key: body.tlsKey || null,
      tls_verify: body.tlsVerify !== false,
      enabled: body.enabled !== false,
      ssh_host_key: null,
      created_at: "",
      updated_at: "",
    };

    let status: any = null;
    if (!body.skipTest) {
      status = await serverStatus(temp);
      if (!status.online) {
        return sendError(reply, 400, `Connection failed: ${status.error || "unknown error"}`);
      }
    }

    const existing = await pool.query<{ slug: string }>(`SELECT slug FROM servers`);
    const slugs = new Set(existing.rows.map((row) => row.slug));
    let slug = temp.slug;
    let suffix = 1;
    while (slugs.has(slug)) slug = `${temp.slug}-${suffix++}`;

    const { rows } = await pool.query<ServerRow>(
      `INSERT INTO servers(name, slug, type, protocol, host, port, socket_path,
         ssh_username, ssh_password, tls_ca, tls_cert, tls_key, tls_verify, enabled,
         ssh_host_key)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       RETURNING *`,
      [
        temp.name,
        slug,
        temp.type,
        temp.protocol,
        temp.host,
        temp.port,
        temp.socket_path,
        temp.ssh_username,
        encryptSecret(temp.ssh_password),
        encryptSecret(temp.tls_ca),
        encryptSecret(temp.tls_cert),
        encryptSecret(temp.tls_key),
        temp.tls_verify,
        temp.enabled,
        // Pin the host key seen during the connection test (trust on first use).
        temp.type === "ssh" ? status?.hostKey || null : null,
      ],
    );
    await audit(getActor(request), "server.create", slug, {
      type: temp.type,
      host: temp.host,
    });
    return reply.code(201).send({
      server: { ...toPublicServer(rows[0]), status: status || (await serverStatus(rows[0])) },
    });
  });

  app.patch("/api/servers/:id", { config: { access: "servers.manage" } }, async (request, reply) => {
    const id = Number((request.params as any).id);
    const server = await getServer(id);
    if (!server) return sendError(reply, 404, "Docker server not found");
    const schema = z.object({
      name: z.string().min(1).max(80).optional(),
      host: z.string().nullable().optional(),
      port: z.number().int().min(1).max(65535).nullable().optional(),
      protocol: z.enum(["socket", "http", "https", "ssh"]).optional(),
      socketPath: z.string().nullable().optional(),
      sshUsername: z.string().nullable().optional(),
      sshPassword: z.string().nullable().optional(),
      tlsCa: z.string().nullable().optional(),
      tlsCert: z.string().nullable().optional(),
      tlsKey: z.string().nullable().optional(),
      tlsVerify: z.boolean().optional(),
      enabled: z.boolean().optional(),
      resetHostKey: z.boolean().optional(),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || "Invalid body");
    const body: any = parsed.data;
    if (server.type === "local") {
      const forbidden = ["host", "port", "protocol", "socketPath", "sshUsername", "sshPassword", "tlsCa", "tlsCert", "tlsKey", "tlsVerify"];
      if (forbidden.some((key) => body[key] !== undefined)) {
        return sendError(reply, 400, "The local server connection cannot be changed");
      }
    }

    const updates: string[] = [];
    const params: any[] = [];
    const add = (column: string, value: any) => {
      params.push(value);
      updates.push(`${column} = $${params.length}`);
    };
    if (body.name !== undefined) add("name", body.name);
    if (body.host !== undefined) add("host", body.host);
    if (body.port !== undefined) add("port", body.port);
    if (body.protocol !== undefined) add("protocol", body.protocol);
    if (body.socketPath !== undefined) add("socket_path", body.socketPath);
    if (body.sshUsername !== undefined) add("ssh_username", body.sshUsername);
    if (body.sshPassword) add("ssh_password", encryptSecret(body.sshPassword));
    if (body.tlsCa !== undefined) add("tls_ca", body.tlsCa ? encryptSecret(body.tlsCa) : null);
    if (body.tlsCert !== undefined) add("tls_cert", body.tlsCert ? encryptSecret(body.tlsCert) : null);
    if (body.tlsKey !== undefined) add("tls_key", body.tlsKey ? encryptSecret(body.tlsKey) : null);
    if (body.tlsVerify !== undefined) add("tls_verify", body.tlsVerify);
    if (body.enabled !== undefined) add("enabled", body.enabled);
    // A different host (or an explicit reset) needs a freshly trusted host key.
    const hostChanged =
      (body.host !== undefined && body.host !== server.host) ||
      (body.port !== undefined && body.port !== server.port);
    const resetHostKey = Boolean(body.resetHostKey) || hostChanged;
    if (resetHostKey) add("ssh_host_key", null);
    if (!updates.length) {
      return { server: { ...toPublicServer(server), status: await serverStatus(server) } };
    }
    params.push(id);
    const { rows } = await pool.query<ServerRow>(
      `UPDATE servers SET ${updates.join(", ")}, updated_at = now()
       WHERE id = $${params.length} RETURNING *`,
      params,
    );
    // Reconnect so the next connection re-verifies (and re-pins) the host key.
    if (resetHostKey) closeServerConnection(server);
    // Settings changed: drop cached containers and restart the events watcher.
    forgetServer(id);
    const auditMeta: Record<string, any> = {};
    for (const [key, value] of Object.entries(body)) {
      if (["sshPassword", "tlsCa", "tlsCert", "tlsKey"].includes(key)) {
        auditMeta[key] = value ? "[redacted]" : null;
      } else {
        auditMeta[key] = value;
      }
    }
    await audit(getActor(request), "server.update", server.slug, auditMeta);
    return {
      server: { ...toPublicServer(rows[0]), status: await serverStatus(rows[0]) },
    };
  });

  app.delete("/api/servers/:id", { config: { access: "servers.manage" } }, async (request, reply) => {
    const id = Number((request.params as any).id);
    const server = await getServer(id);
    if (!server) return sendError(reply, 404, "Docker server not found");
    if (server.type === "local") return sendError(reply, 400, "The local server cannot be removed");
    const count = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM projects WHERE server_id = $1`,
      [id],
    );
    const projectCount = Number(count.rows[0]?.count || 0);
    const force = (request.query as any)?.force === "true";
    if (projectCount > 0 && !force) {
      return reply.code(409).send({
        error: `This server still has ${projectCount} project(s). Re-send with force=true to remove the server and its project records.`,
        projectCount,
      });
    }
    await pool.query(`DELETE FROM servers WHERE id = $1`, [id]);
    forgetServer(id);
    closeServerConnection(server);
    await audit(getActor(request), "server.delete", server.slug, { projectCount, force });
    return {
      ok: true,
      note: "Server removed. Project records were removed; Borg repository files were kept on disk.",
    };
  });

  app.post("/api/servers/test", { config: { access: "servers.manage" } }, async (request, reply) => {
    const schema = z.object({
      id: z.number().int().positive().optional(),
      type: z.enum(["local", "tcp", "ssh"]).default("tcp"),
      protocol: z.enum(["socket", "http", "https", "ssh"]).optional(),
      host: z.string().nullable().optional(),
      port: z.number().int().min(1).max(65535).nullable().optional(),
      socketPath: z.string().nullable().optional(),
      sshUsername: z.string().nullable().optional(),
      sshPassword: z.string().nullable().optional(),
      tlsCa: z.string().nullable().optional(),
      tlsCert: z.string().nullable().optional(),
      tlsKey: z.string().nullable().optional(),
      tlsVerify: z.boolean().optional(),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || "Invalid body");
    const body = parsed.data;
    let sshPassword = body.sshPassword || null;
    if (body.type === "ssh" && !sshPassword && body.id) {
      const stored = await getServer(body.id);
      if (stored?.type === "ssh") {
        sshPassword = stored.ssh_password;
        if (!body.sshUsername) body.sshUsername = stored.ssh_username;
        if (!body.host) body.host = stored.host;
      }
    }
    if (body.type === "ssh" && (!body.host || !body.sshUsername || !sshPassword)) {
      return sendError(reply, 400, "SSH requires host, username, and password");
    }
    const protocol =
      body.type === "local" ? "socket" : body.type === "ssh" ? "ssh" : body.protocol || "http";
    const temp: ServerRow = {
      id: 0,
      name: "test",
      slug: "test",
      type: body.type,
      protocol,
      host: body.type === "tcp" || body.type === "ssh" ? body.host || null : null,
      port:
        body.type === "local"
          ? null
          : body.type === "ssh"
            ? body.port ?? 22
            : body.port ?? (protocol === "https" ? 2376 : 2375),
      socket_path: body.type === "local" ? body.socketPath || config.dockerSocket : null,
      ssh_username: body.type === "ssh" ? body.sshUsername || null : null,
      ssh_password: body.type === "ssh" ? sshPassword : null,
      tls_ca: body.tlsCa || null,
      tls_cert: body.tlsCert || null,
      tls_key: body.tlsKey || null,
      tls_verify: body.tlsVerify !== false,
      enabled: true,
      ssh_host_key: null,
      created_at: "",
      updated_at: "",
    };
    // Testing a saved SSH server at the same address: verify its pinned host key.
    if (temp.type === "ssh" && body.id) {
      const stored = await getServer(body.id);
      if (stored?.ssh_host_key && stored.host === temp.host && (stored.port || 22) === temp.port) {
        temp.ssh_host_key = stored.ssh_host_key;
      }
    }
    const status = await serverStatus(temp);
    return status;
  });

  app.post("/api/servers/:id/test", { config: { access: "servers.manage" } }, async (request, reply) => {
    const server = await getServer(Number((request.params as any).id));
    if (!server) return sendError(reply, 404, "Docker server not found");
    return serverStatus(server);
  });

  app.post("/api/servers/:id/scan", { config: { access: "servers.scan" } }, async (request, reply) => {
    const server = await getServer(Number((request.params as any).id));
    if (!server) return sendError(reply, 404, "Docker server not found");
    try {
      const discovered = await discoverProjects(server, undefined, { fresh: true });
      const added = await autoImportDiscoveredProjects(discovered);
      return {
        ok: true,
        added,
        projects: await getProjects(server.id),
      };
    } catch (error) {
      return sendError(
        reply,
        500,
        error instanceof Error ? error.message : "Scan failed",
      );
    }
  });

  // ---------- Stats ----------
  app.get("/api/stats", { config: { access: "overview.view" } }, async (request) => {
    const serverId = queryServerId(request);
    const projects = await getProjects(serverId);
    const projectIds = projects.map((p) => p.id);
    const filterIds = serverId ? projectIds : null;
    const settings = await getSettings();
    const timezone = String(settings.timezone || config.timezone);
    const [allJobs, totals, lastSuccess, last24, daily] = await Promise.all([
      getJobs(200),
      pool.query<{
        archives: string;
        original: string;
        deduplicated: string;
        compressed: string;
      }>(
        `SELECT count(*)::text AS archives,
                COALESCE(sum(original_size), 0)::text AS original,
                COALESCE(sum(deduplicated_size), 0)::text AS deduplicated,
                COALESCE(sum(size_bytes), 0)::text AS compressed
         FROM archives
         WHERE ($1::int[] IS NULL OR project_id = ANY($1::int[]))`,
        [filterIds],
      ),
      pool.query<{ at: string | null }>(
        `SELECT max(finished_at) AS at FROM backup_jobs
         WHERE status = 'success'
           AND ($1::int[] IS NULL OR project_id = ANY($1::int[]))`,
        [filterIds],
      ),
      pool.query<{ status: string; count: string }>(
        `SELECT status, count(*)::text AS count FROM backup_jobs
         WHERE created_at > now() - interval '24 hours'
           AND ($1::int[] IS NULL OR project_id = ANY($1::int[]))
         GROUP BY status`,
        [filterIds],
      ),
      // One point per day (in the configured timezone) across all selected projects.
      // float8 casts make pg return numbers instead of BIGINT strings.
      pool.query<{ day: string; archives: number; original_size: number; deduplicated_size: number }>(
        `SELECT to_char((a.created_at AT TIME ZONE $2)::date, 'YYYY-MM-DD') AS day,
                count(*)::int AS archives,
                coalesce(sum(a.original_size), 0)::float8 AS original_size,
                coalesce(sum(a.deduplicated_size), 0)::float8 AS deduplicated_size
         FROM archives a
         WHERE ($1::int[] IS NULL OR a.project_id = ANY($1::int[]))
           AND a.created_at >= now() - interval '30 days'
         GROUP BY 1
         ORDER BY 1`,
        [filterIds, timezone],
      ),
    ]);
    const jobs = allJobs
      .filter((job) => !serverId || projectIds.includes(job.project_id))
      .slice(0, 12);
    return {
      serverId: serverId || null,
      projects: {
        total: projects.length,
        enabled: projects.filter((p) => p.enabled).length,
        failing: projects.filter((p) => p.last_status === "failed").length,
      },
      archives: Number(totals.rows[0]?.archives || 0),
      originalBytes: Number(totals.rows[0]?.original || 0),
      deduplicatedBytes: Number(totals.rows[0]?.deduplicated || 0),
      compressedBytes: Number(totals.rows[0]?.compressed || 0),
      lastSuccessAt: lastSuccess.rows[0]?.at || null,
      last24: Object.fromEntries(last24.rows.map((r) => [r.status, Number(r.count)])),
      recentJobs: jobs,
      storageDaily: daily.rows,
    };
  });

  app.get("/api/stats/repo-size", { config: { access: "overview.view" } }, async (request) => {
    const serverId = queryServerId(request);
    const projects = await getProjects(serverId);
    const sizes = await Promise.all(projects.map((project) => repoSizeBytes(project)));
    return { repoBytes: sizes.reduce((total, size) => total + size, 0) };
  });

  // ---------- Discovery ----------
  app.get("/api/discovery", { config: { access: "projects.view" } }, async (request) => {
    const serverId = queryServerId(request);
    // "Rescan" asks for live data; background loads may use the cache.
    const fresh = (request.query as any)?.refresh === "1";
    let servers = await listServers();
    servers = serverId
      ? servers.filter((server) => server.id === serverId)
      : servers.filter((server) => server.enabled);
    const settings = await getSettings();
    const managed = await getProjects(serverId);
    const managedKeys = new Set(managed.map((p) => `${p.server_id}:${p.slug}`));

    const allDiscovered: any[] = [];
    let autoAdded = 0;
    let composeProjects: any[] = [];
    let total = 0;
    let withPostgres = 0;

    for (const server of servers) {
      try {
        // List the server's containers once and reuse it for every step below.
        const containers = await cachedContainers(server, { fresh });
        let discovered = await discoverProjects(server, containers, { fresh });
        const added = await autoImportDiscoveredProjects(discovered);
        // Re-run only to link the newly added projects; psql results are cached.
        if (added > 0) discovered = await discoverProjects(server, containers);
        autoAdded += added;
        allDiscovered.push(...discovered);
        const compose = await composeProjectSummary(server, containers);
        composeProjects.push(...compose.projects);
        total += compose.total;
        withPostgres += compose.withPostgres;
      } catch (error) {
        request.log.error(error, `Discovery failed for server ${server.name}`);
      }
    }

    return {
      projects: allDiscovered.map((p) => ({
        ...p,
        canAdd: !p.managedProjectId && !p.ignored,
        alreadyManaged: p.managedProjectId
          ? true
          : managedKeys.has(`${p.serverId}:${slugify(p.name)}`),
      })),
      autoAdded,
      autoAddProjects: settings.autoAddProjects !== false,
      composeProjects,
      summary: { total, withPostgres },
      servers: servers.map(toPublicServer),
    };
  });

  app.post("/api/discovery/ignore", { config: { access: "projects.edit" } }, async (request, reply) => {
    const body = z
      .object({
        serverId: z.number().int().positive(),
        composeProject: z.string().min(1),
        ignore: z.boolean(),
      })
      .safeParse(request.body);
    if (!body.success) return sendError(reply, 400, "serverId, composeProject and ignore are required");
    const server = await requireServer(body.data.serverId, reply);
    if (!server) return;
    if (body.data.ignore) {
      await pool.query(
        `INSERT INTO ignored_projects(server_id, compose_project) VALUES($1, $2)
         ON CONFLICT DO NOTHING`,
        [server.id, body.data.composeProject],
      );
    } else {
      await pool.query(
        `DELETE FROM ignored_projects WHERE server_id = $1 AND compose_project = $2`,
        [server.id, body.data.composeProject],
      );
    }
    await audit(
      getActor(request),
      body.data.ignore ? "discovery.ignore" : "discovery.unignore",
      `${server.slug}/${body.data.composeProject}`,
    );
    return { ok: true };
  });

  app.get("/api/containers", { config: { access: "projects.create" } }, async (request, reply) => {
    const serverId = queryServerId(request);
    const server = serverId ? await getServer(serverId) : await getLocalServer();
    if (!server) return sendError(reply, 404, "Docker server not found");
    const containers = await cachedContainers(server);
    return {
      serverId: server.id,
      containers: containers
        .filter((c) => c.labels["backup.ignore"] !== "true")
        .map((c) => ({
          id: c.id,
          name: c.name,
          image: c.image,
          state: c.state,
          composeProject: c.composeProject,
          composeService: c.composeService,
          isPostgres: isPostgresImage(c.image),
          pgUser: c.env.POSTGRES_USER || "postgres",
          pgDefaultDb: c.env.POSTGRES_DB || null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  });

  app.post("/api/projects/inspect", { config: { access: "projects.create" } }, async (request, reply) => {
    const body = z
      .object({
        container: z.string().min(1),
        serverId: z.number().int().positive().optional(),
      })
      .safeParse(request.body);
    if (!body.success) return sendError(reply, 400, "Container is required");
    const server = body.data.serverId
      ? await getServer(body.data.serverId)
      : await getLocalServer();
    if (!server) return sendError(reply, 404, "Docker server not found");
    try {
      const info = await inspectForManualAdd(body.data.container, server);
      return {
        serverId: server.id,
        serverName: server.name,
        container: {
          id: info.container.id,
          name: info.container.name,
          image: info.container.image,
          state: info.container.state,
          composeProject: info.container.composeProject,
        },
        isPostgres: info.isPostgres,
        pgUser: info.pgUser,
        pgDefaultDb: info.pgDefaultDb,
        databases: info.databases,
        pgVersion: info.pgVersion,
        error: info.error,
      };
    } catch (error) {
      return sendError(reply, 404, error instanceof Error ? error.message : "Container not found");
    }
  });

  // ---------- Projects ----------
  app.get("/api/projects", { config: { access: "projects.view" } }, async (request) => {
    const serverId = queryServerId(request);
    const includeIgnored = (request.query as any)?.includeIgnored === "1";
    const projects = await getProjects(serverId, includeIgnored);
    const servers = await listServers();
    const serverMap = new Map(servers.map((server) => [server.id, server]));
    const containersByServer = new Map<number, any[]>();
    await Promise.all(
      [...new Set(projects.map((project) => project.server_id))].map(async (id) => {
        const server = serverMap.get(id);
        if (!server) return;
        containersByServer.set(id, await cachedContainers(server).catch(() => []));
      }),
    );
    const result = await Promise.all(
      projects.map(async (project) => {
        const containers = containersByServer.get(project.server_id) || [];
        const byId = new Map(containers.map((c) => [c.id, c]));
        const byName = new Map(containers.map((c) => [c.name, c]));
        const container =
          (project.container_id ? byId.get(project.container_id) : undefined) ||
          (project.container_name ? byName.get(project.container_name) : undefined);
        const [archives, lastJob, repoBytes] = await Promise.all([
          pool.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM archives WHERE project_id = $1`,
            [project.id],
          ),
          pool.query(
            `SELECT id, status, trigger, started_at, finished_at, error, size_bytes
             FROM backup_jobs WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1`,
            [project.id],
          ),
          repoSizeBytes(project),
        ]);
        return {
          ...project,
          repoBytes,
          repoPath: repoPath(project),
          archiveCount: Number(archives.rows[0]?.count || 0),
          containerState: container?.state || "missing",
          containerImage: container?.image || project.container_image,
          lastJob: lastJob.rows[0] || null,
        };
      }),
    );
    return { projects: result };
  });

  app.post("/api/projects", { config: { access: "projects.create" } }, async (request, reply) => {
    const schema = z.object({
      name: z.string().min(1).max(120),
      serverId: z.number().int().positive().optional(),
      containerId: z.string().optional(),
      containerName: z.string().optional(),
      pgUser: z.string().optional(),
      pgDefaultDb: z.string().nullable().optional(),
      databases: z.array(z.string()).nullable().optional(),
      scheduleCron: z.string().nullable().optional(),
      keepDaily: z.number().int().min(0).nullable().optional(),
      keepWeekly: z.number().int().min(0).nullable().optional(),
      keepMonthly: z.number().int().min(0).nullable().optional(),
      compression: z.string().optional(),
      snapshotCompression: z.string().nullable().optional(),
      notes: z.string().nullable().optional(),
      force: z.boolean().optional(),
      source: z.string().optional(),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || "Invalid body");
    const body = parsed.data;
    const ref = body.containerId || body.containerName;
    if (!ref) return sendError(reply, 400, "A container is required");
    let snapshotCompression: string | null = null;
    if (body.snapshotCompression !== undefined && body.snapshotCompression !== null) {
      snapshotCompression = normalizeSnapshotCompression(body.snapshotCompression);
      if (!snapshotCompression) return sendError(reply, 400, "Invalid snapshot compression");
    }
    const server = body.serverId
      ? await getServer(body.serverId)
      : await getLocalServer();
    if (!server) return sendError(reply, 404, "Docker server not found");

    let info;
    try {
      info = await inspectForManualAdd(ref, server);
    } catch (error) {
      return sendError(reply, 404, error instanceof Error ? error.message : "Container not found");
    }
    if (!info.isPostgres && !body.force) {
      return sendError(
        reply,
        400,
        "Container does not look like a PostgreSQL container. Use force=true to add it anyway.",
      );
    }
    const pgUser = body.pgUser || info.pgUser;
    const settings = await getSettings();
    const timezone = String(settings.timezone || config.timezone);
    const cron = body.scheduleCron || String(settings.globalCron || config.defaultCron);
    if (computeNextRun(cron, new Date(), timezone) === null) {
      return sendError(reply, 400, "Invalid cron expression");
    }

    let slug = slugify(body.name);
    const existing = await getProjectBySlug(slug, server.id);
    if (existing) slug = `${slug}-${Date.now().toString(36).slice(-4)}`;

    const { rows } = await pool.query<Project>(
      `INSERT INTO projects(name, slug, source, enabled, server_id, container_id,
        container_name, container_image, compose_project, pg_user, pg_default_db,
        databases, schedule_cron, keep_daily, keep_weekly, keep_monthly, compression,
        snapshot_compression, notes, next_run_at)
       VALUES($1,$2,$3,true,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING *`,
      [
        body.name,
        slug,
        body.source || "manual",
        server.id,
        info.container.id,
        info.container.name,
        info.container.image,
        info.container.composeProject,
        pgUser,
        body.pgDefaultDb ?? info.pgDefaultDb,
        body.databases ? JSON.stringify(body.databases) : null,
        body.scheduleCron ?? null,
        body.keepDaily ?? null,
        body.keepWeekly ?? null,
        body.keepMonthly ?? null,
        body.compression ?? null,
        snapshotCompression,
        body.notes ?? null,
        computeNextRun(cron, new Date(), timezone),
      ],
    );
    await audit(getActor(request), "project.create", rows[0].slug, {
      container: info.container.name,
      server: server.name,
    });
    // A manually created project should override a previous "ignore" decision.
    for (const key of [info.container.composeProject, info.container.name].filter(Boolean)) {
      await pool.query(
        `DELETE FROM ignored_projects WHERE server_id = $1 AND compose_project = $2`,
        [server.id, key],
      );
    }
    const created = await getProject(rows[0].id);
    return reply.code(201).send({ project: created || rows[0] });
  });

  /**
   * One-field add: locate the compose project started from a compose file path,
   * pick its PostgreSQL container and create the project with global settings.
   */
  app.post("/api/projects/from-compose", { config: { access: "projects.create" } }, async (request, reply) => {
    const body = z
      .object({
        path: z.string().trim().min(1).max(1024),
        serverId: z.number().int().positive().optional(),
      })
      .safeParse(request.body);
    if (!body.success) return sendError(reply, 400, "The path to a docker-compose file is required");

    let servers = await listServers();
    servers = body.data.serverId
      ? servers.filter((server) => server.id === body.data.serverId)
      : servers.filter((server) => server.enabled);
    if (servers.length === 0) return sendError(reply, 404, "Docker server not found");

    let item;
    try {
      item = await findComposeProjectByPath(body.data.path, servers);
    } catch (error) {
      if (error instanceof ComposeLookupError) return sendError(reply, error.statusCode, error.message);
      throw error;
    }

    if (item.managedProjectId) {
      const existing = await getProject(item.managedProjectId);
      return sendError(
        reply,
        409,
        `${item.name} on ${item.serverName} is already managed as "${existing?.name || item.name}"`,
      );
    }

    const primary = item.containers.find((c) => c.state === "running") || item.containers[0];
    const settings = await getSettings();
    const timezone = String(settings.timezone || config.timezone);
    const cron = String(settings.globalCron || config.defaultCron);

    let slug = slugify(item.name);
    if (await getProjectBySlug(slug, item.serverId)) {
      slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
    }

    // Schedule, retention and compression stay NULL so the project follows the
    // global settings; databases NULL backs up the container's primary database.
    const { rows } = await pool.query<Project>(
      `INSERT INTO projects(name, slug, source, enabled, server_id, container_id,
        container_name, container_image, compose_project, pg_user, pg_default_db,
        databases, schedule_cron, notes, next_run_at)
       VALUES($1,$2,'manual',$3,$4,$5,$6,$7,$8,$9,$10,NULL,NULL,$11,$12)
       RETURNING *`,
      [
        item.name,
        slug,
        item.containers.some((c) => c.state === "running"),
        item.serverId,
        primary.id,
        primary.name,
        primary.image,
        item.composeProject,
        primary.pgUser,
        primary.pgDefaultDb,
        `Added from ${body.data.path}`,
        computeNextRun(cron, new Date(), timezone),
      ],
    );
    await audit(getActor(request), "project.create", rows[0].slug, {
      container: primary.name,
      composeProject: item.composeProject,
      composePath: body.data.path,
      server: item.serverName,
    });
    // Adding by hand overrides a previous "ignore" decision.
    for (const key of [item.composeProject, primary.name].filter(Boolean)) {
      await pool.query(
        `DELETE FROM ignored_projects WHERE server_id = $1 AND compose_project = $2`,
        [item.serverId, key],
      );
    }
    const created = await getProject(rows[0].id);
    return reply.code(201).send({ project: created || rows[0] });
  });

  app.get("/api/projects/:id", { config: { access: "projects.view" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const archives = await getArchives(project.id);
    const jobs = await pool.query(
      `SELECT * FROM backup_jobs WHERE project_id = $1 ORDER BY created_at DESC LIMIT 30`,
      [project.id],
    );
    let container: any = null;
    let liveDatabases: Array<{ name: string; sizeBytes: number }> = [];
    let version = "";
    let resolvedProject = project;
    const server = await getServer(project.server_id);
    try {
      const result = await resolveProjectContainer(project, server!);
      container = result.container;
      if (result.changed) {
        resolvedProject = (await getProject(project.id)) || project;
      }
      if (container.state === "running") {
        // This page polls every 15s; never run psql on the source that often.
        const info = await cachedPgInfo(server!, container.id, project.pg_user);
        liveDatabases = info.databases;
        version = info.version;
      }
    } catch {
      /* container may be missing */
    }
    return {
      project: { ...resolvedProject, repoBytes: await repoSizeBytes(resolvedProject) },
      server: server ? toPublicServer(server) : null,
      archives,
      jobs: jobs.rows,
      container: container
        ? {
            id: container.id,
            name: container.name,
            image: container.image,
            state: container.state,
            composeProject: container.composeProject,
            workingDir: container.workingDir || null,
            databases: liveDatabases,
            pgVersion: version,
          }
        : null,
    };
  });

  app.patch("/api/projects/:id", { config: { access: "projects.edit" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const schema = z.object({
      name: z.string().min(1).max(120).optional(),
      enabled: z.boolean().optional(),
      ignored: z.boolean().optional(),
      pgUser: z.string().optional(),
      pgDefaultDb: z.string().nullable().optional(),
      databases: z.array(z.string()).nullable().optional(),
      scheduleCron: z.string().nullable().optional(),
      keepDaily: z.number().int().min(0).nullable().optional(),
      keepWeekly: z.number().int().min(0).nullable().optional(),
      keepMonthly: z.number().int().min(0).nullable().optional(),
      maxRetries: z.number().int().min(0).max(10).nullable().optional(),
      retryDelayMinutes: z.number().int().min(1).max(1440).nullable().optional(),
      compression: z.string().nullable().optional(),
      snapshotCompression: z.string().nullable().optional(),
      notes: z.string().nullable().optional(),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || "Invalid body");
    const body = parsed.data;
    let snapshotCompression: string | null | undefined = body.snapshotCompression;
    if (snapshotCompression !== undefined && snapshotCompression !== null) {
      snapshotCompression = normalizeSnapshotCompression(snapshotCompression);
      if (!snapshotCompression) return sendError(reply, 400, "Invalid snapshot compression");
    }
    const settings = await getSettings();
    const timezone = String(settings.timezone || config.timezone);
    if (body.scheduleCron && computeNextRun(body.scheduleCron, new Date(), timezone) === null) {
      return sendError(reply, 400, "Invalid cron expression");
    }
    const willBeEnabled = body.enabled === undefined ? project.enabled : body.enabled;
    const effectiveCron =
      (body.scheduleCron === undefined ? project.schedule_cron : body.scheduleCron) ||
      String(settings.globalCron || config.defaultCron);
    let nextRun: string | Date | null = project.next_run_at;
    if (!willBeEnabled) {
      // A disabled project must never be picked up by the scheduler.
      nextRun = null;
    } else if (body.scheduleCron !== undefined) {
      nextRun = computeNextRun(effectiveCron, new Date(), timezone);
    } else if (body.enabled === true && !project.enabled) {
      // Re-enabling without changing the schedule: start from the next occurrence.
      nextRun = computeNextRun(effectiveCron, new Date(), timezone);
    }

    const { rows } = await pool.query<Project>(
      `UPDATE projects SET
        name = $1, enabled = $2, pg_user = $3, pg_default_db = $4,
        databases = $5, schedule_cron = $6, keep_daily = $7, keep_weekly = $8,
        keep_monthly = $9, compression = $10, snapshot_compression = $11, notes = $12,
        next_run_at = $13, ignored = $14, max_retries = $15, retry_delay_minutes = $16,
        updated_at = now()
       WHERE id = $17 RETURNING *`,
      [
        body.name ?? project.name,
        body.enabled ?? project.enabled,
        body.pgUser ?? project.pg_user,
        body.pgDefaultDb === undefined ? project.pg_default_db : body.pgDefaultDb,
        body.databases === undefined
          ? project.databases
            ? JSON.stringify(project.databases)
            : null
          : body.databases
            ? JSON.stringify(body.databases)
            : null,
        body.scheduleCron === undefined ? project.schedule_cron : body.scheduleCron,
        body.keepDaily === undefined ? project.keep_daily : body.keepDaily,
        body.keepWeekly === undefined ? project.keep_weekly : body.keepWeekly,
        body.keepMonthly === undefined ? project.keep_monthly : body.keepMonthly,
        body.compression === undefined ? project.compression : body.compression,
        snapshotCompression === undefined ? project.snapshot_compression : snapshotCompression,
        body.notes === undefined ? project.notes : body.notes,
        nextRun,
        body.ignored === undefined ? project.ignored : body.ignored,
        body.maxRetries === undefined ? project.max_retries : body.maxRetries,
        body.retryDelayMinutes === undefined
          ? project.retry_delay_minutes
          : body.retryDelayMinutes,
        project.id,
      ],
    );
    if (!willBeEnabled && project.enabled) {
      // Do not let an already-queued backup start after the project is disabled.
      const pending = await pool.query<{ id: number }>(
        `SELECT id FROM backup_jobs WHERE project_id = $1 AND status = 'queued'`,
        [project.id],
      );
      for (const row of pending.rows) cancelJob(row.id);
    }
    const ignoreKey = project.compose_project || project.container_name;
    if (body.ignored === false) {
      if (ignoreKey) {
        await pool.query(
          `DELETE FROM ignored_projects WHERE server_id = $1 AND compose_project = $2`,
          [project.server_id, ignoreKey],
        );
      }
      await recomputeProjectSchedule(project.id);
    } else if (body.ignored === true && ignoreKey) {
      await pool.query(
        `INSERT INTO ignored_projects(server_id, compose_project) VALUES($1, $2)
         ON CONFLICT DO NOTHING`,
        [project.server_id, ignoreKey],
      );
    }
    await audit(getActor(request), "project.update", project.slug, body);
    const updated = await getProject(project.id);
    return { project: updated || rows[0] };
  });

  app.delete("/api/projects/:id", { config: { access: "projects.delete" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    // Soft-delete: keep the project, archives, jobs, and repository so it can
    // be restored from the Ignored section.
    await pool.query(
      `UPDATE projects SET ignored = true, updated_at = now() WHERE id = $1`,
      [project.id],
    );
    // Remember the decision so auto-discovery does not re-add it.
    const ignoreKey = project.compose_project || project.container_name;
    if (ignoreKey) {
      await pool.query(
        `INSERT INTO ignored_projects(server_id, compose_project) VALUES($1, $2)
         ON CONFLICT DO NOTHING`,
        [project.server_id, ignoreKey],
      );
    }
    await audit(getActor(request), "project.ignore", project.slug, {
      ignored: ignoreKey ? [ignoreKey] : [],
    });
    return {
      ok: true,
      note: "Project moved to Ignored. Its archives, jobs, and Borg repository were kept.",
    };
  });

  app.post("/api/projects/:id/refresh-container", { config: { access: "projects.edit" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const server = await getServer(project.server_id);
    if (!server) return sendError(reply, 404, "Docker server not found");
    try {
      const result = await resolveProjectContainer(project, server);
      await audit(getActor(request), "project.refresh_container", project.slug, {
        previous: result.previous,
        current: { id: result.container.id, name: result.container.name },
        changed: result.changed,
      });
      const updated = await getProject(project.id);
      return {
        ok: true,
        changed: result.changed,
        previous: result.previous,
        container: {
          id: result.container.id,
          name: result.container.name,
          image: result.container.image,
          state: result.container.state,
          composeProject: result.container.composeProject,
        },
        project: updated,
      };
    } catch (error) {
      return sendError(
        reply,
        404,
        error instanceof Error ? error.message : "No matching container found",
      );
    }
  });

  // ---------- Backups ----------
  app.post("/api/projects/:id/backup", { config: { access: "backups.run" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    if (project.ignored) return sendError(reply, 400, "Project is in the Ignored section. Restore it first.");
    if (!project.enabled) return sendError(reply, 400, "Project is disabled");
    const job = await createJob(project.id, "manual");
    await audit(getActor(request), "backup.manual", project.slug, { job: job.id });
    return reply.code(202).send({ job });
  });

  app.post("/api/backups", { config: { access: "backups.runAll" } }, async (request) => {
    const body = z
      .object({ serverId: z.number().int().positive().optional() })
      .safeParse(request.body || {});
    const serverId = body.success ? body.data.serverId : undefined;
    const jobs = await enqueueAll("manual", serverId);
    await audit(getActor(request), "backup.manual.all", undefined, {
      jobs: jobs.length,
      serverId: serverId || null,
    });
    return { jobs };
  });

  app.get("/api/jobs", { config: { access: "jobs.view" } }, async (request) => {
    const query = request.query as any;
    const limit = Math.min(Number(query.limit || 100), 500);
    return { jobs: await getJobs(limit) };
  });

  app.get("/api/jobs/:id", { config: { access: "jobs.view" } }, async (request, reply) => {
    const job = await getJob(Number((request.params as any).id));
    if (!job) return sendError(reply, 404, "Job not found");
    return { job, log: readJobLog(job.id) };
  });

  app.get("/api/jobs/:id/log", { config: { access: "jobs.view" } }, async (request, reply) => {
    const job = await getJob(Number((request.params as any).id));
    if (!job) return sendError(reply, 404, "Job not found");
    return { log: readJobLog(job.id) };
  });

  app.post("/api/jobs/:id/cancel", { config: { access: "jobs.cancel" } }, async (request, reply) => {
    const id = Number((request.params as any).id);
    const job = await getJob(id);
    if (!job) return sendError(reply, 404, "Job not found");
    cancelJob(id);
    await audit(getActor(request), "job.cancel", String(id));
    return { ok: true };
  });

  // ---------- Archives ----------
  app.get("/api/projects/:id/archives", { config: { access: "projects.view" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const query = request.query as any;
    if (query.sync === "1") {
      try {
        await syncProjectArchives(project);
      } catch (error) {
        return sendError(reply, 500, error instanceof Error ? error.message : "Sync failed");
      }
    }
    return { archives: await getArchives(project.id) };
  });

  app.post("/api/projects/:id/archives/sync", { config: { access: "projects.view" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    try {
      await syncProjectArchives(project);
      return { archives: await getArchives(project.id) };
    } catch (error) {
      return sendError(reply, 500, error instanceof Error ? error.message : "Sync failed");
    }
  });

  app.get("/api/projects/:id/archives/:name/files", { config: { access: "projects.view" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const name = archiveName(request);
    try {
      return { files: await listArchiveFiles(project, name) };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to list archive";
      if (/does not exist|not found|no archive/i.test(message)) {
        await pool.query(`DELETE FROM archives WHERE project_id = $1 AND name = $2`, [
          project.id,
          name,
        ]);
        return sendError(
          reply,
          404,
          "Archive is no longer in the Borg repository. Refresh the archive list and choose another archive.",
        );
      }
      return sendError(reply, 500, message);
    }
  });

  app.get("/api/projects/:id/archives/:name/databases", { config: { access: "projects.view" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const name = archiveName(request);
    try {
      const files = await listArchiveFiles(project, name);
      const databases = files
        .map((file) => ({
          ...file,
          path: file.path.replace(/^\.\//, ""),
        }))
        .filter(
          (file) =>
            file.type === "file" &&
            /^databases\/.+\.(dump|sql|backup|tar)$/i.test(file.path),
        )
        .map((file) => {
          const base = file.path.slice("databases/".length);
          const ext = (base.split(".").pop() || "").toLowerCase();
          return {
            name: base.slice(0, -(ext.length + 1)),
            path: file.path,
            sizeBytes: file.size,
            format: ext === "sql" ? "plain" : "archive",
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      return { databases };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to read archive contents";
      if (/does not exist|not found|no archive/i.test(message)) {
        await pool.query(`DELETE FROM archives WHERE project_id = $1 AND name = $2`, [
          project.id,
          name,
        ]);
        return sendError(
          reply,
          404,
          "Archive is no longer in the Borg repository. Refresh the archive list and choose another archive.",
        );
      }
      return sendError(reply, 500, message);
    }
  });

  app.patch("/api/projects/:id/archives/:name", { config: { access: "snapshots.label" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const name = archiveName(request);
    const parsed = z
      .object({ label: z.string().trim().min(1).max(200) })
      .safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, "A label is required");
    const result = await pool.query(
      `UPDATE archives SET label = $1 WHERE project_id = $2 AND name = $3`,
      [parsed.data.label, project.id, name],
    );
    if (!result.rowCount) return sendError(reply, 404, "Archive not found");
    await audit(getActor(request), "archive.rename", `${project.slug}/${name}`, {
      label: parsed.data.label,
    });
    return { ok: true, label: parsed.data.label };
  });

  app.get("/api/projects/:id/archives/:name/dump", { config: { access: "snapshots.download" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const name = archiveName(request);
    const database = String((request.query as any)?.database || "").trim();
    if (!database) return sendError(reply, 400, "A database is required");

    let match: string | undefined;
    try {
      const files = await listArchiveFiles(project, name);
      match = files
        .map((file) => ({ ...file, path: file.path.replace(/^\.\//, "") }))
        .find(
          (file) =>
            file.type === "file" &&
            file.path === `databases/${database}.dump`,
        )?.path;
    } catch (error) {
      return sendError(
        reply,
        500,
        error instanceof Error ? error.message : "Unable to read archive",
      );
    }
    if (!match) {
      return sendError(reply, 404, `No .dump file for database "${database}"`);
    }

    ensureDir(config.stagingRoot);
    const tempFile = path.join(
      config.stagingRoot,
      `archive-dump-${Date.now()}-${Math.random().toString(36).slice(2)}.dump`,
    );
    try {
      await extractArchiveFile(project, name, match, tempFile, () => {});
      const meta = await pool.query<{ label: string | null }>(
        `SELECT label FROM archives WHERE project_id = $1 AND name = $2`,
        [project.id, name],
      );
      const display = (meta.rows[0]?.label || name).replace(/\.dump$/i, "");
      const size = fs.statSync(tempFile).size;
      const filename = `${project.slug}-${display}-${database}.dump`.replace(
        /[^a-zA-Z0-9_.-]/g,
        "_",
      );
      reply.header("Content-Type", "application/octet-stream");
      reply.header("Content-Disposition", `attachment; filename="${filename}"`);
      reply.header("Content-Length", String(size));
      reply.header("Cache-Control", "no-store");
      const stream = fs.createReadStream(tempFile);
      const cleanup = () => fs.rm(tempFile, { force: true }, () => {});
      stream.on("close", cleanup);
      stream.on("error", cleanup);
      return reply.send(stream);
    } catch (error) {
      fs.rmSync(tempFile, { force: true });
      return sendError(
        reply,
        500,
        error instanceof Error ? error.message : "Dump download failed",
      );
    }
  });

  app.delete("/api/projects/:id/archives/:name", { config: { access: "snapshots.delete" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const name = archiveName(request);
    try {
      await deleteArchive(project, name);
      invalidateRepoSize(project);
      await pool.query(`DELETE FROM archives WHERE project_id = $1 AND name = $2`, [
        project.id,
        name,
      ]);
      await audit(getActor(request), "archive.delete", `${project.slug}/${name}`);
      return { ok: true };
    } catch (error) {
      return sendError(reply, 500, error instanceof Error ? error.message : "Delete failed");
    }
  });

  app.post("/api/projects/:id/archives/:name/verify", { config: { access: "snapshots.verify" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const name = archiveName(request);
    const lines: string[] = [];
    try {
      await checkArchive(project, name, (line) => lines.push(line));
      await pool.query(
        `UPDATE archives SET verified_at = now() WHERE project_id = $1 AND name = $2`,
        [project.id, name],
      );
      await audit(getActor(request), "archive.verify", `${project.slug}/${name}`);
      return { ok: true, output: lines.join("\n") };
    } catch (error) {
      return sendError(reply, 500, error instanceof Error ? error.message : "Verify failed");
    }
  });

  app.post("/api/projects/:id/restore", { config: { access: "snapshots.restore" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const body = z
      .object({
        archive: z.string().min(1),
        database: z.string().min(1),
        memberPath: z.string().optional(),
        targetDatabase: z.string().regex(/^[a-zA-Z0-9_]+$/, "Use letters, numbers, and underscores"),
        overwrite: z.boolean().optional(),
        // Every restore writes to a live database: require the typed confirmation
        // here too, not only in the UI, so scripts and stray API calls can't skip it.
        confirm: z.literal("CONFIRM", {
          errorMap: () => ({ message: "Type CONFIRM to restore" }),
        }),
      })
      .safeParse(request.body);
    if (!body.success) return sendError(reply, 400, body.error.issues[0]?.message || "Invalid body");
    const memberPath = body.data.memberPath || safeDbFile(body.data.database);
    if (!memberPath.startsWith("databases/") || memberPath.includes("..")) {
      return sendError(reply, 400, "Invalid archive member path");
    }
    const server = await getServer(project.server_id);
    if (!server) return sendError(reply, 404, "Docker server not found");

    const lines: string[] = [];
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (event: Record<string, unknown>) => {
      try {
        reply.raw.write(`${JSON.stringify(event)}\n`);
      } catch {
        /* client disconnected */
      }
    };
    const progress = (percent: number, label: string) =>
      send({ type: "progress", percent, label });

    try {
      progress(5, "Resolving container…");
      const { container, changed, previous } = await resolveProjectContainer(project, server);
      if (changed) {
        send({
          type: "log",
          message: `Re-linked container: ${previous.name || previous.id || "unknown"} -> ${container.name} (${container.id.slice(0, 12)})`,
        });
      }
      if (container.state !== "running") {
        throw new Error(`Container ${container.name} is not running`);
      }
      progress(15, "Preparing target database…");

      const log = (line: string) => {
        lines.push(line);
        let percent: number | null = null;
        let label = "";
        if (/Terminating connections/i.test(line)) {
          percent = 20;
          label = "Preparing target database…";
        } else if (/Dropping database/i.test(line)) {
          percent = 24;
          label = "Preparing target database…";
        } else if (/Creating database/i.test(line)) {
          percent = 28;
          label = "Creating target database…";
        } else if (/Extracting/i.test(line)) {
          percent = 38;
          label = "Extracting dump from Borg…";
        } else if (/Copying dump/i.test(line)) {
          percent = 55;
          label = "Copying dump into container…";
        } else if (/Restoring into|Applying SQL dump/i.test(line)) {
          percent = 70;
          label = "Restoring database objects…";
        }
        if (percent !== null) progress(percent, label);
        send({ type: "log", message: line });
      };

      await restoreDatabase(
        project,
        server,
        container.id,
        body.data.archive,
        memberPath,
        body.data.targetDatabase,
        Boolean(body.data.overwrite),
        log,
      );
      progress(100, "Restore complete");
      send({ type: "done", output: lines.join("\n") });
      await audit(getActor(request), "archive.restore", `${project.slug}/${body.data.archive}`, {
        targetDatabase: body.data.targetDatabase,
        overwrite: body.data.overwrite,
        container: container.name,
      }).catch(() => {});
    } catch (error) {
      const message = error instanceof Error ? error.message : "Restore failed";
      send({ type: "error", error: message, output: lines.join("\n") });
      await audit(getActor(request), "archive.restore.failed", `${project.slug}/${body.data.archive}`, {
        targetDatabase: body.data.targetDatabase,
        error: message,
      }).catch(() => {});
    } finally {
      reply.raw.end();
    }
    return reply;
  });

  /**
   * Live database export: runs pg_dump (custom format, read-only session) in the
   * project's container and streams it straight to the browser. Nothing is
   * stored. Takes the server's single dump slot, so it never overlaps a backup.
   */
  app.get("/api/projects/:id/dump", { config: { access: "database.dump" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const server = await getServer(project.server_id);
    if (!server) return sendError(reply, 404, "Docker server not found");

    let container;
    try {
      ({ container } = await resolveProjectContainer(project, server));
    } catch (error) {
      return sendError(reply, 404, error instanceof Error ? error.message : "Container not found");
    }
    if (container.state !== "running") {
      return sendError(reply, 409, `Container ${container.name} is not running`);
    }
    const pgUser = project.pg_user || container.env.POSTGRES_USER || "postgres";
    const live = await containerDatabases(container.id, pgUser, server).catch(() => []);
    const requested = String((request.query as any)?.database || "").trim();
    const database =
      requested ||
      project.pg_default_db ||
      live.find((db) => db.name !== "postgres")?.name ||
      "";
    if (!database || !live.some((db) => db.name === database)) {
      return sendError(reply, 400, `Database "${database || "?"}" was not found in ${container.name}`);
    }

    const settings = await getSettings();
    const snapshotCompression = resolveSnapshotCompression(
      project.snapshot_compression,
      typeof settings.defaultSnapshotCompression === "string"
        ? settings.defaultSnapshotCompression
        : null,
      config.defaultSnapshotCompression,
    );

    if (!claimServerForDump(server.id)) {
      return sendError(
        reply,
        409,
        `A backup or export is already running on ${server.name}. Try again when it finishes.`,
      );
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseServerForDump(server.id);
    };

    try {
      const handle = await execStream(
        container.id,
        // Read-only, never waits behind DDL. Compression is the project's
        // snapshot setting (gzip/none use -Z so older pg_dump versions work).
        [
          "pg_dump",
          "-U",
          pgUser,
          "-Fc",
          ...snapshotCompressionArgs(snapshotCompression),
          "--lock-wait-timeout=30s",
          "-d",
          database,
        ],
        { env: PG_READ_ONLY_ENV },
        server,
      );
      // Client went away (download canceled): stop pg_dump on the source.
      request.raw.on("close", () => {
        if (!reply.raw.writableFinished) handle.abort();
      });
      handle.done
        .then(async (result) => {
          release();
          await audit(getActor(request), "project.dump_export", project.slug, {
            database,
            exitCode: result.exitCode,
          }).catch(() => {});
          if (result.exitCode > 0) {
            request.log.warn({ stderr: result.stderr }, `pg_dump export failed for ${project.slug}`);
          }
        })
        .catch(release);

      // Wait for the first bytes so an immediate failure becomes a proper error
      // response instead of a broken download.
      const started = await new Promise<boolean>((resolve) => {
        handle.stdout.once("readable", () => resolve(handle.stdout.readableLength > 0));
        handle.stdout.once("error", () => resolve(false));
      });
      if (!started) {
        const result = await handle.done;
        return sendError(reply, 500, result.stderr.trim() || "pg_dump failed");
      }

      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const filename = `${project.slug}-${database}-${stamp}.dump`.replace(/[^a-zA-Z0-9_.-]/g, "_");
      reply.header("Content-Type", "application/octet-stream");
      reply.header("Content-Disposition", `attachment; filename="${filename}"`);
      reply.header("Cache-Control", "no-store");
      return reply.send(handle.stdout);
    } catch (error) {
      release();
      return sendError(reply, 500, error instanceof Error ? error.message : "Export failed");
    }
  });

  app.post("/api/projects/:id/import-dump", { config: { access: "snapshots.import" } }, async (request, reply) => {
    const project = await requireProject(request, reply);
    if (!project) return;
    const data = await request.file();
    if (!data) return sendError(reply, 400, "A PostgreSQL .dump file is required");

    const originalName = path.basename((data.filename || "imported.dump").trim());
    if (!/\.dump$/i.test(originalName)) {
      data.file.resume();
      return sendError(reply, 400, "Only custom-format .dump files are supported");
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const stem =
      originalName.replace(/\.dump$/i, "").trim() || `imported-${timestamp}`;
    const safeDb = (stem.replace(/[^a-zA-Z0-9_.-]/g, "_") || "database").slice(
      0,
      120,
    );
    const baseName = (safeDb || `imported-${timestamp}`).slice(0, 120);
    if (baseName.includes("/") || baseName.includes("..")) {
      data.file.resume();
      return sendError(reply, 400, "Invalid dump file name");
    }

    ensureDir(config.stagingRoot);
    const tempFile = path.join(
      config.stagingRoot,
      `dump-upload-${Date.now()}-${originalName.replace(/[^a-zA-Z0-9_.-]/g, "_")}`,
    );
    const staging = path.join(config.stagingRoot, `import-dump-${Date.now()}`);
    try {
      await pipeline(data.file, fs.createWriteStream(tempFile));
      const sizeBytes = fileSize(tempFile);
      if (!sizeBytes) throw new Error("Uploaded dump file is empty");

      const fd = fs.openSync(tempFile, "r");
      const header = Buffer.alloc(5);
      const read = fs.readSync(fd, header, 0, 5, 0);
      fs.closeSync(fd);
      if (read !== 5 || header.toString("utf8") !== "PGDMP") {
        return sendError(
          reply,
          400,
          "Only custom-format .dump files are supported",
        );
      }

      const memberPath = `databases/${safeDb}.dump`;
      ensureDir(path.join(staging, "databases"));
      fs.copyFileSync(tempFile, path.join(staging, memberPath));
      const sha256 = await hashFile(path.join(staging, memberPath));

      fs.writeFileSync(
        path.join(staging, "manifest.json"),
        JSON.stringify(
          {
            format: "delta-postgres-v1",
            appVersion: config.appVersion,
            source: "raw-dump-import",
            project: { id: project.id, name: project.name, slug: project.slug },
            database: safeDb,
            sourceFormat: "custom",
            databases: [
              {
                name: safeDb,
                file: memberPath,
                sizeBytes,
                sha256,
              },
            ],
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        ),
      );

      const existing = new Set(
        (await listArchives(project)).map((archive) => archive.name),
      );
      let archiveName = baseName;
      let suffix = 1;
      while (existing.has(archiveName)) {
        archiveName = `${baseName}-${suffix++}`;
      }

      const logLines: string[] = [];
      const stats = await createArchive(project, staging, archiveName, (line) =>
        logLines.push(line),
      );
      await pool.query(
        `INSERT INTO archives(project_id, job_id, name, label, imported, created_at,
           size_bytes, original_size, deduplicated_size, file_count)
         VALUES($1, NULL, $2, $3, true, now(), $4, $5, $6, $7)`,
        [
          project.id,
          archiveName,
          originalName,
          stats.compressedSize,
          stats.originalSize,
          stats.deduplicatedSize,
          stats.fileCount,
        ],
      );
      invalidateRepoSize(project);
      await audit(getActor(request), "import.dump", project.slug, {
        archiveName,
        label: originalName,
        database: safeDb,
        sizeBytes,
      });
      return {
        ok: true,
        archive: {
          name: archiveName,
          label: originalName,
          database: safeDb,
          memberPath,
          format: "custom",
          sizeBytes,
        },
        output: logLines.join("\n"),
      };
    } catch (error) {
      return sendError(
        reply,
        500,
        error instanceof Error ? error.message : "Dump import failed",
      );
    } finally {
      rmrf(staging);
      try {
        fs.rmSync(tempFile, { force: true });
      } catch {
        /* ignore */
      }
    }
  });

  // ---------- Settings ----------
  // Project pages need the global defaults; only settings.view sees the webhook
  // URL (it often embeds a secret token) and host paths.
  app.get("/api/settings", { config: { access: ["settings.view", "projects.view"] } }, async (request) => {
    const stored = await getSettings();
    if (!hasPermission(currentUser(request), "settings.view")) {
      return {
        settings: {
          globalCron: stored.globalCron ?? config.defaultCron,
          keepDaily: stored.keepDaily ?? config.keepDaily,
          keepWeekly: stored.keepWeekly ?? config.keepWeekly,
          keepMonthly: stored.keepMonthly ?? config.keepMonthly,
          defaultMaxRetries: Number(stored.defaultMaxRetries ?? config.defaultMaxRetries),
          defaultRetryDelayMinutes: Number(
            stored.defaultRetryDelayMinutes ?? config.defaultRetryDelayMinutes,
          ),
          defaultCompression: String(stored.defaultCompression || config.defaultCompression),
          defaultSnapshotCompression: String(
            stored.defaultSnapshotCompression || config.defaultSnapshotCompression,
          ),
          notificationWebhook: "",
          autoAddProjects: stored.autoAddProjects !== false,
          timezone: String(stored.timezone || config.timezone),
          concurrency: Number(stored.concurrency || config.concurrency),
          appVersion: config.appVersion,
        },
      };
    }
    return {
      settings: {
        globalCron: stored.globalCron ?? config.defaultCron,
        keepDaily: stored.keepDaily ?? config.keepDaily,
        keepWeekly: stored.keepWeekly ?? config.keepWeekly,
        keepMonthly: stored.keepMonthly ?? config.keepMonthly,
        defaultMaxRetries: Number(stored.defaultMaxRetries ?? config.defaultMaxRetries),
        defaultRetryDelayMinutes: Number(
          stored.defaultRetryDelayMinutes ?? config.defaultRetryDelayMinutes,
        ),
        defaultCompression: String(stored.defaultCompression || config.defaultCompression),
        defaultSnapshotCompression: String(
          stored.defaultSnapshotCompression || config.defaultSnapshotCompression,
        ),
        notificationWebhook: stored.notificationWebhook ?? "",
        autoAddProjects: stored.autoAddProjects !== false,
        timezone: String(stored.timezone || config.timezone),
        concurrency: Number(stored.concurrency || config.concurrency),
        appVersion: config.appVersion,
        borgVersion: await borgVersion(),
        dockerSocket: config.dockerSocket,
        backupRoot: config.backupRoot,
      },
    };
  });

  app.patch("/api/settings", { config: { access: "settings.edit" } }, async (request, reply) => {
    const schema = z.object({
      globalCron: z.string().optional(),
      keepDaily: z.number().int().min(0).optional(),
      keepWeekly: z.number().int().min(0).optional(),
      keepMonthly: z.number().int().min(0).optional(),
      defaultMaxRetries: z.number().int().min(0).max(10).optional(),
      defaultRetryDelayMinutes: z.number().int().min(1).max(1440).optional(),
      defaultCompression: z.string().min(1).optional(),
      defaultSnapshotCompression: z.string().min(1).optional(),
      notificationWebhook: z.string().optional(),
      autoAddProjects: z.boolean().optional(),
      timezone: z.string().optional(),
      concurrency: z.number().int().min(1).max(10).optional(),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || "Invalid body");
    if (parsed.data.timezone && !isValidTimezone(parsed.data.timezone)) {
      return sendError(reply, 400, "Invalid timezone");
    }
    if (parsed.data.defaultSnapshotCompression !== undefined) {
      const normalized = normalizeSnapshotCompression(parsed.data.defaultSnapshotCompression);
      if (!normalized) return sendError(reply, 400, "Invalid snapshot compression");
      parsed.data.defaultSnapshotCompression = normalized;
    }
    const stored = await getSettings();
    const timezone = String(parsed.data.timezone || stored.timezone || config.timezone);
    if (
      parsed.data.globalCron &&
      computeNextRun(parsed.data.globalCron, new Date(), timezone) === null
    ) {
      return sendError(reply, 400, "Invalid cron expression");
    }
    for (const [key, value] of Object.entries(parsed.data)) {
      if (value !== undefined) await setSetting(key, value);
    }
    if (parsed.data.timezone) {
      process.env.TZ = parsed.data.timezone;
    }
    if (parsed.data.globalCron || parsed.data.timezone) {
      await recomputeAllSchedules(true);
    }
    await audit(getActor(request), "settings.update", undefined, parsed.data);
    return { ok: true };
  });

  app.get("/api/audit", { config: { access: "audit.view" } }, async (request) => {
    const query = request.query as any;
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(5, Number(query.pageSize) || 20));
    const offset = (page - 1) * pageSize;
    const total = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM audit_log`,
    );
    const totalCount = Number(total.rows[0]?.count || 0);
    const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
    const safePage = Math.min(page, totalPages);
    const safeOffset = (safePage - 1) * pageSize;
    const { rows } = await pool.query(
      `SELECT * FROM audit_log ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
      [pageSize, safeOffset],
    );
    return {
      audit: rows,
      pagination: {
        page: safePage,
        pageSize,
        total: totalCount,
        totalPages,
      },
    };
  });
}
