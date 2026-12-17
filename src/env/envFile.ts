import { createHash } from "node:crypto";

/**
 * A Dokploy env is one string of `KEY=value` lines. These helpers edit single
 * keys while keeping every other line (comments, blank lines, ordering, quoting)
 * byte-for-byte, because Dokploy only accepts the whole string on write.
 */

export const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const LINE_KEY_PATTERN = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=(.*)$/;

export interface EnvLine {
  /** Raw text of the line(s), without the trailing newline. */
  raw: string;
  key?: string;
  /** Value with surrounding quotes removed. Only set for assignment lines. */
  value?: string;
}

export interface EnvDiff {
  added: string[];
  changed: string[];
  removed: string[];
}

function unquote(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' || first === "'" || first === "`") && last === first) {
      const inner = trimmed.slice(1, -1);
      return first === '"' ? inner.replace(/\\n/g, "\n").replace(/\\"/g, '"') : inner;
    }
  }
  // Unquoted values may carry an inline comment after whitespace.
  return trimmed.replace(/\s+#.*$/, "");
}

function opensMultilineQuote(rawValue: string): boolean {
  const trimmed = rawValue.trimStart();
  const quote = trimmed[0];
  if (quote !== '"' && quote !== "'") return false;
  const rest = trimmed.slice(1);
  return !new RegExp(`(^|[^\\\\])${quote}\\s*(#.*)?$`).test(rest);
}

export function parseEnv(text: string | null | undefined): EnvLine[] {
  if (!text) return [];
  const physical = text.replace(/\r\n/g, "\n").split("\n");
  // A trailing newline yields an empty last element that is not a real line.
  if (physical.length > 0 && physical[physical.length - 1] === "") physical.pop();

  const lines: EnvLine[] = [];
  for (let i = 0; i < physical.length; i++) {
    const line = physical[i] ?? "";
    const match = LINE_KEY_PATTERN.exec(line);
    if (!match || line.trimStart().startsWith("#")) {
      lines.push({ raw: line });
      continue;
    }
    const key = match[1] ?? "";
    let rawValue = match[2] ?? "";
    let raw = line;
    if (opensMultilineQuote(rawValue)) {
      const quote = rawValue.trimStart()[0] ?? '"';
      let j = i + 1;
      while (j < physical.length) {
        const next = physical[j] ?? "";
        raw += `\n${next}`;
        rawValue += `\n${next}`;
        if (new RegExp(`(^|[^\\\\])${quote}\\s*$`).test(next)) break;
        j++;
      }
      i = Math.min(j, physical.length - 1);
    }
    lines.push({ raw, key, value: unquote(rawValue) });
  }
  return lines;
}

export function serializeEnv(lines: EnvLine[], hadTrailingNewline: boolean): string {
  const body = lines.map((line) => line.raw).join("\n");
  return hadTrailingNewline && body.length > 0 ? `${body}\n` : body;
}

/** Last assignment wins, as in `docker run --env-file` and Compose. */
export function envToMap(lines: EnvLine[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of lines) {
    if (line.key !== undefined) map.set(line.key, line.value ?? "");
  }
  return map;
}

export function validateKey(key: string): void {
  if (!ENV_KEY_PATTERN.test(key)) {
    throw new Error(
      `Invalid variable name "${key}": use letters, digits, "_", "." or "-", not starting with a digit`,
    );
  }
}

function formatAssignment(key: string, value: string): string {
  if (value.includes("\n") || value.includes("\r")) {
    throw new Error(`The value for "${key}" contains a line break, which this tool does not write`);
  }
  return `${key}=${value}`;
}

export interface MergeResult {
  text: string;
  diff: EnvDiff;
}

/**
 * Applies `set` and `unset` to the current env text. Existing assignment lines are
 * rewritten in place (every duplicate of the key), new keys are appended at the end,
 * unset keys lose all their lines. Nothing else in the text changes.
 */
export function mergeEnv(
  current: string | null | undefined,
  set: Record<string, string> = {},
  unset: string[] = [],
): MergeResult {
  const original = current ?? "";
  for (const key of Object.keys(set)) validateKey(key);
  for (const key of unset) validateKey(key);
  const conflict = unset.find((key) => Object.hasOwn(set, key));
  if (conflict) throw new Error(`"${conflict}" is both set and unset in the same call`);

  const lines = parseEnv(original);
  const unsetKeys = new Set(unset);
  const written = new Set<string>();

  const next: EnvLine[] = [];
  for (const line of lines) {
    if (line.key === undefined) {
      next.push(line);
      continue;
    }
    if (unsetKeys.has(line.key)) continue;
    if (Object.hasOwn(set, line.key)) {
      const value = set[line.key] ?? "";
      if (line.value === value) {
        next.push(line);
      } else {
        next.push({ raw: formatAssignment(line.key, value), key: line.key, value });
      }
      written.add(line.key);
      continue;
    }
    next.push(line);
  }
  for (const [key, value] of Object.entries(set)) {
    if (!written.has(key)) next.push({ raw: formatAssignment(key, value), key, value });
  }

  const text = serializeEnv(next, original.endsWith("\n"));
  return { text, diff: diffEnv(original, text) };
}

/** Key-level diff between two env texts. Never carries values. */
export function diffEnv(
  before: string | null | undefined,
  after: string | null | undefined,
): EnvDiff {
  const a = envToMap(parseEnv(before));
  const b = envToMap(parseEnv(after));
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [key, value] of b) {
    if (!a.has(key)) added.push(key);
    else if (a.get(key) !== value) changed.push(key);
  }
  for (const key of a.keys()) {
    if (!b.has(key)) removed.push(key);
  }
  return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
}

export function isEmptyDiff(diff: EnvDiff): boolean {
  return diff.added.length === 0 && diff.changed.length === 0 && diff.removed.length === 0;
}

export function sameDiff(a: EnvDiff, b: EnvDiff): boolean {
  const eq = (x: string[], y: string[]) => x.length === y.length && x.every((v, i) => v === y[i]);
  return eq(a.added, b.added) && eq(a.changed, b.changed) && eq(a.removed, b.removed);
}

/**
 * Short, non-reversible fingerprint of the whole env text, used to detect that
 * someone else changed it between a read and a write.
 */
export function fingerprint(text: string | null | undefined): string {
  return createHash("sha256")
    .update(text ?? "")
    .digest("hex")
    .slice(0, 12);
}

export interface MaskedEntry {
  key: string;
  value: string;
  empty: boolean;
  /** Present when the key appears more than once; the last one is effective. */
  occurrences?: number;
}

export const MASK = "***";

export function maskEnv(text: string | null | undefined, reveal?: string): MaskedEntry[] {
  const lines = parseEnv(text);
  const counts = new Map<string, number>();
  for (const line of lines) {
    if (line.key !== undefined) counts.set(line.key, (counts.get(line.key) ?? 0) + 1);
  }
  const map = envToMap(lines);
  return [...map.entries()].map(([key, value]) => {
    const occurrences = counts.get(key) ?? 1;
    return {
      key,
      value: key === reveal ? value : MASK,
      empty: value.length === 0,
      ...(occurrences > 1 ? { occurrences } : {}),
    };
  });
}
