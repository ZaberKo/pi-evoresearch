import { Agent, fetch, type RequestInit } from "undici";

// Pi's global dispatcher can proxy even loopback requests. Keep local traffic
// on its own connection pool without changing how Pi reaches model providers.
const direct = new Agent();

export function fetchLocal(url: string, init?: RequestInit) {
  return fetch(url, { ...init, dispatcher: direct, redirect: "error" });
}
