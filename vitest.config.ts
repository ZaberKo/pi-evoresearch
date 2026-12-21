import { defineConfig } from "vitest/config";

// These suites exercise project modules without creating a Pi host.
const coreTests = [
  "tests/{config,domain,store,task,util}/**/*.test.ts",
  "tests/process/{identity,state,windows}.test.ts",
];

export default defineConfig({
  test: {
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false,
    projects: [
      { extends: true, test: { name: "core", include: coreTests } },
      ...["subagents", "background-bash"].map((name) => ({
        extends: true as const,
        test: { name, include: [`packages/${name}/tests/**/*.test.ts`] },
      })),
      {
        extends: true,
        test: {
          name: "runtime",
          include: ["tests/**/*.test.ts"],
          exclude: coreTests,
          setupFiles: ["tests/setup-pi.ts"],
        },
      },
    ],
  },
});
