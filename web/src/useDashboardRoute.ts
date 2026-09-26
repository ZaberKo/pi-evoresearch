import { useCallback, useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";

const paths = {
  agents: "/agents",
  tree: "/population",
  results: "/results",
  activity: "/activity",
  settings: "/settings",
} as const;
export type Tab = keyof typeof paths;

export function useDashboardRoute() {
  const location = useLocation();
  const navigate = useNavigate();
  const tab =
    (Object.keys(paths) as Tab[]).find(
      (key) => paths[key] === location.pathname,
    ) ?? "agents";
  const params = new URLSearchParams(location.search);
  useEffect(() => {
    if (
      !Object.values(paths).includes(location.pathname as (typeof paths)[Tab])
    )
      void navigate(
        {
          pathname: paths.agents,
          search: location.search,
          hash: window.location.hash,
        },
        { replace: true },
      );
  }, [location.pathname, location.search, navigate]);
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [location.pathname]);
  const openPage = useCallback(
    (page: Tab, target: string | null = null) => {
      const query = new URLSearchParams(location.search);
      query.delete("agent");
      query.delete("worker");
      if (target && page === "agents") query.set("agent", target);
      if (target && page === "tree") query.set("worker", target);
      const search = query.toString() ? "?" + query.toString() : "";
      if (paths[page] !== location.pathname || search !== location.search)
        void navigate({ pathname: paths[page], search });
    },
    [location.pathname, location.search, navigate],
  );
  return {
    tab,
    agentTarget: tab === "agents" ? params.get("agent") : null,
    selected: tab === "tree" ? params.get("worker") : null,
    openPage,
  };
}
