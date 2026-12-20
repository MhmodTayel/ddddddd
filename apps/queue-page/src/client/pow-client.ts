import PowWorker from "./pow.worker.ts?worker";
import { type PowMessage, powProgressPct } from "./pow-types.ts";

/** Runs the PoW in a dedicated worker; terminates it when done, failed or aborted. */
export function solveInWorker(
  nonce: string,
  diff: number,
  onProgress?: (pct: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new PowWorker();
    const finish = () => worker.terminate();
    worker.onmessage = (e: MessageEvent<PowMessage>) => {
      const m = e.data;
      if (m.type === "progress") onProgress?.(powProgressPct(m.tries, diff));
      else {
        finish();
        if (m.type === "done") resolve(m.solution);
        else reject(new Error(m.message));
      }
    };
    worker.onerror = (e) => {
      finish();
      reject(new Error(e.message || "pow worker failed"));
    };
    worker.postMessage({ nonce, diff });
  });
}
