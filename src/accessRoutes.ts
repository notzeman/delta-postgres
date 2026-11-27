import bcrypt from "bcryptjs";
import { z } from "zod";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { PoolClient } from "pg";
import {
  pool,
  audit,
  getRole,
  getUserWithRole,
  listRoles,
  listUsersWithRoles,
  type RoleRow,
  type UserWithRole,
} from "./db";
import {
  currentUser,
  getActor,
  setSessionCookie,
  signSession,
  type SessionUser,
} from "./auth";
import {
  ADMIN_ROLE_KEY,
  ALL_PERMISSIONS,
  PERMISSIONS,
  normalizePermissions,
  type Permission,
} from "./permissions";

const USERNAME_RE = /^[a-z0-9._-]{3,64}$/;
const BCRYPT_ROUNDS = 12;

function sendError(reply: FastifyReply, code: number, message: string) {
  return reply.code(code).send({ error: message });
}

function firstIssue(error: z.ZodError): string {
  return error.issues[0]?.message || "Invalid request";
}

function roleKeyPermissions(role: Pick<RoleRow, "key" | "permissions">): Permission[] {
  if (role.key === ADMIN_ROLE_KEY) return [...ALL_PERMISSIONS];
  return normalizePermissions(Array.isArray(role.permissions) ? role.permissions : []);
}

/**
 * Anti-escalation: a user manager can only hand out (or take away) access they
 * hold themselves. Administrators hold everything, so this never blocks them.
 */
function canGrant(actor: SessionUser, permissions: Permission[]): boolean {
  if (actor.isAdmin) return true;
  return permissions.every((p) => actor.permissions.includes(p));
}

function publicUser(row: UserWithRole) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: { id: row.role_id, key: row.role_key, name: row.role_name },
    isActive: row.is_active,
    lastLoginAt: row.last_login_at,
    createdAt: row.created_at,
  };
}

function publicRole(row: RoleRow & { user_count?: number }) {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description,
    permissions: roleKeyPermissions(row),
    isSystem: row.is_system,
    // The Administrator role is fixed: always every permission, never deleted.
    locked: row.key === ADMIN_ROLE_KEY,
    userCount: row.user_count ?? 0,
  };
}

/**
 * Serialise every change that could affect who is an active administrator,
 * so two concurrent demotions can't both see "another admin exists".
 */
async function withAccessLock<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('delta-postgres:access'))`);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function otherActiveAdmins(client: PoolClient, excludeUserId: number): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM users u JOIN roles r ON r.id = u.role_id
     WHERE r.key = $1 AND u.is_active = true AND u.id <> $2`,
    [ADMIN_ROLE_KEY, excludeUserId],
  );
  return rows[0]?.count || 0;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string })?.code === "23505";
}

const passwordSchema = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(200, "Password is too long");

const displayNameSchema = z
  .string()
  .trim()
  .max(100, "Display name is too long")
  .transform((v) => (v ? v : null));

