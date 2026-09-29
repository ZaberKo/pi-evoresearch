import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti/native";

// Use native ESM even when this extension itself is loaded through Pi/Jiti.
const nativeLoader = createJiti(import.meta.url);
const resolvePath = createRequire(import.meta.url).resolve;

/** Isolate one installed package's ESM state without copying or rewriting it. */
export function createPackageLoader(
  root: string,
  aliases: Record<string, string>,
) {
  const scope = randomUUID();
  const parameter = "evoresearch_module_scope";
  const prefix = pathToFileURL(realpathSync(root)).href + "/";
  const directoryAliases = Object.entries(aliases)
    .filter(([, path]) => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    })
    .sort(([a], [b]) => b.length - a.length);
  const scoped = (url: string) => {
    const target = new URL(url);
    target.searchParams.set(parameter, scope);
    return target.href;
  };
  // Only imports made by this package instance are redirected. SDK modules and
  // other dependencies stay shared; another role's package keeps its own state.
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        !context.parentURL ||
        new URL(context.parentURL).searchParams.get(parameter) !== scope
      )
        return nextResolve(specifier, context);
      const directoryAlias = directoryAliases.find(([name]) =>
        specifier.startsWith(name + "/"),
      );
      const alias =
        aliases[specifier] ??
        (directoryAlias
          ? resolvePath(
              join(
                directoryAlias[1],
                specifier.slice(directoryAlias[0].length + 1),
              ),
            )
          : undefined);
      const result = nextResolve(
        alias ? pathToFileURL(alias).href : specifier,
        context,
      );
      return result.url.startsWith(prefix)
        ? { ...result, url: scoped(result.url) }
        : result;
    },
  });
  return {
    async load<T>(path: string): Promise<T> {
      return nativeLoader.import<T>(
        scoped(pathToFileURL(realpathSync(path)).href),
      );
    },
    dispose() {
      hook.deregister();
    },
  };
}
