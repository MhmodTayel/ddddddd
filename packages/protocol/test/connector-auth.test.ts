import { describe, expect, it } from "vitest";
import { b64uEncode } from "../src/base64url.ts";
import { signConnectorRequest, verifyConnectorRequest } from "../src/node/index.ts";

const secret = b64uEncode(new Uint8Array(32).fill(7));
const secrets = new Map([["tz-web", [{ kid: "ik1", secret, status: "active" as const }]]]);
const req = { method: "POST", pathWithQuery: "/v1/admissions/j1/consume", body: '{"rid":"r"}' };

describe("connector request auth", () => {
  it("round-trips", () => {
    const headers = signConnectorRequest(req, { iid: "tz-web", kid: "ik1", secret }, 1000);
    expect(verifyConnectorRequest({ ...req, headers }, secrets, 1030)).toEqual({
      ok: true,
      iid: "tz-web",
      kid: "ik1",
    });
  });
  it("rejects tampering, staleness and unknown keys", () => {
    const headers = signConnectorRequest(req, { iid: "tz-web", kid: "ik1", secret }, 1000);
    expect(verifyConnectorRequest({ ...req, body: "{}", headers }, secrets, 1000)).toMatchObject({
      reason: "bad_signature",
    });
    expect(
      verifyConnectorRequest({ ...req, pathWithQuery: "/x", headers }, secrets, 1000),
    ).toMatchObject({ reason: "bad_signature" });
    expect(verifyConnectorRequest({ ...req, headers }, secrets, 1061)).toMatchObject({
      reason: "stale",
    });
    expect(
      verifyConnectorRequest(
        { ...req, headers: { ...headers, "x-flowgate-kid": "zz" } },
        secrets,
        1000,
      ),
    ).toMatchObject({ reason: "unknown_kid" });
    expect(
      verifyConnectorRequest(
        { ...req, headers: { ...headers, "x-flowgate-integration": "zz" } },
        secrets,
        1000,
      ),
    ).toMatchObject({ reason: "unknown_integration" });
    expect(verifyConnectorRequest({ ...req, headers: {} }, secrets, 1000)).toMatchObject({
      reason: "missing",
    });
  });
});
