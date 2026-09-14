import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  base: "./",
  plugins: [react()],
  build: { outDir: "../dist/web", emptyOutDir: true },
  server: {
    proxy: {
      "/api": {
        target: process.env.EVORESEARCH_SERVER ?? "http://127.0.0.1:4317",
        changeOrigin: true,
      },
    },
  },
});
