import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3001",
        configure: (proxy) => {
          proxy.on("error", (_err, _req, res) => {
            // API server down: return JSON instead of Vite's opaque 500 page.
            if ("writeHead" in res) {
              res.writeHead(502, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  error:
                    "API server not reachable. Is it running? Start it with `npm run dev:api`.",
                }),
              );
            }
          });
        },
      },
    },
  },
});
