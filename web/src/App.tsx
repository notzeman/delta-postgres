import React, { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Outlet } from "react-router-dom";
import { api } from "./api";
import { AuthProvider } from "./auth";
import type { SessionUser } from "./types";
import Layout from "./components/Layout";
import Login from "./pages/Login";

export default function App() {
  const queryClient = useQueryClient();
  const meQuery = useQuery({
    queryKey: ["me"],
    queryFn: () => api<{ user: SessionUser | null }>("/auth/me"),
    retry: false,
    // Pick up role / permission changes made by an administrator.
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });

  useEffect(() => {
    const handler = () => {
      queryClient.invalidateQueries({ queryKey: ["me"] });
    };
    // A 403 usually means our permissions changed underneath us.
    window.addEventListener("dp:unauthorized", handler);
    window.addEventListener("dp:forbidden", handler);
    return () => {
      window.removeEventListener("dp:unauthorized", handler);
      window.removeEventListener("dp:forbidden", handler);
    };
  }, [queryClient]);

  if (meQuery.isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="flex items-center gap-3 text-sm text-slate-400">
          <span className="live-dot h-2 w-2 rounded-full bg-accent-400" />
          Loading DeltaPostgres…
        </div>
      </div>
    );
  }

  if (!meQuery.data?.user) {
    return (
      <Login
        onSuccess={() => {
          // Never show one user's cached data to the next.
          queryClient.clear();
          queryClient.invalidateQueries({ queryKey: ["me"] });
        }}
      />
    );
  }

  return (
    <AuthProvider user={meQuery.data.user}>
      <Layout user={meQuery.data.user}>
        <Outlet />
      </Layout>
    </AuthProvider>
  );
}
