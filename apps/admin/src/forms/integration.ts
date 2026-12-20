import type {
  CreateIntegrationRequest,
  IntegrationDetail,
  IntegrationPatch,
  IntegrationRule,
  Trigger,
  TriggerOperator,
  TriggerPart,
} from "@flowgate/protocol";
import { t } from "../i18n/index.ts";

/** The create form's fields (strings; `cookieDomain` empty = none). */
export interface CreateState {
  id: string;
  name: string;
  hmacKid: string;
  queueBaseUrl: string;
  cookieDomain: string;
}

export const INTEGRATION_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
export const KID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export const emptyPart = (): TriggerPart => ({
  validator: "path",
  operator: "starts-with",
  values: [],
  negate: false,
  ignoreCase: true,
});
export const emptyTrigger = (): Trigger => ({ parts: [emptyPart()], logic: "and" });
export const emptyRule = (rid = ""): IntegrationRule => ({
  name: "",
  triggers: [emptyTrigger()],
  action: { type: "queue", rid },
});

/** Moves item `from` to `to` (clamped); returns a new array. */
export function move<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  if (from < 0 || from >= out.length) return out;
  const at = Math.max(0, Math.min(out.length - 1, to));
  const [x] = out.splice(from, 1);
  out.splice(at, 0, x as T);
  return out;
}

export const needsName = (p: TriggerPart) => p.validator === "cookie" || p.validator === "header";
export const needsValues = (op: TriggerOperator) => op !== "exists";

/** Issues keyed by path: `rules[2].name`, `rules[0].triggers[1].parts[0].values`, … */
export function validateRules(rules: IntegrationRule[]): Record<string, string> {
  const I = t.integrations.issues;
  const out: Record<string, string> = {};
  rules.forEach((r, i) => {
    const at = `rules[${i}]`;
    if (!r.name.trim()) out[`${at}.name`] = I.name;
    if (r.triggers.length === 0) out[`${at}.triggers`] = I.noTriggers;
    r.triggers.forEach((tr, j) => {
      const tp = `${at}.triggers[${j}]`;
      if (tr.parts.length === 0) out[`${tp}.parts`] = I.noParts;
      tr.parts.forEach((p, k) => {
        const pp = `${tp}.parts[${k}]`;
        if (needsName(p) && !(p.name ?? "").trim()) out[`${pp}.name`] = I.cookieName;
        if (needsValues(p.operator) && p.values.filter((v) => v.trim()).length === 0) {
          out[`${pp}.values`] = I.noValues;
        }
        if (p.operator === "regex") {
          for (const v of p.values) {
            try {
              new RegExp(v);
            } catch {
              out[`${pp}.values`] = I.regex;
            }
          }
        }
      });
    });
    if (r.action.type !== "ignore" && !r.action.rid.trim()) out[`${at}.action.rid`] = I.rid;
  });
  return out;
}

export function validateCreate(
  req: Pick<CreateIntegrationRequest, "id" | "name" | "hmacKid" | "queueBaseUrl">,
): Record<string, string> {
  const I = t.integrations.issues;
  const out: Record<string, string> = {};
  if (!INTEGRATION_ID_RE.test(req.id)) out.id = I.id;
  if (!req.name.trim()) out.name = I.required;
  if (!KID_RE.test(req.hmacKid)) out.hmacKid = I.kid;
  if (!/^https:\/\/[^\s/]+\S*$/.test(req.queueBaseUrl)) out.queueBaseUrl = I.https;
  return out;
}

/** Drops blank values and trims, so what is sent equals what the user sees. */
export function normalizeRules(rules: IntegrationRule[]): IntegrationRule[] {
  return rules.map((r) => ({
    ...r,
    name: r.name.trim(),
    triggers: r.triggers.map((tr) => ({
      ...tr,
      parts: tr.parts.map((p) => ({
        ...p,
        ...(p.name !== undefined ? { name: p.name.trim() } : {}),
        values: p.values.map((v) => v.trim()).filter(Boolean),
      })),
    })),
  }));
}

/** Human description of a rule: one line per trigger (any may match), and the action. */
export function describeRule(r: IntegrationRule): { when: string[]; action: string } {
  const I = t.integrations;
  const when = r.triggers.map((tr) =>
    tr.parts
      .map((p) =>
        I.summaryPart(
          needsName(p)
            ? `${I.validators[p.validator]} ${p.name ?? ""}`.trim()
            : I.validators[p.validator],
          I.operators[p.operator],
          p.values.join(" | "),
          p.negate,
        ),
      )
      .join(tr.logic === "and" ? " + " : " / "),
  );
  return { when, action: `${I.actions[r.action.type]}${r.action.rid ? ` (${r.action.rid})` : ""}` };
}

export interface FormState {
  name: string;
  hmacKid: string;
  queueBaseUrl: string;
  cookieDomain: string;
  rules: IntegrationRule[];
}

export const toForm = (d: IntegrationDetail): FormState => ({
  name: d.name,
  hmacKid: d.hmacKid,
  queueBaseUrl: d.queueBaseUrl ?? "",
  cookieDomain: d.cookieDomain ?? "",
  rules: structuredClone(d.rules),
});

/** Only the fields that differ: the PATCH body. */
export function buildIntegrationPatch(base: IntegrationDetail, f: FormState): IntegrationPatch {
  const p: IntegrationPatch = {};
  if (f.name.trim() !== base.name) p.name = f.name.trim();
  if (f.hmacKid !== base.hmacKid) p.hmacKid = f.hmacKid;
  if (f.queueBaseUrl !== (base.queueBaseUrl ?? "")) p.queueBaseUrl = f.queueBaseUrl;
  if (f.cookieDomain.trim() !== (base.cookieDomain ?? "")) {
    p.cookieDomain = f.cookieDomain.trim() || null;
  }
  const rules = normalizeRules(f.rules);
  if (JSON.stringify(rules) !== JSON.stringify(base.rules)) p.rules = rules;
  return p;
}
