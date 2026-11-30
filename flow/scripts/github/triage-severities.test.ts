import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { listHash } from "./diff-paths.mjs";
import { findingLines, readTriage } from "./triage-severities.mjs";

const dir = mkdtempSync(path.join(tmpdir(), "triage-severities-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const script = path.resolve(__dirname, "triage-severities.mjs");

function runOn(text: string | null, args?: string[]) {
  const file = path.join(dir, "triage.json");
  if (text !== null) writeFileSync(file, text);
  const result = spawnSync("node", [script, ...(args ?? [file])], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
  return { status: result.status, line: JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}"), file };
}

describe("triage-severities", () => {
  it("TS-1 prints the ids and severities as written, a count, a hash and the sha256 of the file bytes", () => {
    const text = JSON.stringify({ slice: "s", judgedHead: "abc1234", fix: [{ id: "F1", severity: "LOW", problem: "p", instruction: "i" }, { id: "F2", severity: " low ", where: "w" }], noChange: [{ id: "F3", severity: "HIGH" }] });
    const { status, line, file } = runOn(text);
    expect(status).toBe(0);
    const findings = [{ id: "F1", severity: "LOW" }, { id: "F2", severity: " low " }];
    expect(line).toEqual({ file, sha256: createHash("sha256").update(text).digest("hex"), count: 2, hash: listHash(findingLines(findings)), findings });
  });

  it("TS-2 the field noChange is never read: a HIGH there changes nothing", () => {
    const a = runOn(JSON.stringify({ fix: [{ id: "F1", severity: "LOW" }], noChange: [{ id: "F2", severity: "HIGH" }] }));
    expect(a.line.findings).toEqual([{ id: "F1", severity: "LOW" }]);
  });

  it("TS-3 the hash changes with a severity, an id and the order", () => {
    const base = [{ id: "F1", severity: "LOW" }, { id: "F2", severity: "LOW" }];
    const hashes = [base, [{ id: "F1", severity: "LOW" }, { id: "F2", severity: "MEDIUM" }], [{ id: "F1", severity: "LOW" }, { id: "F3", severity: "LOW" }], [base[1], base[0]]].map((list) => listHash(findingLines(list)));
    expect(new Set(hashes).size).toBe(4);
  });

  const bad: [string, string, string][] = [
    ["not JSON", "{ nope", "not JSON"],
    ["no fix list", JSON.stringify({ noChange: [] }), "no \"fix\" list"],
    ["a fix that is not a list", JSON.stringify({ fix: "F1" }), "no \"fix\" list"],
    ["a list as the file", JSON.stringify([{ id: "F1", severity: "LOW" }]), "no \"fix\" list"],
    ["an entry with no severity", JSON.stringify({ fix: [{ id: "F1" }] }), "entry 1"],
    ["an entry with no id", JSON.stringify({ fix: [{ id: "F1", severity: "LOW" }, { severity: "LOW" }] }), "entry 2"],
    ["an empty id", JSON.stringify({ fix: [{ id: " ", severity: "LOW" }] }), "entry 1"],
    ["a number as severity", JSON.stringify({ fix: [{ id: "F1", severity: 1 }] }), "entry 1"],
  ];
  for (const [name, text, message] of bad) {
    it(`TS-4 ${name}: exit 2 and an error line`, () => {
      const { status, line } = runOn(text);
      expect(status).toBe(2);
      expect(Object.keys(line)).toEqual(["error"]);
      expect(String(line.error)).toContain(message);
    });
  }

  it("TS-5 an empty fix list is a valid read with count 0 (the workflow refuses it)", () => {
    const { status, line } = runOn(JSON.stringify({ fix: [] }));
    expect(status).toBe(0);
    expect(line).toMatchObject({ count: 0, findings: [] });
  });

  it("TS-6 a missing file, no argument, two arguments and a flag are errors, and --help prints the usage", () => {
    expect(runOn(null, [path.join(dir, "missing.json")])).toMatchObject({ status: 2 });
    expect(runOn(null, [path.join(dir, "missing.json")]).line.error).toContain("cannot be read");
    for (const args of [[], ["a", "b"], ["--x"]]) expect(runOn(null, args)).toMatchObject({ status: 2 });
    const help = spawnSync("node", [script, "--help"], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: node scripts/github/triage-severities.mjs");
  });

  it("TS-7 readTriage gives the same sha256 for the same bytes", () => {
    const bytes = Buffer.from(JSON.stringify({ fix: [{ id: "F1", severity: "LOW" }] }));
    expect(readTriage(bytes)).toEqual(readTriage(bytes));
  });
});
