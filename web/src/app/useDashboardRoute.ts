import { useCallback, useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";

export const pagePaths = {
  agents: "/agents",
  population: "/population",
  results: "/results",
  activity: "/activity",
  settings: "/settings",
} as const;
export type Page = keyof typeof pagePaths;

export function useDashboardRoute() {
  const location = useLocation();
  const navigate = useNavigate();
  const page =
    (Object.keys(pagePaths) as Page[]).find(
      (key) => pagePaths[key] === location.pathname,
    ) ?? "agents";
  const params = new URLSearchParams(location.search);
  useEffect(() => {
    if (
      !Object.values(pagePaths).includes(
        location.pathname as (typeof pagePaths)[Page],
      )
    )
      void navigate(
        {
          pathname: pagePaths.agents,
          search: location.search,
          hash: window.location.hash,
        },
        { replace: true },
      );
  }, [location.pathname, location.search, navigate]);
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [location.pathname]);
  // Page-level query parameters (such as ?research=) survive navigation;
  // per-page selections do not.
  const hrefFor = useCallback(
    (next: Page, target: string | null = null) => {
      const query = new URLSearchParams(location.search);
      query.delete("agent");
      query.delete("worker");
      if (target && next === "agents") query.set("agent", target);
      if (target && next === "population") query.set("worker", target);
      const search = query.toString() ? "?" + query.toString() : "";
      return { pathname: pagePaths[next], search };
    },
    [location.search],
  );
  const openPage = useCallback(
    (next: Page, target: string | null = null) => {
      const href = hrefFor(next, target);
      if (
        href.pathname !== location.pathname ||
        href.search !== location.search
      )
        void navigate(href);
    },
    [hrefFor, location.pathname, location.search, navigate],
  );
  return {
    page,
    agentTarget: page === "agents" ? params.get("agent") : null,
    selectedWorker: page === "population" ? params.get("worker") : null,
    openPage,
    hrefFor,
  };
}
