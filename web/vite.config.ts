import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));
const gateway = process.env.VERIGATE_DEV_API ?? "http://127.0.0.1:4317";

export default defineConfig({
  root,
  base: "./",
  publicDir: resolve(root, "../public"),
  plugins: [react()],
  build: { outDir: resolve(root, "../dist/web"), emptyOutDir: true },
  server: { host: "127.0.0.1", port: 5173, proxy: { "/api": gateway, "/a2a": gateway } },
});
