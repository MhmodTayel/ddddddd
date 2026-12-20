/// <reference lib="webworker" />
// Web Worker: scrypt PoW off the main thread (finding #32). Loaded with Vite's `?worker`.

import { solveWithProgress } from "./pow-solver.ts";
import type { PowMessage, PowRequest } from "./pow-types.ts";

const post = (m: PowMessage) => self.postMessage(m);

self.onmessage = (e: MessageEvent<PowRequest>) => {
  try {
    const solution = solveWithProgress(e.data, (tries) => post({ type: "progress", tries }));
    post({ type: "done", solution });
  } catch (err) {
    post({ type: "error", message: err instanceof Error ? err.message : "pow failed" });
  }
};
