import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkPublic } from "../scripts/check-public.mjs";

const PI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(PI_ROOT, "..");

test("public config directory passes checkPublic with zero findings", () => {
  const findings = checkPublic(PI_ROOT);
  assert.deepEqual(findings, []);
});

test("all JSON files in pi/versions.json and pi/agent parse cleanly", () => {
  JSON.parse(readFileSync(join(PI_ROOT, "versions.json"), "utf8"));
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.name.endsWith(".json")) {
        JSON.parse(readFileSync(full, "utf8"));
      }
    }
  };
  visit(join(PI_ROOT, "agent"));
});

test("every archived skill directory contains a non-empty SKILL.md", () => {
  for (const base of [join(REPO_ROOT, "skill"), join(PI_ROOT, "agent", "skills")]) {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = join(base, entry.name, "SKILL.md");
      assert.equal(existsSync(skillFile), true, `missing SKILL.md in ${entry.name}`);
      assert.ok(readFileSync(skillFile, "utf8").trim().length > 0);
    }
  }
});

test("pi scripts pass Node syntax check and pi-guardrails exports core helpers", async () => {
  for (const script of ["pi/scripts/check-public.mjs", "pi/scripts/restore.mjs"]) {
    execFileSync(process.execPath, ["--check", join(REPO_ROOT, script)], { stdio: "pipe" });
  }
  const logic = await import("../agent/extensions/pi-guardrails/logic.ts");
  for (const fn of [
    "checkBashCommand",
    "parseGitStatusPorcelain",
    "detectVerifyPlan",
    "isVerifyCommandSatisfied",
    "analyzeEditVolume",
    "normalizeErrorSignature",
  ]) {
    assert.equal(typeof logic[fn], "function", `missing export: ${fn}`);
  }
});
