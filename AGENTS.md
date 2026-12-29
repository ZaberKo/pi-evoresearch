# Project instructions

- Never modify or patch third-party code, including Pi, external plugins and dependencies. This includes dependency source edits, maintained patches, and runtime monkey-patching of third-party implementations. Do not propose such modifications as solutions. Implement changes within pi-evoresearch using supported third-party APIs and extension points; when those interfaces are insufficient, explain the limitation and discuss alternatives within this boundary.
- This repository maintains both `@zaberchann/pi-subagents` in `packages/subagents/` and `@zaberchann/pi-background-bash` in `packages/background-bash/`. Treat both as first-party code.
- Use the installed pnpm for JavaScript/TypeScript development: pnpm install, pnpm exec and pnpm dlx. Do not use npm or npx, or add another package-manager lockfile. Always use pnpm's global store; never create a project-local `.pnpm-store` (run store-writing pnpm commands outside any sandbox that blocks the global store).
- Keep tmp/ outside the package workspace and release contents. Its repositories are optional design references, not implementation requirements.
- Design pi-evoresearch as a generic framework driven by a search-task Markdown file. Follow explicit user-defined edit scope and task rules; do not invent research objectives or constraints.
- The repository now contains the extension, runtime, dashboard, preparation skill and their design documents. Keep implementation claims tied to actual code and tests; remaining plan criteria are not proof of completed support.

- Support explicit forward database migrations starting at data format 11. Keep legacy handling in migration scripts and validate the current data format and evidence on normal runtime paths.
- Windows must remain runnable in best-effort mode; lack of Job Objects must not block startup. Document forced-termination limitations without promising POSIX process-group guarantees.

## Pi and plugin upgrades

Upgrade Pi or its plugins only when the user explicitly requests an upgrade. A request to check versions, release notes, or compatibility authorizes investigation only.

1. Check installed, pinned and latest versions of Pi and the optional `pi-web-access` plugin. Read their GitHub release notes and check upstream issues for compatibility reports. The unrelated npm package `pi-subagents` is no longer a dependency. Do not install it alongside the bundled plugin.
2. Before upgrading, test the candidate releases in isolation. Review relevant upstream code and all three local integrations against the target Pi SDK.
   - Check Subagents session creation, model runtime ownership, tool inheritance, messaging, cancellation and TUI behavior.
   - Check Background Bash command execution, timeouts, shutdown and completion delivery.
   - Test both local plugins standalone and bundled with EvoResearch. Check their interaction in nested sessions and verify that research roles still work without web access. Test `pi-web-access` separately and alongside the bundled plugins.
   - If an incompatibility cannot be resolved within this repository or compatibility remains unclear, keep the current Pi version, report the blocker and wait for direction.
3. Once compatibility is confirmed, upgrade Pi and `pi-web-access` to their latest releases and synchronize versions across development dependencies, the lockfile, version-specific package manager settings, Docker and Podman as applicable. Update peer ranges in the affected packages only if their minimum supported Pi version changes. The three local packages share a release version independent of Pi.
4. Run the relevant regression suites, including both plugins' tests and `pnpm check:pack` for the published package layout. Summarize upstream changes, local adaptations and verification for each package.
