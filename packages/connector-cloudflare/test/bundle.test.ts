import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { build } from "esbuild";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs build script
import { buildWorker } from "../scripts/build.mjs";
import { baseEnv, ctxStub, FakeNet, snapshot, token } from "./harness.ts";

const dir = mkdtempSync(join(tmpdir(), "flowgate-cf-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("Worker bundle", () => {
  it("is a single ESM file without node: imports, require() or Node globals", async () => {
    const out = join(dir, "worker.mjs");
    const r = await buildWorker(out);
    const code = readFileSync(out, "utf8");
    expect(code).toMatch(/export\s*\{[^}]*as default/);
    expect(code).not.toMatch(/["']node:/);
    expect(code).not.toMatch(/\brequire\s*\(/);
    expect(code).not.toMatch(/\bBuffer\b/);
    expect(code).not.toMatch(/^\s*import\s/m); // no external imports left
    expect(code).not.toMatch(/^\s*export\s[^\n]*\sfrom\s/m);
    const inputs = Object.keys(r.metafile.inputs);
    expect(inputs.some((i: string) => i.includes("crypto-node"))).toBe(false);
    expect(inputs.some((i: string) => i.includes("crypto-web"))).toBe(true);
    expect(inputs.some((i: string) => i.startsWith("node:"))).toBe(false);
  });

  it("runs a full decision in a sandbox that has WebCrypto/fetch but no Node APIs (no process, Buffer, require)", async () => {
    const result = await build({
      entryPoints: [new URL("../src/worker.ts", import.meta.url).pathname],
      bundle: true,
      write: false,
      format: "iife",
      globalName: "Worker",
      platform: "neutral",
      target: "es2022",
      mainFields: ["module", "main"],
      conditions: ["workerd", "worker", "browser", "import"],
      logLevel: "silent",
    });
    const net = new FakeNet();
    const sandbox: Record<string, unknown> = {
      crypto: globalThis.crypto,
      TextEncoder,
      TextDecoder,
      URL,
      URLSearchParams,
      Headers,
      Request,
      Response,
      AbortSignal,
      Promise,
      console: { log() {}, warn() {}, error() {} },
      // Origin and control plane live in the sandbox's `fetch`.
      fetch: async (i: string | Request, init?: RequestInit) =>
        i instanceof Request ? new Response("origin-body") : net.fetch(i, init),
    };
    vm.createContext(sandbox);
    vm.runInContext(
      `${result.outputFiles[0]?.text ?? ""}; globalThis.__w = Worker.default;`,
      sandbox,
    );
    expect(sandbox.process).toBeUndefined();
    expect(sandbox.Buffer).toBeUndefined();
    const w = sandbox.__w as { fetch(r: Request, e: unknown, c: unknown): Promise<Response> };
    const env = baseEnv({ FLOWGATE_BOOTSTRAP_CONFIG: JSON.stringify(snapshot(1)) });
    const ctx = ctxStub();
    const redirect = await w.fetch(
      new Request("https://shop.test/buy/1", { headers: { accept: "text/html" } }),
      env,
      ctx,
    );
    expect(redirect.status).toBe(302);
    const accepted = await w.fetch(
      new Request(`https://shop.test/buy/1?flowgate_token=${token()}`, {
        headers: { accept: "text/html" },
      }),
      env,
      ctx,
    );
    expect(accepted.status).toBe(302);
    expect(accepted.headers.get("set-cookie")).toMatch(/^flowgate_s_r1=v1\./);
    const cookie = (accepted.headers.get("set-cookie") as string).split(";")[0] as string;
    const passed = await w.fetch(
      new Request("https://shop.test/buy/1", { headers: { cookie } }),
      env,
      ctx,
    );
    expect(await passed.text()).toBe("origin-body");
  });
});
