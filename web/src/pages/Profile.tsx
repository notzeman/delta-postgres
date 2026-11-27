import React, { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import {
  AlertTriangle,
  Check,
  Copy,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users as UsersIcon,
} from "lucide-react";
import { api, fmtDate, timeAgo } from "../api";
import { useAuth } from "../auth";
import type { ManagedUser, Permission, PermissionDef, Role } from "../types";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  Checkbox,
  EmptyState,
  Field,
  Input,
  Modal,
  SkeletonRows,
  Switch,
  Tabs,
  Textarea,
  cn,
} from "../components/ui";
import Picker from "../components/Picker";
import ConfirmModal from "../components/ConfirmModal";
import Tooltip from "../components/Tooltip";
import { useSnackbar } from "../components/Snackbar";

type RolesResponse = { roles: Role[]; permissions: PermissionDef[] };

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** Group the catalog in its declared order. */
function groupPermissions(defs: PermissionDef[]): Array<[string, PermissionDef[]]> {
  const groups = new Map<string, PermissionDef[]>();
  for (const def of defs) {
    if (!groups.has(def.group)) groups.set(def.group, []);
    groups.get(def.group)!.push(def);
  }
  return Array.from(groups.entries());
}

/** Add `key` and everything it depends on. */
function withDependencies(selected: Set<Permission>, key: Permission, defs: PermissionDef[]): Set<Permission> {
  const next = new Set(selected);
  const byKey = new Map(defs.map((d) => [d.key, d]));
  const visit = (k: Permission) => {
    if (next.has(k)) return;
    next.add(k);
    byKey.get(k)?.requires?.forEach(visit);
  };
  visit(key);
  return next;
}

/** Remove `key` and everything that (transitively) depends on it. */
function withoutDependents(selected: Set<Permission>, key: Permission, defs: PermissionDef[]): Set<Permission> {
  const next = new Set(selected);
  const remove = (k: Permission) => {
    if (!next.delete(k)) return;
    defs.filter((d) => d.requires?.includes(k)).forEach((d) => remove(d.key));
  };
  remove(key);
  return next;
}

// ---------------------------------------------------------------------------
// My profile
// ---------------------------------------------------------------------------

