import type { IntegrationDetail, IntegrationRule } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import {
  buildIntegrationPatch,
  describeRule,
  emptyRule,
  move,
  normalizeRules,
  toForm,
  validateCreate,
  validateRules,
} from "./integration.ts";

const good = (): IntegrationRule => ({
  name: "Checkout",
  triggers: [
    {
      logic: "and",
      parts: [
        {
          validator: "path",
          operator: "starts-with",
          values: ["/book/"],
          negate: false,
          ignoreCase: true,
        },
      ],
    },
  ],
  action: { type: "queue", rid: "egypt-morocco" },
});

describe("move", () => {
  it("reorders without mutating and clamps", () => {
    const a = ["a", "b", "c"];
    expect(move(a, 0, 2)).toEqual(["b", "c", "a"]);
    expect(move(a, 2, 0)).toEqual(["c", "a", "b"]);
    expect(move(a, 1, 99)).toEqual(["a", "c", "b"]);
    expect(move(a, 5, 0)).toEqual(a);
    expect(a).toEqual(["a", "b", "c"]);
  });
});

describe("validateRules", () => {
  it("accepts a complete rule", () => {
    expect(validateRules([good()])).toEqual({});
  });
  it("flags a blank rule at every level", () => {
    const m = validateRules([emptyRule()]);
    expect(m["rules[0].name"]).toBeTruthy();
    expect(m["rules[0].triggers[0].parts[0].values"]).toBeTruthy();
    expect(m["rules[0].action.rid"]).toBeTruthy();
  });
  it("needs a name for cookie/header parts, no values for 'exists', and a valid regex", () => {
    const r = good();
    const part = r.triggers[0]?.parts[0];
    if (!part) throw new Error("fixture");
    part.validator = "cookie";
    expect(validateRules([r])["rules[0].triggers[0].parts[0].name"]).toBeTruthy();
    part.name = "sid";
    part.operator = "exists";
    part.values = [];
    expect(validateRules([r])).toEqual({});
    part.operator = "regex";
    part.values = ["("];
    expect(validateRules([r])["rules[0].triggers[0].parts[0].values"]).toBeTruthy();
  });
  it("flags a rule with no triggers or an empty trigger", () => {
    const r = good();
    r.triggers = [];
    expect(validateRules([r])["rules[0].triggers"]).toBeTruthy();
    r.triggers = [{ parts: [], logic: "or" }];
    expect(validateRules([r])["rules[0].triggers[0].parts"]).toBeTruthy();
  });
  it("does not need a room for 'ignore'", () => {
    const r = good();
    r.action = { type: "ignore", rid: "" };
    expect(validateRules([r])).toEqual({});
  });
});

describe("validateCreate / normalize / describe", () => {
  it("validates id, kid and an https queue URL", () => {
    expect(
      validateCreate({
        id: "tazkarti-web",
        name: "Tazkarti web",
        hmacKid: "tazkarti-2026-01",
        queueBaseUrl: "https://queue.tazkarti.com",
      }),
    ).toEqual({});
    const bad = validateCreate({
      id: "X",
      name: "",
      hmacKid: "has space",
      queueBaseUrl: "http://x",
    });
    expect(Object.keys(bad).sort()).toEqual(["hmacKid", "id", "name", "queueBaseUrl"]);
  });
  it("trims names and drops blank values", () => {
    const r = good();
    r.name = "  Checkout ";
    const part = r.triggers[0]?.parts[0];
    if (part) part.values = [" /book/ ", "  "];
    const [n] = normalizeRules([r]);
    expect(n?.name).toBe("Checkout");
    expect(n?.triggers[0]?.parts[0]?.values).toEqual(["/book/"]);
  });
  it("describes a rule for the publish dialog", () => {
    const d = describeRule(good());
    expect(d.when[0]).toBe("Path starts with /book/");
    expect(d.action).toBe("Send to the queue (egypt-morocco)");
  });
});

describe("buildIntegrationPatch", () => {
  const base = (): IntegrationDetail => ({
    id: "web",
    name: "Web",
    hmacKid: "k1",
    queueBaseUrl: "https://q.example.com",
    publishedVersion: 1,
    publishedAt: null,
    dirty: false,
    ruleCount: 1,
    cookieDomain: null,
    rules: [good()],
    revision: 3,
    updatedAt: "2027-01-01T00:00:00.000Z",
    updatedBy: "x",
  });
  it("is empty when nothing changed", () => {
    const b = base();
    expect(buildIntegrationPatch(b, toForm(b))).toEqual({});
  });
  it("sends only what changed, with null for a cleared cookie domain", () => {
    const b = { ...base(), cookieDomain: ".tazkarti.com" };
    const f = toForm(b);
    f.name = " Web 2 ";
    f.cookieDomain = "";
    expect(buildIntegrationPatch(b, f)).toEqual({ name: "Web 2", cookieDomain: null });
  });
  it("sends the rules when they were reordered", () => {
    const b = base();
    b.rules = [good(), { ...good(), name: "Second" }];
    const f = toForm(b);
    f.rules = move(f.rules, 0, 1);
    expect(buildIntegrationPatch(b, f).rules?.map((r) => r.name)).toEqual(["Second", "Checkout"]);
  });
});
