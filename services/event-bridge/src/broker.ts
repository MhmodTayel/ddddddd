import amqp, { type ChannelModel } from "amqplib";
import type { Pino } from "./log.ts";

/** One shared AMQP connection, re-established lazily after it closes. */
export class Broker {
  private conn: Promise<ChannelModel> | null = null;
  private closing = false;

  constructor(
    private readonly url: string,
    private readonly log: Pino,
  ) {}

  connection(): Promise<ChannelModel> {
    if (this.closing) return Promise.reject(new Error("broker closing"));
    if (!this.conn) {
      const p = amqp.connect(this.url).then((c) => {
        c.on("error", (err: Error) => this.log.warn({ err }, "amqp connection error"));
        c.on("close", () => {
          this.log.warn("amqp connection closed");
          if (this.conn === p) this.conn = null;
        });
        return c;
      });
      this.conn = p;
      p.catch(() => {
        if (this.conn === p) this.conn = null;
      });
    }
    return this.conn;
  }

  async close(): Promise<void> {
    this.closing = true;
    const p = this.conn;
    this.conn = null;
    if (p) await (await p.catch(() => null))?.close().catch(() => undefined);
  }
}
