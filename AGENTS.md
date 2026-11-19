# Project instructions

- Never modify or patch third-party code, including Pi, pi-subagents, or other plugins and dependencies. This includes dependency source edits, maintained patches, and runtime monkey-patching of third-party implementations. Do not propose such modifications as solutions. Implement changes within pi-evoresearch using supported third-party APIs and extension points; when those interfaces are insufficient, explain the limitation and discuss alternatives within this boundary.
- Use the installed pnpm for JavaScript/TypeScript development: pnpm install, pnpm exec and pnpm dlx. Do not use npm or npx, or add another package-manager lockfile. Always use pnpm's global store; never create a project-local `.pnpm-store` (run store-writing pnpm commands outside any sandbox that blocks the global store).
- Keep tmp/ outside the package workspace and release contents. Its repositories are optional design references, not implementation requirements.
- Design pi-evoresearch as a generic framework driven by a search-task Markdown file. Follow explicit user-defined edit scope and task rules; do not invent research objectives or constraints.
- The repository now contains the extension, runtime, dashboard, preparation skill and their design documents. Keep implementation claims tied to actual code and tests; remaining plan criteria are not proof of completed support.

- Support explicit forward database migrations starting at data format 11. Keep legacy handling in migration scripts and validate the current data format and evidence on normal runtime paths.
- Windows must remain runnable in best-effort mode; lack of Job Objects must not block startup. Document forced-termination limitations without promising POSIX process-group guarantees.
