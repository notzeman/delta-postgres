import React from "react";
import { createBrowserRouter, Navigate } from "react-router-dom";
import { ShieldOff } from "lucide-react";
import App from "./App";
import { useCan } from "./auth";
import type { Permission } from "./types";
import { Card, EmptyState } from "./components/ui";
import Dashboard from "./pages/Dashboard";
import Projects from "./pages/Projects";
import ProjectDetail from "./pages/ProjectDetail";
import Servers from "./pages/Servers";
import Activity from "./pages/Activity";
import Settings from "./pages/Settings";
import Profile from "./pages/Profile";

function NoAccess() {
  return (
    <Card>
      <EmptyState
        icon={<ShieldOff className="h-8 w-8" />}
        title="You don't have access to this page"
        description="Ask an administrator to add the permission to your role."
      />
    </Card>
  );
}

function Guard({ permission, children }: { permission: Permission[]; children: React.ReactNode }) {
  const can = useCan();
  return can(...permission) ? <>{children}</> : <NoAccess />;
}

/** Land on the first page this user is allowed to see. */
function Home() {
  const can = useCan();
  if (can("overview.view")) return <Dashboard />;
  if (can("projects.view")) return <Navigate to="/projects" replace />;
  if (can("jobs.view")) return <Navigate to="/activity" replace />;
  if (can("servers.view")) return <Navigate to="/servers" replace />;
  if (can("settings.view", "audit.view")) return <Navigate to="/settings" replace />;
  return <Navigate to="/profile" replace />;
}

const guard = (permission: Permission[], element: React.ReactNode) => (
  <Guard permission={permission}>{element}</Guard>
);

export const router = createBrowserRouter([
  {
    element: <App />,
    children: [
      { path: "/", element: <Home /> },
      { path: "/projects", element: guard(["projects.view"], <Projects />) },
      { path: "/projects/:id", element: guard(["projects.view"], <ProjectDetail />) },
      { path: "/servers", element: guard(["servers.view"], <Servers />) },
      { path: "/activity", element: guard(["jobs.view"], <Activity />) },
      { path: "/settings", element: guard(["settings.view", "audit.view"], <Settings />) },
      { path: "/profile", element: <Profile /> },
      { path: "*", element: <Navigate to="/" replace /> },
    ],
  },
]);
