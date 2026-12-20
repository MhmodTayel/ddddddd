import { HttpQueueClient } from "./http.ts";
import { MockQueueClient, mockConfigFromParams } from "./mock.ts";
import { envConfig, type RuntimeConfig } from "./runtimeConfig.ts";
import type { QueueClient } from "./types.ts";

export { loadRuntimeConfig, type RuntimeConfig } from "./runtimeConfig.ts";
export * from "./types.ts";

const MOCK_EPOCH_KEY = "flowgate:mock:epoch";

/** `?mock=1` (+ `speed`, `t`, `scenario`, …) selects the simulated room; otherwise the real API. */
export function createClient(
  params: URLSearchParams,
  config: RuntimeConfig = envConfig(),
): { client: QueueClient; mock: boolean } {
  if (params.get("mock") === "1") {
    let epoch = Date.now();
    try {
      const stored = Number(localStorage.getItem(MOCK_EPOCH_KEY));
      const fresh = params.get("reset") === "1" || !stored || Date.now() - stored > 3_600_000;
      if (fresh) localStorage.setItem(MOCK_EPOCH_KEY, String(epoch));
      else epoch = stored;
    } catch {
      // no storage: the mock simply restarts on reload
    }
    return {
      client: new MockQueueClient(mockConfigFromParams(params), Date.now, epoch),
      mock: true,
    };
  }
  return { client: new HttpQueueClient(config.frontApiUrl, config.assetsBaseUrl), mock: false };
}
