import { createServer, type Server } from "node:http";
import type { Controller } from "./controller.ts";

export function startHttp(controller: Controller, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ ok: true, id: controller.controllerId, led: controller.roomsLed() }),
      );
    } else if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
      res.end(controller.metrics.render());
    } else {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}
