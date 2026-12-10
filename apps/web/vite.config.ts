import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root,
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true, sourcemap: true },
  server: {
    // `npm run web:dev` proxies the API to a running `factory serve` (default port 4317).
    proxy: { "/api": { target: "http://127.0.0.1:4317", changeOrigin: false } },
  },
});
