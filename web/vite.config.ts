import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { dashboardTls } from "../src/server/tls.js";
export default defineConfig(async ({ command }) => ({
  base: "./",
  plugins: [react()],
  resolve: {
    alias: {
      "@/": fileURLToPath(new URL("./src/", import.meta.url)),
      "@evo/": fileURLToPath(new URL("../src/", import.meta.url)),
    },
  },
  build: { outDir: "../dist/web", emptyOutDir: true },
  server: {
    https: command === "serve" ? await dashboardTls(null) : undefined,
    proxy: {
      "/api": {
        target: process.env.EVORESEARCH_SERVER ?? "https://127.0.0.1:4317",
        changeOrigin: true,
        secure: false,
      },
    },
  },
}));
