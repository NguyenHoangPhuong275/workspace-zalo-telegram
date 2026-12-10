import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    sourcemap: false,
    minify: "esbuild",
    target: "es2021",
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        toast: resolve(import.meta.dirname, "toast.html"),
      },
    },
  },
});
