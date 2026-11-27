// Central RBAC permission catalog. Every API route declares one of these (or
// "public"/"authenticated") in its route config; see enforcement in index.ts.

export interface PermissionDef {
  key: string;
  group: string;
  label: string;
  description: string;
  /** Destructive, data-exfiltrating, or privilege-granting. */
  dangerous?: boolean;
  /** Permissions that are meaningless without these; added automatically. */
  requires?: string[];
}

export const PERMISSIONS = [
  // Overview
  {
    key: "overview.view",
    group: "Overview",
    label: "View overview",
    description: "See the overview dashboard, backup statistics and repository size.",
    requires: ["projects.view"],
  },

  // Projects
  {
    key: "projects.view",
    group: "Projects",
    label: "View projects",
    description: "See projects, their snapshot lists, databases and recent jobs.",
  },
  {
    key: "projects.create",
    group: "Projects",
    label: "Add projects",
    description: "Add projects manually, from a compose file, or from detected containers.",
    requires: ["projects.view"],
  },
  {
    key: "projects.edit",
    group: "Projects",
    label: "Edit projects",
    description:
      "Change schedules, retention and compression, enable/disable, ignore detected projects and re-link containers.",
    requires: ["projects.view"],
  },
  {
    key: "projects.delete",
    group: "Projects",
    label: "Remove projects",
    description: "Remove a project from DeltaPostgres.",
    dangerous: true,
    requires: ["projects.view"],
  },

  // Backups & jobs
  {
    key: "backups.run",
    group: "Backups",
    label: "Back up now",
    description: "Start an on-demand Borg backup of a single project.",
    requires: ["projects.view"],
  },
  {
    key: "backups.runAll",
    group: "Backups",
    label: "Back up everything",
    description: "Queue a backup of every enabled project at once.",
    requires: ["projects.view"],
  },
  {
    key: "jobs.view",
    group: "Backups",
    label: "View activity & logs",
    description: "See the activity feed and read backup job logs.",
  },
  {
    key: "jobs.cancel",
    group: "Backups",
    label: "Cancel jobs",
    description: "Cancel a queued or running backup job.",
    requires: ["projects.view"],
  },

  // Snapshots
  {
    key: "snapshots.label",
    group: "Snapshots",
    label: "Rename snapshots",
    description: "Set the display label of a snapshot.",
    requires: ["projects.view"],
  },
  {
    key: "snapshots.verify",
    group: "Snapshots",
    label: "Verify snapshots",
    description: "Run an integrity check on a snapshot.",
    requires: ["projects.view"],
  },
  {
    key: "snapshots.download",
    group: "Snapshots",
    label: "Download snapshots",
    description: "Download database dumps stored inside a snapshot.",
    dangerous: true,
    requires: ["projects.view"],
  },
  {
    key: "snapshots.import",
    group: "Snapshots",
    label: "Import dumps",
    description: "Upload a .dump file and store it as a new snapshot.",
    requires: ["projects.view"],
  },
  {
    key: "snapshots.delete",
    group: "Snapshots",
    label: "Delete snapshots",
    description: "Permanently delete a snapshot from the backup repository.",
    dangerous: true,
    requires: ["projects.view"],
  },
  {
    key: "snapshots.restore",
    group: "Snapshots",
    label: "Restore snapshots",
    description: "Restore a snapshot into a live database, optionally overwriting it.",
    dangerous: true,
    requires: ["projects.view"],
  },
  {
    key: "database.dump",
    group: "Snapshots",
    label: "Take current snapshot",
    description: "Download a fresh pg_dump of the live database straight to the browser.",
    dangerous: true,
    requires: ["projects.view"],
  },

  // Servers
  {
    key: "servers.view",
    group: "Servers",
    label: "View servers",
    description: "See the Servers page and connection status.",
  },
  {
    key: "servers.manage",
    group: "Servers",
    label: "Manage servers",
    description: "Add, edit, test and delete Docker server connections and their credentials.",
    dangerous: true,
    requires: ["servers.view"],
  },
  {
    key: "servers.scan",
    group: "Servers",
    label: "Scan servers",
    description: "Scan a server for new PostgreSQL containers and auto-add them.",
    requires: ["servers.view"],
  },

  // Settings
  {
    key: "settings.view",
    group: "Settings",
    label: "View settings",
    description: "See global settings, including the notification webhook.",
  },
  {
    key: "settings.edit",
    group: "Settings",
    label: "Change settings",
    description: "Change global schedule, retention, compression, timezone and concurrency.",
    dangerous: true,
    requires: ["settings.view"],
  },
  {
    key: "audit.view",
    group: "Settings",
    label: "View audit log",
    description: "Read the audit log of every action taken in DeltaPostgres.",
  },

  // Administration
  {
    key: "users.manage",
    group: "Administration",
    label: "Manage users & roles",
    description:
      "Create, edit and remove users and roles. Can only grant permissions they hold themselves.",
    dangerous: true,
  },
] as const satisfies readonly PermissionDef[];

export type Permission = (typeof PERMISSIONS)[number]["key"];

/** Route-level access declaration. An array means "any of". */
export type RouteAccess = "public" | "authenticated" | Permission | Permission[];

export const ALL_PERMISSIONS: Permission[] = PERMISSIONS.map((p) => p.key);
const KNOWN = new Set<string>(ALL_PERMISSIONS);
const BY_KEY = new Map<string, PermissionDef>(PERMISSIONS.map((p) => [p.key, p]));

export function isPermission(value: string): value is Permission {
  return KNOWN.has(value);
}

/** Drop unknown keys and add every transitive dependency. */
export function normalizePermissions(values: readonly string[]): Permission[] {
  const out = new Set<Permission>();
  const visit = (key: string) => {
    if (!isPermission(key) || out.has(key)) return;
    out.add(key);
    for (const dep of BY_KEY.get(key)?.requires || []) visit(dep);
  };
  values.forEach(visit);
  return ALL_PERMISSIONS.filter((p) => out.has(p));
}

export const ADMIN_ROLE_KEY = "admin";

export interface BuiltinRole {
  key: string;
  name: string;
  description: string;
  permissions: Permission[];
  /** System roles can't be deleted. The admin role can't be edited either. */
  system: boolean;
}

export const BUILTIN_ROLES: BuiltinRole[] = [
  {
    key: ADMIN_ROLE_KEY,
    name: "Administrator",
    description: "Full access to everything, including users and roles.",
    permissions: ALL_PERMISSIONS,
    system: true,
  },
  {
    key: "operator",
    name: "Operator",
    description:
      "Runs day-to-day backups and manages projects. Cannot delete, restore, change global settings or manage access.",
    permissions: normalizePermissions([
      "overview.view",
      "projects.view",
      "projects.create",
      "projects.edit",
      "backups.run",
      "backups.runAll",
      "jobs.view",
      "jobs.cancel",
      "snapshots.label",
      "snapshots.verify",
      "snapshots.download",
      "servers.view",
      "servers.scan",
      "settings.view",
    ]),
    system: true,
  },
  {
    key: "viewer",
    name: "Viewer",
    description: "Read-only access to projects, activity and servers.",
    permissions: normalizePermissions([
      "overview.view",
      "projects.view",
      "jobs.view",
      "servers.view",
    ]),
    system: true,
  },
  {
    key: "snapshot-only",
    name: "Snapshot only",
    description: "Can see projects and take a current snapshot of their database. Nothing else.",
    permissions: normalizePermissions(["projects.view", "database.dump"]),
    system: false,
  },
];
