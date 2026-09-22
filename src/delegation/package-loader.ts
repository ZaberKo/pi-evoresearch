import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti/native";

// Use native ESM even when this extension itself is loaded through Pi/Jiti.
const nativeLoader = createJiti(import.meta.url);

/** Isolate one installed package's ESM state without copying or rewriting it. */
export function createPackageLoader(
  root: string,
  aliases: Record<string, string>,
) {
  const scope = randomUUID();
  const parameter = "evoresearch_module_scope";
  const prefix = pathToFileURL(realpathSync(root)).href + "/";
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
      const alias = aliases[specifier];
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
