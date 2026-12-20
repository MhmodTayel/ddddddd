import { describe, expect, it } from "vitest";
import { nextEmitDelay } from "./hooks.ts";

describe("aria-live throttle", () => {
  it("emits immediately the first time, then at most once per gap", () => {
    expect(nextEmitDelay(null, 1000, 30_000)).toBe(0);
    expect(nextEmitDelay(1000, 11_000, 30_000)).toBe(20_000);
    expect(nextEmitDelay(1000, 31_000, 30_000)).toBe(0);
    expect(nextEmitDelay(1000, 99_000, 30_000)).toBe(0);
  });
});
