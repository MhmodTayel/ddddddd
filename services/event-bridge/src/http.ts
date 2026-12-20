import { createServer, type Server } from "node:http";
import type { Metrics } from "./metrics.ts";

export interface HttpDeps {
  metrics: Metrics;
  /** true while the consumer is subscribed. */
  ready: () => boolean;
}

export function startHttp(d: HttpDeps, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/healthz") json(200, { ok: true });
    else if (req.url === "/readyz") {
      const ok = d.ready();
      json(ok ? 200 : 503, { ok });
    } else if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
      res.end(d.metrics.render());
    } else res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}
