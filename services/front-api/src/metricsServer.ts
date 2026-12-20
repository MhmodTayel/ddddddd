import { createServer, type Server } from "node:http";
import type { FrontMetrics } from "./metrics.ts";

/** Prometheus listener on its own port; the public listener never serves /metrics. */
export function startMetricsServer(metrics: FrontMetrics, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
      res.end(metrics.render());
    } else {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(port, "0.0.0.0", () => resolve(server)));
}
