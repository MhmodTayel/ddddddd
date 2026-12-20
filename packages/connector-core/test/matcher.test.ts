import type { IntegrationRule, TriggerPart } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import {
  compilePart,
  compileRegex,
  compileRules,
  hasNestedQuantifier,
  MAX_INPUT_LEN,
  type MatchInput,
  matchRule,
} from "../src/index.ts";

const input: MatchInput = {
  url: "https://Tazkarti.com/Match/1?x=1",
  path: "/Match/1",
  host: "tazkarti.com",
  headers: { "user-agent": "Mozilla/5.0", "x-test": "yes" },
  cookies: { sid: "abc" },
};
const part = (
  p: Partial<TriggerPart> & Pick<TriggerPart, "validator" | "operator">,
): TriggerPart => ({
  values: [],
  negate: false,
  ignoreCase: false,
  ...p,
});
const run = (p: TriggerPart) => compilePart(p)(input);

describe("operators and validators", () => {
  it("equals / contains / starts-with / ends-with", () => {
    expect(run(part({ validator: "path", operator: "equals", values: ["/Match/1"] }))).toBe(true);
    expect(run(part({ validator: "path", operator: "equals", values: ["/match/1"] }))).toBe(false);
    expect(run(part({ validator: "path", operator: "contains", values: ["tch"] }))).toBe(true);
    expect(run(part({ validator: "path", operator: "starts-with", values: ["/x", "/Ma"] }))).toBe(
      true,
    );
    expect(run(part({ validator: "path", operator: "ends-with", values: ["/1"] }))).toBe(true);
  });
  it("ignoreCase", () => {
    expect(
      run(part({ validator: "path", operator: "equals", values: ["/match/1"], ignoreCase: true })),
    ).toBe(true);
    expect(
      run(
        part({ validator: "url", operator: "regex", values: ["^HTTPS://TAZ"], ignoreCase: true }),
      ),
    ).toBe(true);
  });
  it("negate", () => {
    expect(run(part({ validator: "host", operator: "equals", values: ["x"], negate: true }))).toBe(
      true,
    );
    expect(
      run(part({ validator: "host", operator: "equals", values: ["tazkarti.com"], negate: true })),
    ).toBe(false);
  });
  it("host, url, user-agent, header (case-insensitive name), cookie", () => {
    expect(run(part({ validator: "host", operator: "equals", values: ["tazkarti.com"] }))).toBe(
      true,
    );
    expect(run(part({ validator: "url", operator: "contains", values: ["?x=1"] }))).toBe(true);
    expect(
      run(part({ validator: "user-agent", operator: "starts-with", values: ["Mozilla"] })),
    ).toBe(true);
    expect(
      run(part({ validator: "header", name: "X-Test", operator: "equals", values: ["yes"] })),
    ).toBe(true);
    expect(
      run(part({ validator: "cookie", name: "sid", operator: "equals", values: ["abc"] })),
    ).toBe(true);
  });
  it("exists, and missing values never match (unless negated)", () => {
    expect(run(part({ validator: "cookie", name: "sid", operator: "exists" }))).toBe(true);
    expect(run(part({ validator: "cookie", name: "nope", operator: "exists" }))).toBe(false);
    expect(run(part({ validator: "cookie", name: "nope", operator: "equals", values: [""] }))).toBe(
      false,
    );
    expect(run(part({ validator: "header", name: "nope", operator: "exists", negate: true }))).toBe(
      true,
    );
  });
  it("cookie/header validators need a name", () => {
    expect(() => compilePart(part({ validator: "cookie", operator: "exists" }))).toThrow();
  });
  it("caps inputs at 2048 characters", () => {
    const long: MatchInput = { ...input, path: `${"a".repeat(MAX_INPUT_LEN)}END` };
    const p = compilePart(part({ validator: "path", operator: "ends-with", values: ["END"] }));
    expect(p(long)).toBe(false);
  });
});

describe("regex safeguards", () => {
  it.each(["(a+)+", "(a*)*", "(a+)*", "(.*a){2,}x", "((a+))+", "(a|b+)+c", "(x+x+)+y", "(a{2,})+"])(
    "rejects nested quantifier %s",
    (p) => {
      expect(hasNestedQuantifier(p)).toBe(true);
      expect(() => compileRegex(p, false)).toThrow(/nested/);
    },
  );
  it.each(["^/a+$", "(abc)+", "(a|b)+", "[(a+)]+", "\\(a+\\)+", "(a+)?", "^/item/\\d+$"])(
    "accepts %s",
    (p) => {
      expect(() => compileRegex(p, false)).not.toThrow();
    },
  );
  it("rejects patterns over 256 characters", () => {
    expect(() => compileRegex("a".repeat(257), false)).toThrow(/long/);
    expect(() => compileRegex("a".repeat(256), false)).not.toThrow();
  });
  it("skips and reports rules that fail to compile", () => {
    const bad: IntegrationRule = {
      name: "bad",
      triggers: [
        {
          logic: "and",
          parts: [part({ validator: "path", operator: "regex", values: ["(a+)+"] })],
        },
      ],
      action: { type: "queue", rid: "r" },
    };
    const good: IntegrationRule = {
      name: "good",
      triggers: [
        {
          logic: "and",
          parts: [part({ validator: "path", operator: "starts-with", values: ["/"] })],
        },
      ],
      action: { type: "queue", rid: "r" },
    };
    const c = compileRules([bad, good]);
    expect(c.skipped).toEqual([{ name: "bad", reason: "regex has nested quantifiers" }]);
    expect(matchRule(c, input)?.name).toBe("good");
  });
});

describe("rule evaluation", () => {
  const p = (v: string) => part({ validator: "path", operator: "starts-with", values: [v] });
  const rule = (name: string, triggers: IntegrationRule["triggers"]): IntegrationRule => ({
    name,
    triggers,
    action: { type: "queue", rid: name },
  });
  it("first matching rule wins; ANY trigger matches; and/or inside a trigger", () => {
    const c = compileRules([
      rule("a", [{ logic: "and", parts: [p("/Match"), p("/nope")] }]),
      rule("b", [
        { logic: "and", parts: [p("/nope")] },
        { logic: "or", parts: [p("/nope"), p("/Match")] },
      ]),
      rule("c", [{ logic: "and", parts: [p("/")] }]),
    ]);
    expect(matchRule(c, input)?.name).toBe("b");
  });
  it("a trigger without parts never matches", () => {
    expect(
      matchRule(compileRules([rule("e", [{ logic: "and", parts: [] }])]), input),
    ).toBeUndefined();
  });
});
