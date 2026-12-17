import { describe, expect, it } from "vitest";
import { diffEnv, fingerprint, maskEnv, mergeEnv, parseEnv } from "./envFile.js";

const SAMPLE = [
  "# database",
  "DB_HOST=db.internal",
  'DB_PASSWORD="s3cr3t value"',
  "",
  "export API_URL=https://api.example.com # public",
  "EMPTY=",
  'PRIVATE_KEY="-----BEGIN KEY-----',
  "abc",
  '-----END KEY-----"',
  "TRAILING=1",
  "",
].join("\n");

describe("parseEnv", () => {
  it("keeps comments, blanks and multi-line quoted values", () => {
    const lines = parseEnv(SAMPLE);
    expect(lines.map((line) => line.key ?? null)).toEqual([
      null,
      "DB_HOST",
      "DB_PASSWORD",
      null,
      "API_URL",
      "EMPTY",
      "PRIVATE_KEY",
      "TRAILING",
    ]);
    expect(lines[2]?.value).toBe("s3cr3t value");
    expect(lines[4]?.value).toBe("https://api.example.com");
    expect(lines[6]?.value).toBe("-----BEGIN KEY-----\nabc\n-----END KEY-----");
  });

  it("treats null and empty as no lines", () => {
    expect(parseEnv(null)).toEqual([]);
    expect(parseEnv("")).toEqual([]);
  });
});

describe("mergeEnv", () => {
  it("adds a new key at the end and leaves every other byte alone", () => {
    const { text, diff } = mergeEnv(SAMPLE, { NEW_FLAG: "on" });
    expect(text).toBe(`${SAMPLE}NEW_FLAG=on\n`);
    expect(diff).toEqual({ added: ["NEW_FLAG"], changed: [], removed: [] });
  });

  it("rewrites an existing key in place", () => {
    const { text, diff } = mergeEnv(SAMPLE, { DB_HOST: "db2.internal" });
    expect(text).toBe(SAMPLE.replace("DB_HOST=db.internal", "DB_HOST=db2.internal"));
    expect(diff).toEqual({ added: [], changed: ["DB_HOST"], removed: [] });
  });

  it("does not touch a line whose value is already the same", () => {
    const { text, diff } = mergeEnv(SAMPLE, { DB_PASSWORD: "s3cr3t value" });
    expect(text).toBe(SAMPLE);
    expect(diff).toEqual({ added: [], changed: [], removed: [] });
  });

  it("removes every line of an unset key, including multi-line ones", () => {
    const { text, diff } = mergeEnv(SAMPLE, {}, ["PRIVATE_KEY", "EMPTY"]);
    expect(text).not.toContain("PRIVATE_KEY");
    expect(text).not.toContain("END KEY");
    expect(text).not.toContain("EMPTY=");
    expect(text).toContain("TRAILING=1\n");
    expect(diff).toEqual({ added: [], changed: [], removed: ["EMPTY", "PRIVATE_KEY"] });
  });

  it("updates every duplicate of a key", () => {
    const { text } = mergeEnv("A=1\nB=2\nA=3", { A: "9" });
    expect(text).toBe("A=9\nB=2\nA=9");
  });

  it("works on an empty env", () => {
    expect(mergeEnv(null, { A: "1" }).text).toBe("A=1");
    expect(mergeEnv("", { A: "1", B: "2" }).text).toBe("A=1\nB=2");
  });

  it("keeps CRLF-free output and Windows input readable", () => {
    const { text } = mergeEnv("A=1\r\nB=2\r\n", { C: "3" });
    expect(text).toBe("A=1\nB=2\nC=3\n");
  });

  it("rejects invalid names, line breaks and set+unset of the same key", () => {
    expect(() => mergeEnv("", { "1BAD": "x" })).toThrow(/Invalid variable name/);
    expect(() => mergeEnv("", { "BAD KEY": "x" })).toThrow(/Invalid variable name/);
    expect(() => mergeEnv("", { A: "x\ny" })).toThrow(/line break/);
    expect(() => mergeEnv("A=1", { A: "2" }, ["A"])).toThrow(/both set and unset/);
  });
});

describe("diffEnv", () => {
  it("reports keys only, never values", () => {
    const diff = diffEnv("A=1\nB=2\nC=3", "A=1\nB=zz-new-value\nD=4");
    expect(diff).toEqual({ added: ["D"], changed: ["B"], removed: ["C"] });
    expect(JSON.stringify(diff)).not.toContain("zz-new-value");
    expect(JSON.stringify(diff)).not.toMatch(/[=]/);
  });
});

describe("maskEnv", () => {
  it("masks every value", () => {
    const masked = maskEnv(SAMPLE);
    expect(masked.every((entry) => entry.value === "***")).toBe(true);
    expect(JSON.stringify(masked)).not.toContain("s3cr3t");
    expect(masked.find((entry) => entry.key === "EMPTY")?.empty).toBe(true);
  });

  it("reveals only the named key", () => {
    const masked = maskEnv(SAMPLE, "DB_HOST");
    expect(masked.find((entry) => entry.key === "DB_HOST")?.value).toBe("db.internal");
    expect(JSON.stringify(masked)).not.toContain("s3cr3t");
  });

  it("flags duplicated keys", () => {
    expect(maskEnv("A=1\nA=2")).toEqual([{ key: "A", value: "***", empty: false, occurrences: 2 }]);
  });
});

describe("fingerprint", () => {
  it("is short, stable and changes with the content", () => {
    expect(fingerprint("A=1")).toHaveLength(12);
    expect(fingerprint("A=1")).toBe(fingerprint("A=1"));
    expect(fingerprint("A=1")).not.toBe(fingerprint("A=2"));
    expect(fingerprint(null)).toBe(fingerprint(""));
  });
});
