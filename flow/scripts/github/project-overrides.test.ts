import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * PORTING.md, items 18 and 23: node gives a linked script its real path, so a linked script imports the files next to it in the clone. A project copy
 * of only evidence-rules.mjs or flow-gh.mjs changes nothing. The scripts that import it must be project copies too, and PORTING.md names them.
 */
const SCRIPTS = __dirname;
const porting = readFileSync(path.resolve(__dirname, "../../../PORTING.md"), "utf8");
const rowOf = (item: number) => porting.split("\n").find((l) => l.startsWith(`| ${item} |`)) ?? "";
const scripts = readdirSync(SCRIPTS).filter((f) => f.endsWith(".mjs"));
const importsOf = (file: string) => [...readFileSync(path.join(SCRIPTS, file), "utf8").matchAll(/from "\.\/([^"]+\.mjs)"/g)].map((m) => m[1]);

/** Every script that imports `file`, directly or through another one */
function importersOf(file: string) {
  const found = new Set([file]);
  for (let size = 0; size !== found.size; ) {
    size = found.size;
    for (const f of scripts) if (importsOf(f).some((i) => found.has(i))) found.add(f);
  }
  found.delete(file);
  return [...found].sort();
}
/** The nightly check imports close-loop.mjs only for its gh runner and the repository name, never for a rule */
const NO_RULE = ["nightly-health-report.mjs", "nightly-health.mjs"];

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "orkus-override-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** A project that links every script, with its own copy of `copies`. The copy of flow-gh.mjs has another epic label. Returns the label each script uses. */
function labelsWith(name: string, copies: string[]) {
  const dir = path.join(base, name, "scripts/github");
  mkdirSync(dir, { recursive: true });
  for (const f of scripts) {
    if (!copies.includes(f)) symlinkSync(path.join(SCRIPTS, f), path.join(dir, f));
    else if (f === "flow-gh.mjs") writeFileSync(path.join(dir, f), readFileSync(path.join(SCRIPTS, f), "utf8").replace('EPIC_LABEL = "type:epic"', 'EPIC_LABEL = "kind:epic"'));
    else copyFileSync(path.join(SCRIPTS, f), path.join(dir, f));
  }
  const code = `for (const f of ["pre-work-check.mjs", "ork-scrum.mjs"]) console.log((await import(${JSON.stringify(`${dir}/`)} + f)).EPIC_LABEL)`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: path.join(base, name), encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
  expect(result.stderr).toBe("");
  return result.stdout.trim().split("\n");
}

describe("a project override of a file that other scripts import", () => {
  it("PO-1 a copy of flow-gh.mjs alone changes nothing", () => {
    expect(labelsWith("alone", ["flow-gh.mjs"])).toEqual(["type:epic", "type:epic"]);
  });

  it("PO-2 a copy of flow-gh.mjs with the scripts that import it takes effect", () => {
    expect(labelsWith("together", ["flow-gh.mjs", ...importersOf("flow-gh.mjs").filter((f) => !NO_RULE.includes(f))])).toEqual(["kind:epic", "kind:epic"]);
  });

  for (const [item, file] of [[18, "evidence-rules.mjs"], [23, "flow-gh.mjs"]] as const) {
    it(`PO-3 item ${item} of PORTING.md names every script that must be copied with ${file}`, () => {
      const needed = importersOf(file).filter((f) => !NO_RULE.includes(f));
      expect(needed.length).toBeGreaterThan(0);
      for (const f of needed) expect(rowOf(item), f).toContain(`\`${f}\``);
    });
  }
});
