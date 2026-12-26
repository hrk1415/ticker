/** Production server for Ticker: serves the built client from `dist/` and the
Primus zkTLS API on `/api`. Run with `tsx server/serve.ts` (`npm start`).
*/
import { createReadStream, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPrimusApiHandler } from "./api";

const PORT = Number(process.env.PORT ?? 5186);
const DIST_DIR = path.join(process.cwd(), "dist");
const INDEX_HTML = path.join(DIST_DIR, "index.html");

function mimeType(file: string): string {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case ".html": return "text/html; charset=utf-8";
    case ".css": return "text/css; charset=utf-8";
    case ".js": return "application/javascript; charset=utf-8";
    case ".json": return "application/json; charset=utf-8";
    case ".svg": return "image/svg+xml";
    case ".png": return "image/png";
    case ".ico": return "image/x-icon";
    default: return "application/octet-stream";
  }
}

function serveFile(res: import("node:http").ServerResponse, file: string): void {
  if (!existsSync(file)) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
    return;
  }
  res.writeHead(200, { "content-type": mimeType(file), "cache-control": "public, max-age=31536000, immutable" });
  createReadStream(file).pipe(res);
}

export function start(): Server {
  const api = createPrimusApiHandler();
  const server = createServer(async (req, res) => {
    const url = req.url ?? "";
    const pathname = url.split("?", 1)[0];

    if (pathname.startsWith("/api/")) {
      await api(req, res);
      return;
    }

    // SPA fallback: every non-API route serves index.html so client-side
    // routing (hash levels) keeps working on refresh.
    if (pathname === "/" || !path.extname(pathname)) {
      serveFile(res, INDEX_HTML);
      return;
    }

    const file = path.join(DIST_DIR, pathname.slice(1));
    serveFile(res, file);
  });

  const host = process.env.HOST ?? "0.0.0.0";
  server.listen(PORT, host, () => {
    // eslint-disable-next-line no-console
    console.log(`Ticker is listening on http://localhost:${PORT}`);
    // eslint-disable-next-line no-console
    console.log(`  serving the built client from ${DIST_DIR}`);
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start();
}

