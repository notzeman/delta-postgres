import React, { createContext, useCallback, useContext, useMemo } from "react";
import type { Permission, SessionUser } from "./types";

interface AuthValue {
  user: SessionUser;
  /** True when the user holds any of the given permissions. */
  can: (...permissions: Permission[]) => boolean;
}

const AuthContext = createContext<AuthValue | null>(null);

export function AuthProvider({ user, children }: { user: SessionUser; children: React.ReactNode }) {
  const granted = useMemo(() => new Set(user.permissions), [user.permissions]);
  const can = useCallback(
    (...permissions: Permission[]) => permissions.some((p) => granted.has(p)),
    [granted],
  );
  const value = useMemo(() => ({ user, can }), [user, can]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}

export function useCan(): AuthValue["can"] {
  return useAuth().can;
}

/**
 * Hide UI the user can't use. The server enforces every permission
 * regardless; this only keeps restricted users from seeing dead buttons.
 */
export function Can({
  permission,
  children,
  fallback = null,
}: {
  permission: Permission | Permission[];
  children: React.ReactNode;
  fallback?: React.ReactNode;
}) {
  const can = useCan();
  const list = Array.isArray(permission) ? permission : [permission];
  return <>{can(...list) ? children : fallback}</>;
}
