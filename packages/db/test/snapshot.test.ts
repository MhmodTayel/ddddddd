import { describe, expect, it } from "vitest";
import { toConnectorRoom } from "../src/publish.ts";
import { buildRoomSnapshot, ConfigValidationError } from "../src/snapshot.ts";
import { roomRow } from "./helpers.ts";

const bad = (over: Parameters<typeof roomRow>[0]) => () => buildRoomSnapshot(roomRow(over), 1);

describe("buildRoomSnapshot", () => {
  it("maps a row to the contract shape", () => {
    const at = new Date("2029-12-31T00:00:00Z");
    const s = buildRoomSnapshot(
      roomRow({
        venueEn: "V",
        venueAr: "م",
        messageEn: "hi",
        layoutId: "lay",
        layoutPublishedVersion: 3,
      }),
      7,
      at,
    );
    expect(s).toMatchObject({
      v: 1,
      rid: "r1",
      version: 7,
      title: { en: "R", ar: "ر" },
      venue: { en: "V", ar: "م" },
      startAt: "2030-01-01T10:00:00.000Z",
      pow: { enabled: true, diff: 8 },
      maxRedirects: 3,
      layoutRef: "lay@3",
      message: { en: "hi", ar: "" },
      publishedAt: at.toISOString(),
    });
  });

  it("carries attestedPowDiff and defaults the wave 6 fields (#103)", () => {
    const s = buildRoomSnapshot(roomRow({ attestedPowDiff: 4 }), 1);
    expect(s.attestedPowDiff).toBe(4);
    expect(buildRoomSnapshot(roomRow(), 1).attestedPowDiff).toBeNull();
    expect(s).toMatchObject({
      access: "public",
      dynamicOutflow: null,
      concurrencyCap: null,
      notify: { enabled: false, leadSec: 0 },
    });
  });

  it("layoutRef is null without a published layout version", () => {
    expect(buildRoomSnapshot(roomRow({ layoutId: "lay" }), 1).layoutRef).toBeNull();
    expect(buildRoomSnapshot(roomRow(), 1).layoutRef).toBeNull();
  });

  it("rejects outflowPerMin <= 0", () => {
    expect(bad({ outflowPerMin: 0 })).toThrow(ConfigValidationError);
  });

  it("rejects a bucket that cannot hold one token (bucket.capacity)", () => {
    expect(bad({ bucketBurstSec: 1, outflowPerMin: 59 })).toThrow(/bucket\.capacity/);
    expect(bad({ bucketBurstSec: 5, outflowPerMin: 11 })).toThrow(ConfigValidationError);
    expect(() => bad({ bucketBurstSec: 1, outflowPerMin: 60 })()).not.toThrow();
    expect(() => bad({ bucketBurstSec: 10, outflowPerMin: 6 })()).not.toThrow();
  });

  it("requires itemTtlSec >= queueNumberValiditySec + 900 (itemTtlSec.archive)", () => {
    expect(bad({ queueNumberValiditySec: 600, itemTtlSec: 1499 })).toThrow(/itemTtlSec\.archive/);
    expect(() => bad({ queueNumberValiditySec: 600, itemTtlSec: 1500 })()).not.toThrow();
  });

  it("rejects bad schedule order", () => {
    expect(bad({ prequeueStartAt: new Date("2030-01-01T10:01:00Z") })).toThrow(/prequeueStartAt/);
    expect(bad({ endAt: new Date("2030-01-01T09:00:00Z") })).toThrow(/startAt must be <= endAt/);
    expect(() =>
      buildRoomSnapshot(roomRow({ prequeueStartAt: null, endAt: null }), 1),
    ).not.toThrow();
  });

  it("requires queueNumberValiditySec >= 3 x pollAfterSec", () => {
    expect(bad({ queueNumberValiditySec: 44, pollAfterSec: 15 })).toThrow(/pollAfterSec/);
    expect(() => bad({ queueNumberValiditySec: 45, pollAfterSec: 15 })()).not.toThrow();
  });

  it("validates the target allowlist", () => {
    expect(bad({ targetUrlAllowlist: ["http://tazkarti.com/"] })).toThrow(/https/);
    expect(bad({ targetUrlAllowlist: ["not a url"] })).toThrow(/not a URL/);
    expect(bad({ targetUrlAllowlist: ["ftp://localhost/"] })).toThrow(/https/);
    expect(() => bad({ targetUrlAllowlist: ["http://localhost:3000/"] })()).not.toThrow();
    expect(() => bad({ targetUrlAllowlist: ["http://127.0.0.1:3000/x"] })()).not.toThrow();
  });

  it("reports every issue at once", () => {
    try {
      bad({ outflowPerMin: -1, targetUrlAllowlist: ["http://x.com"] })();
      expect.unreachable();
    } catch (e) {
      expect((e as ConfigValidationError).issues).toHaveLength(2);
    }
  });

  describe("safety net", () => {
    const sn = {
      activatePerMin: 600,
      deactivatePerMin: 200,
      deactivateAfterMin: 5,
      timeoutPolicy: "open" as const,
      timeoutSessionMin: 3,
      tryPassTimeoutMs: 500,
    };
    const net = (safetyNet: typeof sn | null, over: Parameters<typeof roomRow>[0] = {}) =>
      roomRow({ mode: "safety_net", safetyNet, ...over });

    it("maps room.safety_net into the snapshot (null for other modes)", () => {
      expect(buildRoomSnapshot(net(sn), 1).safetyNet).toEqual(sn);
      expect(buildRoomSnapshot(roomRow({ safetyNet: sn }), 1).safetyNet).toBeNull();
    });

    it("connector config carries only the connector-side fields", () => {
      expect(toConnectorRoom(net(sn), null).safetyNet).toEqual({
        timeoutPolicy: "open",
        timeoutSessionMin: 3,
        tryPassTimeoutMs: 500,
      });
      expect(toConnectorRoom(roomRow(), null).safetyNet).toBeNull();
    });

    it("announces the web login hand-off for rooms that use the login", () => {
      const flag = (identityPolicy: "none" | "optional" | "required") =>
        toConnectorRoom(roomRow({ identityPolicy }), null);
      expect(flag("none")).toMatchObject({ identityHandoff: false, identityRequired: false });
      expect(flag("optional")).toMatchObject({ identityHandoff: true, identityRequired: false });
      expect(flag("required")).toMatchObject({ identityHandoff: true, identityRequired: true });
    });

    it("is required when mode is safety_net", () => {
      expect(() => buildRoomSnapshot(net(null), 1)).toThrow(/safetyNet is required/);
    });

    it("validates hysteresis and ranges", () => {
      const t = (o: Partial<typeof sn>) => () => buildRoomSnapshot(net({ ...sn, ...o }), 1);
      expect(t({ deactivatePerMin: 600 })).toThrow(/deactivatePerMin must be < activatePerMin/);
      expect(t({ tryPassTimeoutMs: 299 })).toThrow(/300\.\.800/);
      expect(t({ tryPassTimeoutMs: 801 })).toThrow(/300\.\.800/);
      expect(t({ timeoutSessionMin: 0 })).toThrow(/1\.\.30/);
      expect(t({ timeoutSessionMin: 31 })).toThrow(/1\.\.30/);
      expect(t({ deactivateAfterMin: 0 })).toThrow(/deactivateAfterMin/);
      expect(
        t({ tryPassTimeoutMs: 300, timeoutSessionMin: 30, deactivatePerMin: 0 }),
      ).not.toThrow();
    });
  });
});