function MyProfile({ catalog }: { catalog: PermissionDef[] | undefined }) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const snackbar = useSnackbar();
  const [displayName, setDisplayName] = useState(user.displayName || "");
  const [passwords, setPasswords] = useState({ current: "", next: "", confirm: "" });

  const saveProfile = useMutation({
    mutationFn: () =>
      api("/auth/profile", { method: "PATCH", body: JSON.stringify({ displayName }) }),
    onSuccess: () => {
      snackbar.success("Profile updated");
      queryClient.invalidateQueries({ queryKey: ["me"] });
    },
    onError: (error) => snackbar.error(errorMessage(error, "Couldn't update your profile")),
  });

  const changePassword = useMutation({
    mutationFn: () =>
      api("/auth/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword: passwords.current, newPassword: passwords.next }),
      }),
    onSuccess: () => {
      setPasswords({ current: "", next: "", confirm: "" });
      snackbar.success("Password changed. Your other sessions were signed out.");
    },
    onError: (error) => snackbar.error(errorMessage(error, "Couldn't change your password")),
  });

  const mismatch = passwords.confirm.length > 0 && passwords.next !== passwords.confirm;
  const canSubmitPassword =
    passwords.current.length > 0 && passwords.next.length >= 8 && passwords.next === passwords.confirm;

  const granted = new Set(user.permissions);

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <div className="space-y-6">
        <Card>
          <CardHeader title="Account" subtitle="How you appear across DeltaPostgres" />
          <form
            className="space-y-4 px-6 py-5"
            onSubmit={(event) => {
              event.preventDefault();
              saveProfile.mutate();
            }}
          >
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-mono text-slate-200">{user.username}</span>
              <Badge tone={user.isAdmin ? "violet" : "blue"}>{user.role.name}</Badge>
            </div>
            <Field label="Display name" hint="Optional. Shown in the sidebar instead of your username.">
              <Input
                value={displayName}
                maxLength={100}
                onChange={(event) => setDisplayName(event.target.value)}
                placeholder={user.username}
              />
            </Field>
            <div className="flex justify-end">
              <Button
                type="submit"
                variant="primary"
                loading={saveProfile.isPending}
                disabled={displayName === (user.displayName || "")}
              >
                Save
              </Button>
            </div>
          </form>
        </Card>

        <Card>
          <CardHeader title="Change password" subtitle="Signs out your other sessions" />
          <form
            className="space-y-4 px-6 py-5"
            onSubmit={(event) => {
              event.preventDefault();
              if (canSubmitPassword) changePassword.mutate();
            }}
          >
            <Field label="Current password">
              <Input
                type="password"
                autoComplete="current-password"
                value={passwords.current}
                onChange={(event) => setPasswords((p) => ({ ...p, current: event.target.value }))}
              />
            </Field>
            <Field label="New password" hint="At least 8 characters.">
              <Input
                type="password"
                autoComplete="new-password"
                value={passwords.next}
                onChange={(event) => setPasswords((p) => ({ ...p, next: event.target.value }))}
              />
            </Field>
            <Field label="Confirm new password" hint={mismatch ? "Passwords don't match." : undefined}>
              <Input
                type="password"
                autoComplete="new-password"
                value={passwords.confirm}
                aria-invalid={mismatch}
                onChange={(event) => setPasswords((p) => ({ ...p, confirm: event.target.value }))}
              />
            </Field>
            <div className="flex justify-end">
              <Button type="submit" variant="primary" loading={changePassword.isPending} disabled={!canSubmitPassword}>
                <KeyRound className="h-4 w-4" /> Change password
              </Button>
            </div>
          </form>
        </Card>
      </div>

      <Card>
        <CardHeader
          title="Your permissions"
          subtitle={
            user.isAdmin
              ? "Administrators have every permission"
              : `Granted by the ${user.role.name} role · ${user.permissions.length} permission${user.permissions.length === 1 ? "" : "s"}`
          }
        />
        <div className="space-y-5 px-6 py-5">
          {catalog ? (
            groupPermissions(catalog).map(([group, defs]) => (
              <div key={group}>
                <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">{group}</p>
                <ul className="space-y-1.5">
                  {defs.map((def) => {
                    const has = granted.has(def.key);
                    return (
                      <li key={def.key} className={cn("flex items-center gap-2 text-xs", has ? "text-slate-200" : "text-slate-600")}>
                        {has ? (
                          <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" strokeWidth={2.5} />
                        ) : (
                          <Lock className="h-3.5 w-3.5 shrink-0" />
                        )}
                        {def.label}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))
          ) : user.permissions.length ? (
            <ul className="flex flex-wrap gap-1.5">
              {user.permissions.map((p) => (
                <li key={p}>
                  <Badge tone="neutral" className="font-mono">{p}</Badge>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-slate-500">Your role doesn't grant any permissions yet.</p>
          )}
        </div>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

function roleOptions(roles: Role[], grantable: (role: Role) => boolean) {
  return roles.map((role) => ({
    value: String(role.id),
    label: role.name,
    description: grantable(role)
      ? role.description || `${role.permissions.length} permissions`
      : "Has permissions you don't hold",
    disabled: !grantable(role),
  }));
}

function UserModal({
  open,
  onClose,
  editing,
  roles,
  grantable,
}: {
  open: boolean;
  onClose: () => void;
  editing: ManagedUser | null;
  roles: Role[];
  grantable: (role: Role) => boolean;
}) {
  const { user: me } = useAuth();
  const queryClient = useQueryClient();
  const snackbar = useSnackbar();
  const isSelf = editing?.id === me.id;
  const defaultRole =
    roles.find((r) => r.key === "viewer" && grantable(r)) || roles.find((r) => grantable(r) && !r.locked);
  const [form, setForm] = useState(() => ({
    username: editing?.username || "",
    displayName: editing?.displayName || "",
    roleId: String(editing?.role.id ?? defaultRole?.id ?? ""),
    isActive: editing?.isActive ?? true,
    password: "",
    confirm: "",
  }));
  const selectedRole = roles.find((r) => String(r.id) === form.roleId);
  const passwordRequired = !editing;
  const mismatch = form.confirm.length > 0 && form.password !== form.confirm;
  const passwordOk = form.password
    ? form.password.length >= 8 && form.password === form.confirm
    : !passwordRequired;

  const save = useMutation({
    mutationFn: () => {
      if (!editing) {
        return api("/users", {
          method: "POST",
          body: JSON.stringify({
            username: form.username,
            displayName: form.displayName,
            password: form.password,
            roleId: Number(form.roleId),
          }),
        });
      }
      const body: Record<string, unknown> = { displayName: form.displayName };
      if (!isSelf) {
        if (Number(form.roleId) !== editing.role.id) body.roleId = Number(form.roleId);
        if (form.isActive !== editing.isActive) body.isActive = form.isActive;
        if (form.password) body.password = form.password;
      }
      return api(`/users/${editing.id}`, { method: "PATCH", body: JSON.stringify(body) });
    },
    onSuccess: () => {
      snackbar.success(editing ? "User updated" : `User ${form.username} created`);
      queryClient.invalidateQueries({ queryKey: ["users"] });
      queryClient.invalidateQueries({ queryKey: ["roles"] });
      if (isSelf) queryClient.invalidateQueries({ queryKey: ["me"] });
      onClose();
    },
    onError: (error) => snackbar.error(errorMessage(error, "Couldn't save the user")),
  });

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing ? `Edit ${editing.username}` : "New user"}
      subtitle={editing ? "Change role, status or reset the password" : "They can sign in right away"}
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        {!editing ? (
          <Field label="Username" hint="3–64 characters: letters, numbers, dot, underscore or dash.">
            <Input
              autoFocus
              autoComplete="off"
              value={form.username}
              onChange={(event) => setForm((f) => ({ ...f, username: event.target.value.toLowerCase() }))}
              pattern="[a-z0-9._\-]{3,64}"
              required
            />
          </Field>
        ) : null}
        <Field label="Display name" hint="Optional.">
          <Input
            value={form.displayName}
            maxLength={100}
            onChange={(event) => setForm((f) => ({ ...f, displayName: event.target.value }))}
          />
        </Field>
        <div>
          <span className="label">Role</span>
          <Picker
            ariaLabel="Role"
            value={form.roleId}
            onChange={(value) => setForm((f) => ({ ...f, roleId: value }))}
            options={roleOptions(roles, grantable)}
            disabled={isSelf}
          />
          <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
            {isSelf
              ? "You can't change your own role."
              : selectedRole
                ? `${selectedRole.permissions.length} permission${selectedRole.permissions.length === 1 ? "" : "s"}. Manage what each role can do in the Roles tab.`
                : "Pick a role."}
          </p>
        </div>
        {editing ? (
          <Switch
            checked={form.isActive}
            onChange={(checked) => setForm((f) => ({ ...f, isActive: checked }))}
            disabled={isSelf}
            label="Active"
            description={
              isSelf
                ? "You can't deactivate your own account."
                : "Inactive users can't sign in. Deactivating signs them out immediately."
            }
          />
        ) : null}
        {!isSelf ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={editing ? "Reset password" : "Password"}
              hint={editing ? "Leave blank to keep the current one." : "At least 8 characters."}
            >
              <Input
                type="password"
                autoComplete="new-password"
                value={form.password}
                onChange={(event) => setForm((f) => ({ ...f, password: event.target.value }))}
                required={passwordRequired}
              />
            </Field>
            <Field label="Confirm password" hint={mismatch ? "Passwords don't match." : undefined}>
              <Input
                type="password"
                autoComplete="new-password"
                value={form.confirm}
                aria-invalid={mismatch}
                onChange={(event) => setForm((f) => ({ ...f, confirm: event.target.value }))}
                required={passwordRequired || form.password.length > 0}
              />
            </Field>
          </div>
        ) : (
          <p className="text-xs text-slate-500">Change your own password from the My profile tab.</p>
        )}
        <div className="flex justify-end gap-2 border-t border-white/5 pt-4">
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={save.isPending}
            disabled={!passwordOk || !form.roleId || (!editing && form.username.length < 3)}
          >
            {editing ? "Save changes" : "Create user"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function UsersTab({ rolesData, grantable }: { rolesData: RolesResponse | undefined; grantable: (r: Role) => boolean }) {
  const { user: me } = useAuth();
  const queryClient = useQueryClient();
  const snackbar = useSnackbar();
  const usersQuery = useQuery({
    queryKey: ["users"],
    queryFn: () => api<{ users: ManagedUser[] }>("/users"),
  });
  const [modal, setModal] = useState<{ open: boolean; editing: ManagedUser | null; key: number }>({
    open: false,
    editing: null,
    key: 0,
  });
  const [deleteTarget, setDeleteTarget] = useState<ManagedUser | null>(null);
  const roles = rolesData?.roles || [];
  const roleById = new Map(roles.map((r) => [r.id, r]));

  const remove = useMutation({
    mutationFn: (id: number) => api(`/users/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      snackbar.success("User deleted");
      setDeleteTarget(null);
      queryClient.invalidateQueries({ queryKey: ["users"] });
      queryClient.invalidateQueries({ queryKey: ["roles"] });
    },
    onError: (error) => snackbar.error(errorMessage(error, "Couldn't delete the user")),
  });

  const open = (editing: ManagedUser | null) =>
    setModal((m) => ({ open: true, editing, key: m.key + 1 }));
  const users = usersQuery.data?.users || [];

  return (
    <>
      <Card>
        <CardHeader
          title="Users"
          subtitle={`${users.length} account${users.length === 1 ? "" : "s"} · each user gets one role`}
          action={
            <Button variant="primary" onClick={() => open(null)} disabled={!rolesData}>
              <UserPlus className="h-4 w-4" /> New user
            </Button>
          }
        />
        {usersQuery.isLoading ? (
          <SkeletonRows rows={3} label="Loading users" />
        ) : users.length === 0 ? (
          <EmptyState icon={<UsersIcon className="h-8 w-8" />} title="No users yet" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/[0.07] text-left text-xs font-medium text-slate-500">
                <tr>
                  <th className="px-5 py-3 font-medium">User</th>
                  <th className="px-3 py-3 font-medium">Role</th>
                  <th className="px-3 py-3 font-medium">Status</th>
                  <th className="px-3 py-3 font-medium">Last sign-in</th>
                  <th className="px-3 py-3 font-medium">Created</th>
                  <th className="px-5 py-3 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {users.map((u) => {
                  const role = roleById.get(u.role.id);
                  const editable = !role || grantable(role);
                  const isSelf = u.id === me.id;
                  return (
                    <tr key={u.id} className="hover:bg-white/[0.02]">
                      <td className="px-5 py-3">
                        <p className="font-medium text-slate-200">
                          {u.displayName || u.username}
                          {isSelf ? <span className="ml-2 text-[11px] font-normal text-slate-500">(you)</span> : null}
                        </p>
                        {u.displayName ? <p className="font-mono text-[11px] text-slate-500">{u.username}</p> : null}
                      </td>
                      <td className="px-3 py-3">
                        <Badge tone={u.role.key === "admin" ? "violet" : "blue"}>{u.role.name}</Badge>
                      </td>
                      <td className="px-3 py-3">
                        {u.isActive ? <Badge tone="green">active</Badge> : <Badge tone="neutral">inactive</Badge>}
                      </td>
                      <td className="px-3 py-3 text-slate-400" title={fmtDate(u.lastLoginAt)}>
                        {u.lastLoginAt ? timeAgo(u.lastLoginAt) : "never"}
                      </td>
                      <td className="px-3 py-3 text-slate-400">{fmtDate(u.createdAt)}</td>
                      <td className="px-5 py-3">
                        <div className="flex justify-end gap-1">
                          <Tooltip content={editable ? "Edit user" : "This user has permissions you don't have"} side="left">
                            <button
                              type="button"
                              onClick={() => open(u)}
                              disabled={!editable || !rolesData}
                              className="rounded-lg p-1.5 text-slate-500 hover:bg-white/5 hover:text-accent-300 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-slate-500"
                              aria-label={`Edit ${u.username}`}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                          </Tooltip>
                          <Tooltip content={isSelf ? "You can't delete yourself" : "Delete user"} side="left">
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(u)}
                              disabled={isSelf || !editable}
                              className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-slate-500"
                              aria-label={`Delete ${u.username}`}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </Tooltip>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {modal.open || modal.key ? (
        <UserModal
          key={modal.key}
          open={modal.open}
          onClose={() => setModal((m) => ({ ...m, open: false }))}
          editing={modal.editing}
          roles={roles}
          grantable={grantable}
        />
      ) : null}

      <ConfirmModal
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && remove.mutate(deleteTarget.id)}
        title={`Delete ${deleteTarget?.username ?? "user"}?`}
        description="They'll be signed out and can no longer sign in."
        confirmLabel="Delete user"
        loading={remove.isPending}
      >
        Their past actions stay in the audit log. To block access temporarily instead, edit the user and turn off
        Active.
      </ConfirmModal>
    </>
  );
}

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

function RoleModal({
  open,
  onClose,
  editing,
  template,
  catalog,
}: {
  open: boolean;
  onClose: () => void;
  editing: Role | null;
  /** Prefill for "Duplicate". */
  template: Role | null;
  catalog: PermissionDef[];
}) {
  const { user: me } = useAuth();
  const queryClient = useQueryClient();
  const snackbar = useSnackbar();
  const source = editing || template;
  const held = new Set(me.permissions);
  const canHold = (key: Permission) => me.isAdmin || held.has(key);
  const locked = Boolean(editing?.locked);
  // Roles with permissions beyond ours are shown, but not editable.
  const readOnly = locked || Boolean(editing && !editing.permissions.every(canHold));
  const [name, setName] = useState(editing?.name || (template ? `${template.name} copy` : ""));
  const [description, setDescription] = useState(source?.description || "");
  const [selected, setSelected] = useState<Set<Permission>>(() =>
    // A duplicate can only carry over what we're allowed to grant.
    new Set((source?.permissions || []).filter((p) => editing || canHold(p))),
  );

  const toggle = (key: Permission, on: boolean) =>
    setSelected((current) => (on ? withDependencies(current, key, catalog) : withoutDependents(current, key, catalog)));

  const toggleGroup = (defs: PermissionDef[], on: boolean) =>
    setSelected((current) => {
      let next = current;
      for (const def of defs) {
        if (!canHold(def.key)) continue;
        next = on ? withDependencies(next, def.key, catalog) : withoutDependents(next, def.key, catalog);
      }
      return next;
    });

  const save = useMutation({
    mutationFn: () => {
      const body = JSON.stringify({ name, description, permissions: Array.from(selected) });
      return editing
        ? api(`/roles/${editing.id}`, { method: "PATCH", body })
        : api("/roles", { method: "POST", body });
    },
    onSuccess: () => {
      snackbar.success(editing ? "Role updated" : `Role ${name} created`);
      queryClient.invalidateQueries({ queryKey: ["roles"] });
      queryClient.invalidateQueries({ queryKey: ["users"] });
      queryClient.invalidateQueries({ queryKey: ["me"] });
      onClose();
    },
    onError: (error) => snackbar.error(errorMessage(error, "Couldn't save the role")),
  });

  const label = (key: Permission) => catalog.find((d) => d.key === key)?.label || key;
  const dangerousCount = catalog.filter((d) => d.dangerous && selected.has(d.key)).length;

  return (
    <Modal
      open={open}
      onClose={onClose}
      wide
      title={readOnly ? editing!.name : editing ? `Edit ${editing.name}` : "New role"}
      subtitle={
        locked
          ? "This role always has every permission, including ones added in future versions."
          : readOnly
            ? "This role has permissions you don't hold, so you can view it but not change it."
            : "Turn on exactly what members of this role may do. Dependencies are added for you."
      }
    >
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (!readOnly) save.mutate();
        }}
      >
        {!readOnly ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name">
              <Input autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} required minLength={2} />
            </Field>
            <Field label="Description" hint="Optional.">
              <Textarea rows={1} value={description} maxLength={300} onChange={(e) => setDescription(e.target.value)} />
            </Field>
          </div>
        ) : null}

        <div className="space-y-4">
          {groupPermissions(catalog).map(([group, defs]) => {
            const grantableDefs = defs.filter((d) => canHold(d.key));
            const allOn = grantableDefs.length > 0 && grantableDefs.every((d) => selected.has(d.key));
            return (
              <fieldset key={group} className="rounded-2xl border border-white/[0.08] p-4">
                <div className="mb-3 flex items-center justify-between gap-3">
                  <legend className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{group}</legend>
                  {!readOnly && grantableDefs.length > 1 ? (
                    <button
                      type="button"
                      className="text-[11px] font-medium text-accent-300 hover:text-accent-200"
                      onClick={() => toggleGroup(defs, !allOn)}
                    >
                      {allOn ? "Clear all" : "Select all"}
                    </button>
                  ) : null}
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  {defs.map((def) => {
                    const checked = locked || selected.has(def.key);
                    const blocked = !canHold(def.key);
                    const description = (
                      <>
                        {def.description}
                        {def.requires?.length ? (
                          <span className="block text-slate-600">Also needs: {def.requires.map(label).join(", ")}</span>
                        ) : null}
                        {blocked && !readOnly ? <span className="block text-amber-400/80">You don't hold this permission, so you can't grant it.</span> : null}
                      </>
                    );
                    return (
                      <Checkbox
                        key={def.key}
                        checked={checked}
                        onChange={(on) => toggle(def.key, on)}
                        disabled={readOnly || blocked}
                        tone={def.dangerous ? "warning" : "accent"}
                        label={
                          <span className="inline-flex flex-wrap items-center gap-1.5">
                            {def.label}
                            {def.dangerous ? (
                              <Badge tone="amber" className="!px-1.5 !py-0 text-[10px]">
                                sensitive
                              </Badge>
                            ) : null}
                          </span>
                        }
                        description={description}
                      />
                    );
                  })}
                </div>
              </fieldset>
            );
          })}
        </div>

        {!readOnly && selected.has("users.manage") ? (
          <div className="flex gap-3 rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs leading-relaxed text-slate-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              Members of this role can create users and roles. They can only grant permissions this role holds, but treat it
              as an administrative role.
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/5 pt-4">
          <p className="text-xs text-slate-500">
            {locked ? catalog.length : selected.size} of {catalog.length} permissions
            {!locked && dangerousCount ? ` · ${dangerousCount} sensitive` : ""}
          </p>
          <div className="flex gap-2">
            <Button type="button" onClick={onClose}>
              {readOnly ? "Close" : "Cancel"}
            </Button>
            {!readOnly ? (
              <Button type="submit" variant="primary" loading={save.isPending} disabled={name.trim().length < 2}>
                {editing ? "Save role" : "Create role"}
              </Button>
            ) : null}
          </div>
        </div>
      </form>
    </Modal>
  );
}

function RolesTab({ data, isLoading, grantable }: { data: RolesResponse | undefined; isLoading: boolean; grantable: (r: Role) => boolean }) {
  const queryClient = useQueryClient();
  const snackbar = useSnackbar();
  const [modal, setModal] = useState<{ open: boolean; editing: Role | null; template: Role | null; key: number }>({
    open: false,
    editing: null,
    template: null,
    key: 0,
  });
  const [deleteTarget, setDeleteTarget] = useState<Role | null>(null);

  const remove = useMutation({
    mutationFn: (id: number) => api(`/roles/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      snackbar.success("Role deleted");
      setDeleteTarget(null);
      queryClient.invalidateQueries({ queryKey: ["roles"] });
    },
    onError: (error) => snackbar.error(errorMessage(error, "Couldn't delete the role")),
  });

  const open = (editing: Role | null, template: Role | null = null) =>
    setModal((m) => ({ open: true, editing, template, key: m.key + 1 }));
  const catalog = data?.permissions || [];
  const roles = data?.roles || [];

  return (
    <>
      <Card>
        <CardHeader
          title="Roles"
          subtitle="A role is a named set of permissions. Changes apply to its members immediately."
          action={
            <Button variant="primary" onClick={() => open(null)} disabled={!data}>
              <Plus className="h-4 w-4" /> New role
            </Button>
          }
        />
        {isLoading ? (
          <SkeletonRows rows={3} label="Loading roles" />
        ) : (
          <ul className="divide-y divide-white/5">
            {roles.map((role) => {
              const editable = !role.locked && grantable(role);
              const sensitive = catalog.filter((d) => d.dangerous && role.permissions.includes(d.key)).length;
              return (
                <li key={role.id} className="flex flex-col gap-3 px-6 py-4 sm:flex-row sm:items-center">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-semibold text-slate-100">{role.name}</p>
                      {role.locked ? (
                        <Badge tone="violet">
                          <ShieldCheck className="h-3 w-3" /> full access
                        </Badge>
                      ) : role.isSystem ? (
                        <Badge tone="neutral">built-in</Badge>
                      ) : null}
                    </div>
                    {role.description ? <p className="mt-0.5 text-xs text-slate-500">{role.description}</p> : null}
                    <p className="mt-1 text-[11px] text-slate-500">
                      <span className="num text-slate-300">{role.permissions.length}</span>/{catalog.length} permissions
                      {sensitive ? (
                        <>
                          {" · "}
                          <span className="text-amber-300/90">{sensitive} sensitive</span>
                        </>
                      ) : null}
                      {" · "}
                      <span className="num text-slate-300">{role.userCount}</span> user{role.userCount === 1 ? "" : "s"}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-1.5">
                    <Button size="sm" onClick={() => open(role)}>
                      {role.locked || !editable ? "View" : (
                        <>
                          <Pencil className="h-3.5 w-3.5" /> Edit
                        </>
                      )}
                    </Button>
                    <Tooltip content="Duplicate into a new role">
                      <Button size="sm" variant="ghost" onClick={() => open(null, role)} aria-label={`Duplicate ${role.name}`}>
                        <Copy className="h-3.5 w-3.5" />
                      </Button>
                    </Tooltip>
                    {!role.isSystem ? (
                      <Tooltip content={role.userCount ? "Move its users to another role first" : "Delete role"}>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setDeleteTarget(role)}
                          disabled={role.userCount > 0 || !editable}
                          aria-label={`Delete ${role.name}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </Tooltip>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {data && (modal.open || modal.key) ? (
        <RoleModal
          key={modal.key}
          open={modal.open}
          onClose={() => setModal((m) => ({ ...m, open: false }))}
          editing={modal.editing}
          template={modal.template}
          catalog={catalog}
        />
      ) : null}

      <ConfirmModal
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && remove.mutate(deleteTarget.id)}
        title={`Delete the ${deleteTarget?.name ?? ""} role?`}
        description="This can't be undone."
        confirmLabel="Delete role"
        loading={remove.isPending}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function Profile() {
  const { user, can } = useAuth();
  const manage = can("users.manage");
  const [params, setParams] = useSearchParams();
  const requested = params.get("tab") || "profile";
  const tab = manage && ["users", "roles"].includes(requested) ? requested : "profile";

  const rolesQuery = useQuery({
    queryKey: ["roles"],
    queryFn: () => api<RolesResponse>("/roles"),
    enabled: manage,
  });
  const catalogQuery = useQuery({
    queryKey: ["permissions"],
    queryFn: () => api<{ permissions: PermissionDef[] }>("/permissions"),
    staleTime: Infinity,
  });
  const held = useMemo(() => new Set(user.permissions), [user.permissions]);
  const grantable = (role: Role) => user.isAdmin || role.permissions.every((p) => held.has(p));

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight text-slate-100">
          {manage ? "Profile & access" : "Your profile"}
        </h2>
        <p className="mt-1 text-sm text-slate-500">
          {manage
            ? "Your account, plus the users who can sign in and what each role may do."
            : "Your account details and what your role lets you do."}
        </p>
      </div>

      {manage ? (
        <Tabs
          tabs={[
            { id: "profile", label: "My profile" },
            { id: "users", label: "Users" },
            { id: "roles", label: "Roles", count: rolesQuery.data?.roles.length },
          ]}
          active={tab}
          onChange={(next) => setParams(next === "profile" ? {} : { tab: next }, { replace: true })}
        />
      ) : null}

      {tab === "users" ? (
        <UsersTab rolesData={rolesQuery.data} grantable={grantable} />
      ) : tab === "roles" ? (
        <RolesTab data={rolesQuery.data} isLoading={rolesQuery.isLoading} grantable={grantable} />
      ) : (
        <MyProfile catalog={catalogQuery.data?.permissions} />
      )}
    </div>
  );
}
