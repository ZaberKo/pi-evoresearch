/** Modules provided by the Pi instance loading this extension. */
export interface HostModules {
  modules: Record<string, unknown>;
  aliases: Record<string, string>;
}
let host: HostModules | undefined;
export function setHostModules(value: HostModules): void {
  host = value;
}
export function getHostModules(): HostModules {
  if (!host)
    throw new Error(
      "Load pi-evoresearch inside Pi before creating research sessions.",
    );
  return host;
}
