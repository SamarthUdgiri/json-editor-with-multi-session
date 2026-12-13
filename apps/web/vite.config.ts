import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (normalized.includes("/node_modules/mermaid/")) {
            return "mermaid";
          }
          if (
            normalized.includes("/node_modules/shiki/") ||
            normalized.includes("/node_modules/@shikijs/core/") ||
            normalized.includes("/node_modules/@shikijs/engine-oniguruma/")
          ) {
            return "shiki";
          }
          if (normalized.includes("/node_modules/katex/")) {
            return "katex";
          }
          if (
            normalized.includes("/node_modules/codemirror/") ||
            normalized.includes("/node_modules/@codemirror/") ||
            normalized.includes("/node_modules/y-codemirror.next/")
          ) {
            return "codemirror";
          }
          return undefined;
        },
      },
    },
  },
});
