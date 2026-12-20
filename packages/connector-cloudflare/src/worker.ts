import { createFlowGateWorker } from "./handler.ts";

/** Default Worker entry: no `getUserId` (anonymous rooms). Bundled to `dist/worker.mjs`. */
export default createFlowGateWorker();