export function registerAccessApi(app: FastifyInstance): void {
  // ---------- Own profile ----------
  app.patch("/api/auth/profile", { config: { access: "authenticated" } }, async (request, reply) => {
    const me = currentUser(request)!;
    const parsed = z.object({ displayName: displayNameSchema }).safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, firstIssue(parsed.error));
    await pool.query(`UPDATE users SET display_name = $1, updated_at = now() WHERE id = $2`, [
      parsed.data.displayName,
      me.id,
    ]);
    await audit(me.username, "profile.update", me.username);
    return { ok: true };
  });

  app.post("/api/auth/password", { config: { access: "authenticated" } }, async (request, reply) => {
    const me = currentUser(request)!;
    const parsed = z
      .object({ currentPassword: z.string().min(1, "Current password is required"), newPassword: passwordSchema })
      .safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, firstIssue(parsed.error));
    const row = await getUserWithRole(me.id);
    if (!row || !(await bcrypt.compare(parsed.data.currentPassword, row.password_hash))) {
      return sendError(reply, 400, "Current password is incorrect");
    }
    const hash = await bcrypt.hash(parsed.data.newPassword, BCRYPT_ROUNDS);
    // Bumping token_version signs out every other session; re-issue ours.
    const { rows } = await pool.query<{ token_version: number }>(
      `UPDATE users SET password_hash = $1, token_version = token_version + 1, updated_at = now()
       WHERE id = $2 RETURNING token_version`,
      [hash, me.id],
    );
    setSessionCookie(reply, signSession({ id: me.id, username: me.username, token_version: rows[0].token_version }));
    await audit(me.username, "profile.password", me.username);
    return { ok: true };
  });

  // The catalog itself isn't sensitive; the profile page lists it for everyone.
  app.get("/api/permissions", { config: { access: "authenticated" } }, async () => {
    return { permissions: PERMISSIONS };
  });

  // ---------- Roles ----------
  app.get("/api/roles", { config: { access: "users.manage" } }, async () => {
    const roles = await listRoles();
    return { roles: roles.map(publicRole), permissions: PERMISSIONS };
  });

  const roleBody = z.object({
    name: z.string().trim().min(2, "Role name must be at least 2 characters").max(60),
    description: z.string().trim().max(300).optional().nullable(),
    permissions: z.array(z.string()).max(200),
  });

  app.post("/api/roles", { config: { access: "users.manage" } }, async (request, reply) => {
    const actor = currentUser(request)!;
    const parsed = roleBody.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, firstIssue(parsed.error));
    const permissions = normalizePermissions(parsed.data.permissions);
    if (!canGrant(actor, permissions)) {
      return sendError(reply, 403, "You can't grant permissions you don't have yourself");
    }
    try {
      const { rows } = await pool.query<RoleRow>(
        `INSERT INTO roles(name, description, permissions) VALUES($1, $2, $3::jsonb) RETURNING *`,
        [parsed.data.name, parsed.data.description || null, JSON.stringify(permissions)],
      );
      await audit(actor.username, "role.create", parsed.data.name, { permissions });
      return reply.code(201).send({ role: publicRole(rows[0]) });
    } catch (error) {
      if (isUniqueViolation(error)) return sendError(reply, 409, "A role with that name already exists");
      throw error;
    }
  });

  app.patch("/api/roles/:id", { config: { access: "users.manage" } }, async (request, reply) => {
    const actor = currentUser(request)!;
    const role = await getRole(Number((request.params as any).id));
    if (!role) return sendError(reply, 404, "Role not found");
    if (role.key === ADMIN_ROLE_KEY) {
      return sendError(reply, 400, "The Administrator role always has full access and can't be edited");
    }
    const parsed = roleBody.partial().safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, firstIssue(parsed.error));
    // Neither weaken nor strengthen a role beyond what the actor holds.
    if (!canGrant(actor, roleKeyPermissions(role))) {
      return sendError(reply, 403, "This role has permissions you don't have, so you can't edit it");
    }
    const permissions =
      parsed.data.permissions !== undefined ? normalizePermissions(parsed.data.permissions) : undefined;
    if (permissions && !canGrant(actor, permissions)) {
      return sendError(reply, 403, "You can't grant permissions you don't have yourself");
    }
    try {
      const { rows } = await pool.query<RoleRow>(
        `UPDATE roles SET
           name = COALESCE($2, name),
           description = CASE WHEN $3::boolean THEN $4 ELSE description END,
           permissions = COALESCE($5::jsonb, permissions),
           updated_at = now()
         WHERE id = $1 RETURNING *`,
        [
          role.id,
          parsed.data.name ?? null,
          parsed.data.description !== undefined,
          parsed.data.description || null,
          permissions ? JSON.stringify(permissions) : null,
        ],
      );
      await audit(actor.username, "role.update", rows[0].name, {
        before: roleKeyPermissions(role),
        after: roleKeyPermissions(rows[0]),
      });
      return { role: publicRole(rows[0]) };
    } catch (error) {
      if (isUniqueViolation(error)) return sendError(reply, 409, "A role with that name already exists");
      throw error;
    }
  });

  app.delete("/api/roles/:id", { config: { access: "users.manage" } }, async (request, reply) => {
    const actor = currentUser(request)!;
    const role = await getRole(Number((request.params as any).id));
    if (!role) return sendError(reply, 404, "Role not found");
    if (role.is_system) return sendError(reply, 400, "Built-in roles can't be deleted");
    if (!canGrant(actor, roleKeyPermissions(role))) {
      return sendError(reply, 403, "This role has permissions you don't have, so you can't delete it");
    }
    const { rows } = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM users WHERE role_id = $1`,
      [role.id],
    );
    if (rows[0].count > 0) {
      return sendError(
        reply,
        409,
        `${rows[0].count} user${rows[0].count === 1 ? " is" : "s are"} still assigned to this role. Move them to another role first.`,
      );
    }
    await pool.query(`DELETE FROM roles WHERE id = $1`, [role.id]);
    await audit(actor.username, "role.delete", role.name);
    return { ok: true };
  });

  // ---------- Users ----------
  app.get("/api/users", { config: { access: "users.manage" } }, async () => {
    const users = await listUsersWithRoles();
    return { users: users.map(publicUser) };
  });

  app.post("/api/users", { config: { access: "users.manage" } }, async (request, reply) => {
    const actor = currentUser(request)!;
    const parsed = z
      .object({
        username: z
          .string()
          .trim()
          .toLowerCase()
          .regex(USERNAME_RE, "Username must be 3-64 characters: letters, numbers, dot, underscore, or dash"),
        displayName: displayNameSchema.optional(),
        password: passwordSchema,
        roleId: z.number().int().positive("Pick a role"),
      })
      .safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, firstIssue(parsed.error));
    const role = await getRole(parsed.data.roleId);
    if (!role) return sendError(reply, 400, "Role not found");
    if (!canGrant(actor, roleKeyPermissions(role))) {
      return sendError(reply, 403, "You can't assign a role with permissions you don't have");
    }
    const hash = await bcrypt.hash(parsed.data.password, BCRYPT_ROUNDS);
    try {
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO users(username, display_name, password_hash, role_id)
         SELECT $1, $2, $3, $4
         WHERE NOT EXISTS (SELECT 1 FROM users WHERE lower(username) = lower($1))
         RETURNING id`,
        [parsed.data.username, parsed.data.displayName ?? null, hash, role.id],
      );
      if (!rows[0]) return sendError(reply, 409, "That username is already taken");
      await audit(actor.username, "user.create", parsed.data.username, { role: role.name });
      const created = await getUserWithRole(rows[0].id);
      return reply.code(201).send({ user: publicUser(created!) });
    } catch (error) {
      if (isUniqueViolation(error)) return sendError(reply, 409, "That username is already taken");
      throw error;
    }
  });

  app.patch("/api/users/:id", { config: { access: "users.manage" } }, async (request, reply) => {
    const actor = currentUser(request)!;
    const id = Number((request.params as any).id);
    const parsed = z
      .object({
        displayName: displayNameSchema.optional(),
        password: passwordSchema.optional(),
        roleId: z.number().int().positive().optional(),
        isActive: z.boolean().optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, firstIssue(parsed.error));
    const body = parsed.data;
    const isSelf = id === actor.id;
    if (isSelf && (body.roleId !== undefined || body.isActive !== undefined || body.password !== undefined)) {
      return sendError(
        reply,
        400,
        "You can't change your own role, status or password here. Use the Profile tab for your password.",
      );
    }

    try {
      const updated = await withAccessLock(async (client) => {
        const target = await getUserWithRole(id);
        if (!target) throw new HttpError(404, "User not found");
        if (!isSelf && !canGrant(actor, roleKeyPermissions({ key: target.role_key, permissions: target.role_permissions }))) {
          throw new HttpError(403, "This user has permissions you don't have, so you can't edit them");
        }
        let newRole: RoleRow | null = null;
        if (body.roleId !== undefined && body.roleId !== target.role_id) {
          newRole = await getRole(body.roleId);
          if (!newRole) throw new HttpError(400, "Role not found");
          if (!canGrant(actor, roleKeyPermissions(newRole))) {
            throw new HttpError(403, "You can't assign a role with permissions you don't have");
          }
        }
        const losesAdmin =
          target.role_key === ADMIN_ROLE_KEY &&
          target.is_active &&
          ((newRole && newRole.key !== ADMIN_ROLE_KEY) || body.isActive === false);
        if (losesAdmin && (await otherActiveAdmins(client, target.id)) === 0) {
          throw new HttpError(409, "This is the last active administrator. Promote someone else first.");
        }

        const hash = body.password ? await bcrypt.hash(body.password, BCRYPT_ROUNDS) : null;
        // Deactivating or resetting a password signs the user out everywhere.
        const revokeSessions = Boolean(hash) || (body.isActive === false && target.is_active);
        await client.query(
          `UPDATE users SET
             display_name = CASE WHEN $2::boolean THEN $3 ELSE display_name END,
             password_hash = COALESCE($4, password_hash),
             role_id = COALESCE($5, role_id),
             is_active = COALESCE($6, is_active),
             token_version = token_version + CASE WHEN $7::boolean THEN 1 ELSE 0 END,
             updated_at = now()
           WHERE id = $1`,
          [
            target.id,
            body.displayName !== undefined,
            body.displayName ?? null,
            hash,
            newRole?.id ?? null,
            body.isActive ?? null,
            revokeSessions,
          ],
        );
        return { target, newRole, passwordReset: Boolean(hash) };
      });

      const changes: Record<string, unknown> = {};
      if (updated.newRole) changes.role = { from: updated.target.role_name, to: updated.newRole.name };
      if (body.isActive !== undefined && body.isActive !== updated.target.is_active) changes.active = body.isActive;
      if (updated.passwordReset) changes.passwordReset = true;
      if (body.displayName !== undefined) changes.displayName = body.displayName;
      await audit(actor.username, "user.update", updated.target.username, changes);
      const fresh = await getUserWithRole(id);
      return { user: publicUser(fresh!) };
    } catch (error) {
      if (error instanceof HttpError) return sendError(reply, error.status, error.message);
      throw error;
    }
  });

  app.delete("/api/users/:id", { config: { access: "users.manage" } }, async (request, reply) => {
    const actor = currentUser(request)!;
    const id = Number((request.params as any).id);
    if (id === actor.id) return sendError(reply, 400, "You can't delete your own account");
    try {
      const target = await withAccessLock(async (client) => {
        const target = await getUserWithRole(id);
        if (!target) throw new HttpError(404, "User not found");
        if (!canGrant(actor, roleKeyPermissions({ key: target.role_key, permissions: target.role_permissions }))) {
          throw new HttpError(403, "This user has permissions you don't have, so you can't delete them");
        }
        if (
          target.role_key === ADMIN_ROLE_KEY &&
          target.is_active &&
          (await otherActiveAdmins(client, target.id)) === 0
        ) {
          throw new HttpError(409, "This is the last active administrator and can't be deleted");
        }
        await client.query(`DELETE FROM users WHERE id = $1`, [target.id]);
        return target;
      });
      await audit(getActor(request), "user.delete", target.username, { role: target.role_name });
      return { ok: true };
    } catch (error) {
      if (error instanceof HttpError) return sendError(reply, error.status, error.message);
      throw error;
    }
  });
}
