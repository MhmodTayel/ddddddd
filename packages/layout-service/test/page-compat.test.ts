import { PRESETS, withAssetOrigin } from "@flowgate/layout-presets";
import { describe, expect, it } from "vitest";
// Cross-package on purpose: the queue page's own client-side checks (defence in depth).
import { isSafeCss, parseLayout } from "../../../apps/queue-page/src/layout/validate.ts";
import { validateLayout } from "../src/index.ts";
import { htmlDoc, policy } from "./helpers.ts";

describe("server validation is at least as strict as the queue page", () => {
  for (const p of PRESETS) {
    it(`${p.id}: sanitized output is accepted unchanged by parseLayout`, () => {
      const res = validateLayout(withAssetOrigin(p.doc, policy.assetOrigin), policy);
      expect(res.ok).toBe(true);
      const parsed = parseLayout(JSON.parse(JSON.stringify(res.doc)));
      expect(parsed).not.toBeNull();
      expect(parsed?.mode).toBe(p.doc.mode);
    });
  }

  it("hostile CSS that survives scoping still passes isSafeCss", () => {
    const hostile = [
      '.a{content:"@import"}',
      ".a{background:url(https://evil.example/x)}",
      ".a{width:expression(1)}",
      ".a{behavior:url(x)}",
      '.a{content:"javascript:x"}',
      "/* @import */ .a{color:red}",
      ".a::after{content:'</style><script>'}",
      `.a{background:url(${policy.assetOrigin}/a.webp)}`,
    ];
    for (const css of hostile) {
      const res = validateLayout(
        htmlDoc('<flowgate-slot name="queue-status"></flowgate-slot>', css),
        policy,
      );
      const out = res.doc?.template?.css ?? "";
      expect(isSafeCss(out), `${css} → ${out}`).toBe(true);
    }
  });
});
