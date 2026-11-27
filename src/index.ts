import fs from "fs";
import path from "path";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { config, ensureRuntimeDirs } from "./config";
import { initDb, countUsers, getSettings } from "./db";
import { loadSessionUser, satisfiesAccess } from "./auth";
import { registerApi } from "./routes";
import { startJobWorker, stopJobWorker } from "./jobs";
import { startScheduler, stopScheduler } from "./scheduler";
import { runAutoDiscovery } from "./autoDiscover";
import { ensureDefaultProject } from "./defaultProject";
import { borgVersion } from "./borg";
import { dockerVersion } from "./docker";
import { closeAllSshConnections } from "./sshPool";
import { stopAllWatchers } from "./containerCache";

async function main(): Promise<void> {
  ensureRuntimeDirs();

  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL || "info",
    },
    bodyLimit: 10 * 1024 * 1024,
  });

  function normalizeRequestHost(value: string): string {
    const host = value.trim().toLowerCase();
    if (!host) return "";
    if (host.startsWith("[")) {
      const end = host.indexOf("]");
      return end === -1 ? host : host.slice(1, end);
    }
    const first = host.indexOf(":");
    const last = host.lastIndexOf(":");
    if (first !== -1 && first === last) return host.slice(0, first);
    return host;
  }

  function hostIsAllowed(host: string, allowed: string[]): boolean {
    if (!host) return false;
    return allowed.some(
      (entry) =>
        entry === "*" ||
        entry === host ||
        (entry.startsWith("*.") && host.endsWith(entry.slice(1))),
    );
  }

  const allowedHosts = config.allowedHosts;
  const hostCheckEnabled = allowedHosts.length > 0 && !allowedHosts.includes("*");
  if (hostCheckEnabled) {
    app.addHook("onRequest", async (request, reply) => {
      // The container healthcheck calls loopback directly.
      if (request.url === "/api/health" || request.url.startsWith("/api/health?")) return;
      const host = normalizeRequestHost(request.headers.host || "");
      if (!hostIsAllowed(host, allowedHosts)) {
        request.log.warn({ host, allowedHosts }, "Rejected disallowed Host header");
        return reply.code(400).send({ error: `Invalid host header: ${host || "(missing)"}` });
      }
    });
  }

  await app.register(cookie);
  await app.register(multipart, {
    limits: {
      fileSize: 50 * 1024 * 1024 * 1024,
      files: 1,
    },
  });

  const webDist = path.resolve(__dirname, "../web/dist");
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: "/",
      wildcard: false,
      index: ["index.html"],
    });
  } else {
    app.log.warn(`Web build not found at ${webDist}; API-only mode`);
  }

  // RBAC, fail-closed: every /api route must declare `config.access`, or the
  // server refuses to start. An endpoint can't ship unguarded by accident.
  const undeclared: string[] = [];
  app.addHook("onRoute", (route) => {
    if (!route.url.startsWith("/api")) return;
    const access = (route.config as { access?: unknown } | undefined)?.access;
    if (access === undefined) {
      const methods = Array.isArray(route.method) ? route.method.join(",") : route.method;
      undeclared.push(`${methods} ${route.url}`);
    }
  });

  app.addHook("preHandler", async (request, reply) => {
    if (!request.url.startsWith("/api")) return;
    const access = request.routeOptions.config?.access;
    if (access === "public") {
      // Still resolve the user so public routes (e.g. /auth/me) can use it.
      request.user = await loadSessionUser(request);
      return;
    }
    const user = await loadSessionUser(request);
    request.user = user;
    if (!user) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    // Unmatched /api URLs fall through to the 404 handler for signed-in users.
    if (access === undefined) return;
    if (!satisfiesAccess(user, access)) {
      return reply.code(403).send({ error: "You don't have permission to do that" });
    }
  });

  await registerApi(app);
  if (undeclared.length) {
    throw new Error(`API routes missing an RBAC access declaration:\n  ${undeclared.join("\n  ")}`);
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.raw.url?.startsWith("/api")) {
      return reply.code(404).send({ error: "Not found" });
    }
    const index = path.join(webDist, "index.html");
    if (request.method === "GET" && fs.existsSync(index)) {
      return reply.type("text/html").send(fs.createReadStream(index));
    }
    return reply.code(404).send({ error: "Not found" });
  });

  app.setErrorHandler((error, request, reply) => {
    request.log.error(error);
    if (reply.sent) return;
    const message = error instanceof Error ? error.message : "Internal server error";
    reply.code(500).send({ error: message });
  });

  await initDb();
  try {
    const defaultProject = await ensureDefaultProject();
    if (!defaultProject) {
      app.log.warn(
        "Default dashboard database project not initialized: no matching dashboard-db container found",
      );
    }
  } catch (error) {
    app.log.warn(error, "Failed to initialize default dashboard database project");
  }
  const [userCount, settings] = await Promise.all([countUsers(), getSettings()]);
  const timezone = String(settings.timezone || config.timezone);
  const concurrency = Number(settings.concurrency || config.concurrency);
  process.env.TZ = timezone;

  const version = await borgVersion();
  let docker = "unavailable";
  try {
    const info = await dockerVersion();
    docker = `v${info.version} (API ${info.apiVersion})`;
  } catch {
    /* ignore */
  }

  app.log.info(
    {
      dataDir: config.dataDir,
      backupRoot: config.backupRoot,
      timezone,
      borg: version,
      docker,
      users: userCount,
      defaultCron: config.defaultCron,
      concurrency: concurrency,
      allowedHosts: config.allowedHosts.length ? config.allowedHosts : "*",
    },
    "DeltaPostgres starting",
  );
  if (userCount === 0) {
    app.log.warn(
      "No admin user configured. Create one with: docker compose exec dashboard npm run create-admin",
    );
  }

  startJobWorker();
  startScheduler();

  let discoveryTimer: NodeJS.Timeout | null = null;
  let discoveryRunning = false;
  const autoDiscover = () => {
    // A full scan of a large remote host can take longer than the interval.
    // Never stack discovery runs on top of each other.
    if (discoveryRunning) {
      app.log.warn("Auto-discovery still running; skipping this interval");
      return;
    }
    discoveryRunning = true;
    runAutoDiscovery()
      .then((added) => {
        if (added > 0) app.log.info({ added }, "Auto-added newly discovered projects");
      })
      .catch((error) => app.log.warn(error, "Auto-discovery failed"))
      .finally(() => {
        discoveryRunning = false;
      });
  };
  const discoveryStartup = setTimeout(autoDiscover, 2500);
  discoveryTimer = setInterval(autoDiscover, 5 * 60_000);

  await app.listen({ port: config.port, host: config.host });

  const shutdown = async (signal: string) => {
    app.log.info(`Received ${signal}, shutting down`);
    stopScheduler();
    stopJobWorker();
    if (discoveryTimer) clearInterval(discoveryTimer);
    clearTimeout(discoveryStartup);
    await app.close();
    stopAllWatchers();
    closeAllSshConnections();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error("Fatal startup error", error);
  process.exit(1);
});
