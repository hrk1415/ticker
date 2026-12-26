import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { createPrimusApiHandler } from "./server/api";
import type { Plugin } from "vite";

/**
 * Mounts Ticker's Primus zkTLS API on `/api` during `npm run dev`.
 * Prod (`npm start`) serves the same handler via `server/serve.ts`.
 */
function primusApiPlugin(
  options: Parameters<typeof createPrimusApiHandler>[0] = {},
): Plugin {
  const handle = createPrimusApiHandler(options);
  return {
    name: "ticker-primus-api",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url || "";
        if (url.startsWith("/api/")) {
          void handle(req, res).catch((err) => {
            if (!res.writableEnded) {
              res.statusCode = 500;
              res.setHeader("content-type", "application/json");
              res.end(
                JSON.stringify({
                  error: {
                    code: "internal_error",
                    message: err instanceof Error ? err.message : String(err),
                  },
                }),
              );
            } else {
              next(err as Error);
            }
          });
          return;
        }
        next();
      });
    },
  } as Plugin;
}

export default defineConfig({
  plugins: [react(), primusApiPlugin()],
  server: { port: 5186 },
  preview: { port: 5186 },
  build: { outDir: "dist", sourcemap: false },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
