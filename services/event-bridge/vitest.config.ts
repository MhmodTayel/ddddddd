import { defineConfig } from "vitest/config";

// Every Controller discovers all published rooms in the shared database, so test files must not
// run concurrently (one file's controllers would lead and clean up another file's rooms).
export default defineConfig({
  test: { testTimeout: 30_000, hookTimeout: 30_000, fileParallelism: false },
});
