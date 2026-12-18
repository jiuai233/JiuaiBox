import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";

const SOURCE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go", ".css", ".html", ".json",
]);
const DOC_EXTENSIONS = new Set([".md", ".markdown", ".mdx", ".txt", ".rst"]);

export function isSourceFile(filePath: string): boolean {
  return SOURCE_EXTENSIONS.has(extname(filePath).toLowerCase());
}

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1), bytes: number[] = [];
  const esc: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const n = inner[i + 1];
      if (n >= "0" && n <= "7") {
        let oct = n; i++;
        while (oct.length < 3 && i + 1 < inner.length && inner[i + 1] >= "0" && inner[i + 1] <= "7") oct += inner[++i];
        bytes.push(parseInt(oct, 8));
      } else { i++; bytes.push(esc[n] ?? n.charCodeAt(0)); }
    } else bytes.push(...Buffer.from(inner[i], "utf8"));
  }
  return Buffer.from(bytes).toString("utf8");
}

export function parseGitStatusPorcelain(output: string): { path: string; status: string; deleted: boolean }[] {
  const results: { path: string; status: string; deleted: boolean }[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.length < 4 || line[2] !== " ") continue;
    const rawStatus = line.slice(0, 2), rest = line.slice(3);
    let path = rest;
    if (/[RC]/.test(rawStatus)) {
      if (rest.startsWith('"')) {
        let i = 1;
        while (i < rest.length && rest[i] !== '"') i += rest[i] === "\\" ? 2 : 1;
        path = rest.slice(i + 1, i + 5) === " -> " ? rest.slice(i + 5) : rest;
      } else {
        const idx = rest.indexOf(" -> ");
        if (idx !== -1) path = rest.slice(idx + 4);
      }
    }
    results.push({ path: unquoteGitPath(path), status: rawStatus.trim() || rawStatus, deleted: rawStatus.includes("D") });
  }
  return results;
}

export function computeSnapshotHash(cwd: string, files: string[]): string {
  const hash = createHash("sha256");
  for (const file of [...new Set(files)].sort()) {
    try {
      const buf = readFileSync(resolve(cwd, file));
      hash.update(`F\0${file}\0${buf.byteLength}\0`);
      hash.update(buf);
    } catch {
      hash.update(`M\0${file}\0`);
    }
  }
  return hash.digest("hex");
}

export function detectVerifyPlan(
  cwd: string,
  changedSourceFiles: string[],
): { cmd: string; timeoutMs: number; source: "config" | "auto" } | null {
  if (changedSourceFiles.length === 0) return null;
  const cfgPath = resolve(cwd, ".pi/verify.json");
  if (existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { cmd?: unknown; timeoutMs?: unknown };
      if (typeof cfg?.cmd === "string" && cfg.cmd.trim()) {
        const timeoutMs = typeof cfg.timeoutMs === "number" && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : 30000;
        return { cmd: cfg.cmd.trim(), timeoutMs, source: "config" };
      }
    } catch { /* ignore */ }
  }
  const pkgPath = resolve(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, unknown> };
      const pm = existsSync(resolve(cwd, "pnpm-lock.yaml")) ? "pnpm"
        : existsSync(resolve(cwd, "bun.lockb")) || existsSync(resolve(cwd, "bun.lock")) ? "bun"
        : existsSync(resolve(cwd, "yarn.lock")) ? "yarn" : "npm";
      const cmds: string[] = [];
      if (typeof pkg.scripts?.check === "string" && pkg.scripts.check.trim()) cmds.push(`${pm} run check`);
      else if (typeof pkg.scripts?.typecheck === "string" && pkg.scripts.typecheck.trim()) cmds.push(`${pm} run typecheck`);
      if (typeof pkg.scripts?.lint === "string" && pkg.scripts.lint.trim()) cmds.push(`${pm} run lint`);
      if (cmds.length > 0) return { cmd: cmds.join(" && "), timeoutMs: 30000, source: "auto" };
    } catch { /* ignore */ }
  }
  if (existsSync(resolve(cwd, "Cargo.toml")) && changedSourceFiles.some((f) => f.toLowerCase().endsWith(".rs"))) {
    return { cmd: "cargo check", timeoutMs: 30000, source: "auto" };
  }
  if (["pyproject.toml", "ruff.toml", ".ruff.toml"].some((f) => existsSync(resolve(cwd, f)))) {
    const pyFiles = changedSourceFiles.filter((f) => f.toLowerCase().endsWith(".py") && existsSync(resolve(cwd, f)));
    if (pyFiles.length > 0) {
      return { cmd: `ruff check ${pyFiles.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ")}`, timeoutMs: 30000, source: "auto" };
    }
  }
  if (existsSync(resolve(cwd, "go.mod")) && changedSourceFiles.some((f) => f.toLowerCase().endsWith(".go"))) {
    return { cmd: "go vet ./...", timeoutMs: 30000, source: "auto" };
  }
  return null;
}

export function isVerifyCommandSatisfied(bashCommand: string, verifyCmd: string, cwd: string): boolean {
  const cmd = bashCommand.trim();
  const target = verifyCmd.trim();
  if (!cmd || !target) return false;
  if (cmd === target) return true;
  const targetParts = target.split(/\s*&&\s*/).map((s) => s.trim()).filter(Boolean);
  const cmdParts = cmd.split(/\s*&&\s*/).map((s) => s.trim()).filter(Boolean);
  if (targetParts.length > 0 && targetParts.every((part) => cmdParts.includes(part))) return true;
  const pkgPath = resolve(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, unknown> };
      const testScript = typeof pkg.scripts?.test === "string" ? pkg.scripts.test : "";
      if (testScript && /^(npm|pnpm|bun|yarn)\s+(?:run\s+)?test(?:\s|$)/.test(cmd)) {
        const testParts = testScript.split(/\s*&&\s*/).map((s) => s.trim()).filter(Boolean);
        if (targetParts.every((part) => testParts.includes(part))) return true;
      }
    } catch { /* ignore */ }
  }
  return false;
}

const isCommentLine = (line: string): boolean => {
  const t = line.trimStart();
  return t.startsWith("//") || t.startsWith("/*") || t.startsWith("* ") || t === "*" || (t.startsWith("#") && !t.startsWith("#[") && !t.startsWith("#!["));
};

export function analyzeEditVolume(filePath: string, content: string, addedText?: string, removedText?: string): string | null {
  const split = (s: string) => (s ? s.replace(/\r?\n$/, "").split(/\r?\n/) : []);
  const warnings: string[] = [];
  const totalLines = split(content).length;
  if (totalLines > 600) warnings.push(`文件 ${filePath} 当前共 ${totalLines} 行（超过 600 行），建议精简拆分。`);
  if (addedText && !DOC_EXTENSIONS.has(extname(filePath).toLowerCase())) {
    const addedLines = split(addedText);
    const removedLines = removedText ? split(removedText) : [];
    const netAdded = addedLines.length - removedLines.length;
    const netComments = addedLines.filter(isCommentLine).length - removedLines.filter(isCommentLine).length;
    if (netAdded >= 15 && netComments / netAdded > 0.5) {
      warnings.push(`本次向 ${filePath} 净增 ${netAdded} 行，其中注释净增 ${netComments} 行（超过 50%），请避免冗余注释。`);
    }
  }
  return warnings.length > 0 ? `[护栏提醒] ${warnings.join(" ")}` : null;
}

export function normalizeErrorSignature(output: string): string {
  return output
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<TIME>")
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<TIME>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|m|min|mins)\b/gi, "<DUR>")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}
