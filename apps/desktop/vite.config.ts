import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

function stripLegacyKatexFonts(): Plugin {
  return {
    name: "strip-legacy-katex-fonts",
    enforce: "pre",
    transform(code, id) {
      if (!id.endsWith("katex/dist/katex.min.css")) return null;
      return {
        code: code.replace(/,url\(fonts\/[^)]+\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g, ""),
        map: null,
      };
    },
  };
}

// Tauri expects a fixed port and must see Rust-side errors in the terminal.
export default defineConfig({
  plugins: [stripLegacyKatexFonts(), react(), tailwindcss()],
  resolve: { dedupe: ["katex"] },
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: { target: "safari16", chunkSizeWarningLimit: 1500 },
  // The highlighter worker (lib/highlight.worker.ts) loads Shiki's languages on demand.
  worker: { format: "es" },
});
