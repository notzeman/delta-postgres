import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "./config";
import {
  getUserWithRole,
  getUserWithRoleByUsername,
  type UserWithRole,
} from "./db";
import {
  ADMIN_ROLE_KEY,
  ALL_PERMISSIONS,
  normalizePermissions,
  type Permission,
  type RouteAccess,
} from "./permissions";

const COOKIE_NAME = "dp_session";
const JWT_ISSUER = "delta-postgres";

/** The authenticated user, resolved from the database on every request. */
export interface SessionUser {
  id: number;
  username: string;
  displayName: string | null;
  role: { id: number; key: string | null; name: string };
  isAdmin: boolean;
  permissions: Permission[];
}

declare module "fastify" {
  interface FastifyRequest {
    user?: SessionUser | null;
  }
  interface FastifyContextConfig {
    /** Required on every /api route; enforced at startup and per request. */
    access?: RouteAccess;
  }
}

interface TokenClaims {
  sub: string;
  uid?: number;
  tv?: number;
}

export function signSession(user: { id: number; username: string; token_version: number }): string {
  const claims: TokenClaims = { sub: user.username, uid: user.id, tv: user.token_version };
  return jwt.sign(claims, config.sessionSecret, {
    expiresIn: "7d",
    issuer: JWT_ISSUER,
  });
}

function decodeSession(token: string | undefined): TokenClaims | null {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, config.sessionSecret, {
      issuer: JWT_ISSUER,
    }) as jwt.JwtPayload;
    if (!payload.sub) return null;
    return {
      sub: String(payload.sub),
      uid: typeof payload.uid === "number" ? payload.uid : undefined,
      tv: typeof payload.tv === "number" ? payload.tv : undefined,
    };
  } catch {
    return null;
  }
}

export function toSessionUser(row: UserWithRole): SessionUser {
  const isAdmin = row.role_key === ADMIN_ROLE_KEY;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: { id: row.role_id, key: row.role_key, name: row.role_name },
    isAdmin,
    // The admin role always holds every permission, including future ones.
    permissions: isAdmin
      ? [...ALL_PERMISSIONS]
      : normalizePermissions(Array.isArray(row.role_permissions) ? row.role_permissions : []),
  };
}

/**
 * Resolve the session cookie to a live user. Fails closed: a deleted or
 * deactivated user, or a token issued before a password reset / sign-out-all
 * (token_version bump), is treated as signed out.
 */
export async function loadSessionUser(request: FastifyRequest): Promise<SessionUser | null> {
  const claims = decodeSession(request.cookies?.[COOKIE_NAME]);
  if (!claims) return null;
  // Tokens minted before multi-user support only carry the username.
  const row = claims.uid
    ? await getUserWithRole(claims.uid)
    : await getUserWithRoleByUsername(claims.sub);
  if (!row || !row.is_active) return null;
  if ((claims.tv ?? 0) !== row.token_version) return null;
  if (row.username.toLowerCase() !== claims.sub.toLowerCase()) return null;
  return toSessionUser(row);
}

// Equalise timing between unknown users and wrong passwords.
const DUMMY_HASH = bcrypt.hashSync("delta-postgres-timing-guard", 10);

export async function verifyCredentials(
  username: string,
  password: string,
): Promise<UserWithRole | null> {
  const user = await getUserWithRoleByUsername(username);
  const ok = await bcrypt.compare(password, user?.password_hash || DUMMY_HASH);
  if (!user || !ok || !user.is_active) return null;
  return user;
}

export function setSessionCookie(reply: FastifyReply, token: string): void {
  reply.setCookie(COOKIE_NAME, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: config.cookieSecure,
    maxAge: 7 * 24 * 60 * 60,
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(COOKIE_NAME, { path: "/" });
}

/** The user resolved by the global auth hook for this request. */
export function currentUser(request: FastifyRequest): SessionUser | null {
  return request.user ?? null;
}

export function hasPermission(user: SessionUser | null | undefined, permission: Permission): boolean {
  return Boolean(user && user.permissions.includes(permission));
}

/** Whether `user` satisfies a route access declaration. */
export function satisfiesAccess(user: SessionUser | null, access: RouteAccess): boolean {
  if (access === "public") return true;
  if (!user) return false;
  if (access === "authenticated") return true;
  const required = Array.isArray(access) ? access : [access];
  return required.some((permission) => user.permissions.includes(permission));
}

// Simple in-memory login rate limiter.
const attempts = new Map<string, { count: number; resetAt: number }>();

export function checkLoginRate(ip: string): boolean {
  const now = Date.now();
  const entry = attempts.get(ip);
  if (!entry || entry.resetAt < now) {
    attempts.set(ip, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= 8) return false;
  entry.count += 1;
  return true;
}

export function resetLoginRate(ip: string): void {
  attempts.delete(ip);
}

export function getActor(request: FastifyRequest): string {
  return currentUser(request)?.username || "system";
}
