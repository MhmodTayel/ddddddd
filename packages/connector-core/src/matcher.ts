import type { IntegrationRule, Trigger, TriggerOperator, TriggerPart } from "@flowgate/protocol";

/** Inputs are truncated to this many characters before matching (ReDoS / memory safeguard). */
export const MAX_INPUT_LEN = 2048;
export const MAX_REGEX_LEN = 256;

/** The request view that rules are matched against. */
export interface MatchInput {
  url: string;
  path: string;
  host: string;
  headers: Record<string, string>;
  cookies: Record<string, string>;
}

export interface CompiledRule {
  name: string;
  action: IntegrationRule["action"];
  triggers: CompiledTrigger[];
}
export interface CompiledTrigger {
  logic: "and" | "or";
  parts: Array<(i: MatchInput) => boolean>;
}
export interface SkippedRule {
  name: string;
  reason: string;
}
export interface CompiledRules {
  rules: CompiledRule[];
  skipped: SkippedRule[];
}

// ---------- regex safeguards ----------
const isUnboundedQuantifierAt = (p: string, i: number): boolean => {
  const c = p[i];
  if (c === "+" || c === "*") return true;
  if (c === "{") {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(p.slice(i));
    if (!m) return false;
    return m[2] !== undefined && m[3] === ""; // {n,}
  }
  return false;
};
const isAnyQuantifierAt = (p: string, i: number): boolean =>
  isUnboundedQuantifierAt(p, i) || (p[i] === "{" && /^\{\d+(,\d*)?\}/.test(p.slice(i)));

/** True when a group that already contains an unbounded quantifier is itself repeated, e.g. `(a+)+`. */
export function hasNestedQuantifier(pattern: string): boolean {
  const stack: boolean[] = []; // per open group: contains an unbounded quantifier
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    if (c === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "(") stack.push(false);
    else if (c === ")") {
      const inner = stack.pop() ?? false;
      if (inner && isAnyQuantifierAt(pattern, i + 1) && pattern[i + 1] !== "?") return true;
      if (inner && stack.length > 0) stack[stack.length - 1] = true;
    } else if (isUnboundedQuantifierAt(pattern, i) && stack.length > 0) {
      stack[stack.length - 1] = true;
    }
  }
  return false;
}

export function compileRegex(pattern: string, ignoreCase: boolean): RegExp {
  if (pattern.length > MAX_REGEX_LEN) throw new Error("regex too long");
  if (hasNestedQuantifier(pattern)) throw new Error("regex has nested quantifiers");
  return new RegExp(pattern, ignoreCase ? "i" : "");
}

// ---------- parts ----------
function extract(part: TriggerPart, i: MatchInput): string | undefined {
  switch (part.validator) {
    case "url":
      return i.url;
    case "path":
      return i.path;
    case "host":
      return i.host;
    case "user-agent":
      return i.headers["user-agent"];
    case "header":
      return i.headers[(part.name ?? "").toLowerCase()];
    case "cookie":
      return i.cookies[part.name ?? ""];
  }
}

function valueMatcher(
  op: Exclude<TriggerOperator, "exists">,
  values: string[],
  ignoreCase: boolean,
): (s: string) => boolean {
  if (op === "regex") {
    const res = values.map((v) => compileRegex(v, ignoreCase));
    return (s) => res.some((r) => r.test(s));
  }
  const norm = (s: string) => (ignoreCase ? s.toLowerCase() : s);
  const vs = values.map(norm);
  switch (op) {
    case "equals":
      return (s) => vs.some((v) => norm(s) === v);
    case "contains":
      return (s) => vs.some((v) => norm(s).includes(v));
    case "starts-with":
      return (s) => vs.some((v) => norm(s).startsWith(v));
    case "ends-with":
      return (s) => vs.some((v) => norm(s).endsWith(v));
  }
}

export function compilePart(part: TriggerPart): (i: MatchInput) => boolean {
  if ((part.validator === "cookie" || part.validator === "header") && !part.name) {
    throw new Error(`${part.validator} validator needs a name`);
  }
  const test =
    part.operator === "exists"
      ? (s: string) => s.length > 0
      : valueMatcher(part.operator, part.values, part.ignoreCase);
  return (i) => {
    const raw = extract(part, i);
    const hit = raw === undefined ? false : test(raw.slice(0, MAX_INPUT_LEN));
    return part.negate ? !hit : hit;
  };
}

function compileTrigger(t: Trigger): CompiledTrigger {
  return { logic: t.logic, parts: t.parts.map(compilePart) };
}

/** Compile once at config load. A rule that fails to compile is skipped and reported. */
export function compileRules(rules: IntegrationRule[]): CompiledRules {
  const out: CompiledRules = { rules: [], skipped: [] };
  for (const r of rules) {
    try {
      out.rules.push({
        name: r.name,
        action: r.action,
        triggers: r.triggers.map(compileTrigger),
      });
    } catch (e) {
      out.skipped.push({ name: r.name, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

function triggerMatches(t: CompiledTrigger, i: MatchInput): boolean {
  if (t.parts.length === 0) return false;
  return t.logic === "and" ? t.parts.every((p) => p(i)) : t.parts.some((p) => p(i));
}

/** First rule (in order) with ANY matching trigger. */
export function matchRule(compiled: CompiledRules, i: MatchInput): CompiledRule | undefined {
  return compiled.rules.find((r) => r.triggers.some((t) => triggerMatches(t, i)));
}
