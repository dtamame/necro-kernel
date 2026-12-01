import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// This test reads src/ from disk. Node built-ins are allowed here because tests are not in src/.
// The checks enforce that Tool_Core source stays pure and browser-compatible.

const SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));

const FORBIDDEN: readonly string[] = [
  'from "node:',
  'from "fs"',
  'from "child_process"',
  "require(",
  "process.",
  "Date.now",
  "new Date",
  "Math.random",
  "setTimeout",
  "performance.now",
];

function sourceFiles(): string[] {
  return readdirSync(SRC_DIR)
    .filter((name) => name.endsWith(".ts"))
    .sort();
}

describe("Tool_Core source purity", () => {
  it("finds at least one source file", () => {
    expect(sourceFiles().length).toBeGreaterThan(0);
  });

  it("contains no Node built-in imports, clock reads, random sources, or process access", () => {
    const violations: string[] = [];
    for (const file of sourceFiles()) {
      const text = readFileSync(join(SRC_DIR, file), "utf8");
      for (const pattern of FORBIDDEN) {
        if (text.includes(pattern)) violations.push(`${file}: contains ${JSON.stringify(pattern)}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
