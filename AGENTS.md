# Project instructions

- Use the installed pnpm for JavaScript/TypeScript development: pnpm install, pnpm exec and pnpm dlx. Do not use npm or npx, or add another package-manager lockfile. The current local pnpm version is 10.32.1.
- Keep tmp/ outside the package workspace and release contents. Its repositories are optional design references, not implementation requirements.
- Design pi-evoresearch as a generic framework driven by a search-task Markdown file. Follow explicit user-defined edit scope and task rules; do not invent research objectives or constraints.
- The repository now contains the extension, runtime, dashboard, preparation skill and their design documents. Keep implementation claims tied to actual code and tests; remaining plan criteria are not proof of completed support.

- Do not add compatibility layers or data migrations for older framework versions. Keep validation of current data and evidence integrity.
- Windows must remain runnable in best-effort mode; lack of Job Objects must not block startup. Document forced-termination limitations without promising POSIX process-group guarantees.
