import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { posix, resolve } from "node:path";

export {
  analyzeEditVolume,
  computeSnapshotHash,
  detectVerifyPlan,
  isSourceFile,
  isVerifyCommandSatisfied,
  normalizeErrorSignature,
  parseGitStatusPorcelain,
} from "./verify.ts";

export type ToolCallDecision =
  | { action: "allow" }
  | { action: "block"; reason: string }
  | { action: "confirm"; title: string; message: string; reason: string };

export interface GitPushTarget {
  url: string | null;
  branch: string | null;
}

export type GitPushResolver = (repoDir: string, remoteArg?: string) => GitPushTarget;

const COMMIT_SUBJECT_RE = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)：(\S.*)$/;
const HAN_RE = /[\u4e00-\u9fff]/;
const SUDO_ARG_FLAGS = new Set(["-u", "-g", "-C", "-D", "-R", "-T", "-h", "-p", "-r", "-t"]);
const ENV_ARG_FLAGS = new Set(["-u", "-C", "-S"]);
const SANDBOX_ARG_FLAGS = new Set(["-f", "-p", "-n", "-D"]);
const XARGS_ARG_FLAGS = new Set(["-I", "-L", "-n", "-P", "-s", "-E", "-a", "-d", "-J", "-R", "-S"]);
const ENV_TEMPLATE_SUFFIXES = [".example", ".sample", ".template"];
const PATH_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls", "read_symbol"]);
const CONFIRM_PUSH_HOSTS = ["codeup.aliyun.com"];

function extractSubst(src: string, start: number): { inner: string; end: number } {
  let depth = 1, i = start;
  while (i < src.length && depth > 0) {
    const c = src[i];
    if (c === "\\") { i += 2; continue; }
    if (c === "'") { const e = src.indexOf("'", i + 1); i = e === -1 ? src.length : e + 1; continue; }
    if (c === '"') { i++; while (i < src.length && src[i] !== '"') i += src[i] === "\\" ? 2 : 1; if (i < src.length) i++; continue; }
    if (c === "(") depth++; else if (c === ")") depth--;
    i++;
  }
  return { inner: src.slice(start, Math.max(start, i - 1)), end: i };
}

function readBacktick(src: string, start: number): { inner: string; end: number } {
  let j = start;
  while (j < src.length && src[j] !== "`") j += src[j] === "\\" ? 2 : 1;
  return { inner: src.slice(start, j), end: Math.min(src.length, j + 1) };
}

function parseShellPipelines(script: string): { pipelines: string[][][]; nested: string[]; redirects: string[] } {
  const pipelines: string[][][] = [], nested: string[] = [], redirects: string[] = [];
  const heredocs: { delim: string; stripTabs: boolean }[] = [];
  let curPipe: string[][] = [], curCmd: string[] = [], tok = "", hasTok = false, expectRedirect = false, i = 0;
  const pushTok = () => {
    if (!hasTok) return;
    if (expectRedirect) { redirects.push(tok); expectRedirect = false; }
    else curCmd.push(tok);
    tok = ""; hasTok = false;
  };
  const pushCmd = () => { pushTok(); expectRedirect = false; if (curCmd.length) { curPipe.push(curCmd); curCmd = []; } };
  const pushPipe = () => { pushCmd(); if (curPipe.length) { pipelines.push(curPipe); curPipe = []; } };

  while (i < script.length) {
    const ch = script[i];
    if (ch === "'") {
      hasTok = true;
      const end = script.indexOf("'", i + 1);
      tok += end === -1 ? script.slice(i + 1) : script.slice(i + 1, end);
      i = end === -1 ? script.length : end + 1;
    } else if (ch === '"') {
      hasTok = true; i++;
      while (i < script.length && script[i] !== '"') {
        if (script[i] === "\\" && i + 1 < script.length) { if (script[i + 1] !== "\n") tok += script[i + 1]; i += 2; }
        else if (script[i] === "$" && script[i + 1] === "(") { const s = extractSubst(script, i + 2); nested.push(s.inner); tok += `$(${s.inner})`; i = s.end; }
        else if (script[i] === "`") { const b = readBacktick(script, i + 1); nested.push(b.inner); tok += `\`${b.inner}\``; i = b.end; }
        else tok += script[i++];
      }
      i++;
    } else if (ch === "\\" && i + 1 < script.length) {
      if (script[i + 1] !== "\n") { hasTok = true; tok += script[i + 1]; }
      i += 2;
    } else if (ch === "$" && script[i + 1] === "(") {
      hasTok = true; const s = extractSubst(script, i + 2); nested.push(s.inner); tok += `$(${s.inner})`; i = s.end;
    } else if (ch === "`") {
      hasTok = true; const b = readBacktick(script, i + 1); nested.push(b.inner); tok += `\`${b.inner}\``; i = b.end;
    } else if (ch === "#" && !hasTok) {
      const nl = script.indexOf("\n", i); i = nl === -1 ? script.length : nl;
    } else if (ch === "<" && script[i + 1] === "<" && script[i + 2] !== "<") {
      pushTok(); i += 2;
      const stripTabs = script[i] === "-"; if (stripTabs) i++;
      while (script[i] === " " || script[i] === "\t") i++;
      let delim = "";
      while (i < script.length && !/[\s;&|<>()]/.test(script[i])) {
        if (script[i] === "'" || script[i] === '"') { const q = script[i++]; while (i < script.length && script[i] !== q) delim += script[i++]; i++; }
        else if (script[i] === "\\" && i + 1 < script.length) { delim += script[i + 1]; i += 2; }
        else delim += script[i++];
      }
      if (delim) heredocs.push({ delim, stripTabs });
    } else if ((ch === "&" && script[i + 1] === ">") || ((ch === ">" || ch === "<") && script[i + 1] === "&")) {
      pushTok();
      const isAmpRedirect = ch === "&" && script[i + 1] === ">";
      i += 2 + (script[i + 2] === ">" ? 1 : 0);
      if (isAmpRedirect) expectRedirect = true;
    } else if (ch === ">" || ch === "<") {
      if (hasTok && /^\d+$/.test(tok)) { tok = ""; hasTok = false; }
      else pushTok();
      const isHereString = ch === "<" && script[i + 1] === "<" && script[i + 2] === "<";
      i += isHereString ? 3 : script[i + 1] === ch ? 2 : 1;
      if (!isHereString) expectRedirect = true;
    } else if (ch === "\n") {
      pushPipe(); i++;
      while (heredocs.length > 0 && i < script.length) {
        const hd = heredocs.shift()!;
        while (i < script.length) {
          const nl = script.indexOf("\n", i);
          const line = (nl === -1 ? script.slice(i) : script.slice(i, nl)).replace(/\r$/, "");
          i = nl === -1 ? script.length : nl + 1;
          if ((hd.stripTabs ? line.replace(/^\t+/, "") : line) === hd.delim) break;
        }
      }
    } else if (ch === ";" || ch === "(" || ch === ")") { pushPipe(); i++; }
    else if (ch === "|") { if (script[i + 1] === "|") { pushPipe(); i += 2; } else { pushCmd(); i += script[i + 1] === "&" ? 2 : 1; } }
    else if (ch === "&") { pushPipe(); i += script[i + 1] === "&" ? 2 : 1; }
    else if (ch === " " || ch === "\t" || ch === "\r") { pushTok(); i++; }
    else { hasTok = true; tok += ch; i++; }
  }
  pushPipe();
  return { pipelines, nested, redirects };
}

function unwrapCommand(tokens: string[]): { tokens: string[]; usedSudo: boolean } {
  let i = 0;
  let usedSudo = false;
  while (i < tokens.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) { i++; continue; }
    const base = posix.basename(tokens[i]);
    if (["command", "nohup", "time", "env", "sudo", "sandbox-exec"].includes(base)) {
      if (base === "sudo") usedSudo = true;
      i++;
      while (i < tokens.length) {
        const t = tokens[i];
        if (t === "--") { i++; break; }
        if (
          (base === "sudo" && SUDO_ARG_FLAGS.has(t)) ||
          (base === "env" && ENV_ARG_FLAGS.has(t)) ||
          (base === "sandbox-exec" && SANDBOX_ARG_FLAGS.has(t))
        ) { i += 2; continue; }
        if (t.startsWith("-") || (base === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t))) { i++; continue; }
        break;
      }
      continue;
    }
    break;
  }
  return { tokens: tokens.slice(i), usedSudo };
}

function runGitReadOnly(repoDir: string, gitArgs: string[]): string | null {
  try {
    const out = execFileSync("git", ["-C", repoDir, ...gitArgs], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function resolveLocalGitPushTarget(repoDir: string, remoteArg?: string): GitPushTarget {
  const curBranch = runGitReadOnly(repoDir, ["symbolic-ref", "--short", "HEAD"])
    ?? runGitReadOnly(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  let url: string | null = null;
  if (remoteArg && (/:\/\//.test(remoteArg) || /^[^/\s]+@[^/\s]+:/.test(remoteArg))) {
    url = remoteArg;
  } else {
    const remote = remoteArg
      ?? (curBranch ? runGitReadOnly(repoDir, ["config", "--get", `branch.${curBranch}.remote`]) : null)
      ?? "origin";
    url = runGitReadOnly(repoDir, ["remote", "get-url", "--push", remote])
      ?? runGitReadOnly(repoDir, ["remote", "get-url", remote]);
  }
  const pushRef = runGitReadOnly(repoDir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{push}"]);
  const branch = pushRef ? pushRef.replace(/^[^/]+\//, "") : curBranch;
  return { url, branch };
}

function isConfirmPushUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return CONFIRM_PUSH_HOSTS.some((host) => lower.includes(host));
}

function checkGitTokens(
  args: string[],
  rawTokens: string[],
  cwd: string,
  homeDir: string,
  resolveGitPush: GitPushResolver,
): ToolCallDecision {
  let i = 0;
  let repoDir = cwd;
  while (i < args.length && args[i].startsWith("-")) {
    const flag = args[i];
    if (flag === "-C" && i + 1 < args.length) {
      repoDir = resolve(repoDir, expandHomeToken(args[i + 1], homeDir));
      i += 2;
      continue;
    }
    if (flag.startsWith("-C") && flag.length > 2) {
      repoDir = resolve(repoDir, expandHomeToken(flag.slice(2), homeDir));
      i += 1;
      continue;
    }
    i += ["-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(flag) ? 2 : 1;
  }
  const sub = args[i], rest = args.slice(i + 1);
  if (sub === "commit") {
    const messages: string[] = [];
    for (let j = 0; j < rest.length; j++) {
      const a = rest[j];
      if (a === "--") break;
      if (a === "--no-verify" || a === "-n") return { action: "block", reason: "禁止使用 --no-verify 或 -n 绕过 Git 提交检查。" };
      if (["-F", "--file", "-c", "-C", "-t", "--author", "--date", "--cleanup", "--pathspec-from-file"].includes(a)) { j++; continue; }
      if (a === "-m" || a === "--message" || /^-[a-zA-Z]*m$/.test(a)) {
        if (a !== "--message" && a.length > 2 && a.slice(1, -1).includes("n")) return { action: "block", reason: "禁止使用 --no-verify 或 -n 绕过 Git 提交检查。" };
        if (j + 1 < rest.length) messages.push(rest[++j]);
      } else if (a.startsWith("--message=")) messages.push(a.slice(10));
      else if (a.startsWith("-m") && a.length > 2) messages.push(a.slice(2));
      else if (/^-[a-zA-Z]{2,}$/.test(a) && !/^-(F|c|C|t|S|u)/.test(a) && a.includes("n")) {
        return { action: "block", reason: "禁止使用 --no-verify 或 -n 绕过 Git 提交检查。" };
      }
    }
    const msg = messages[0];
    if (msg && !/^\$(?:\(|[A-Za-z_{])|^`/.test(msg)) {
      const m = COMMIT_SUBJECT_RE.exec(msg.split(/\r?\n/, 1)[0]);
      if (!m || !HAN_RE.test(m[2])) {
        return { action: "block", reason: "Git 提交信息格式不合规：需匹配「类型：中文描述」（全角冒号、无 scope，且描述包含中文）。" };
      }
    }
  } else if (sub === "push") {
    let repoFlag: string | undefined, endFlags = false;
    const pos: string[] = [];
    for (let j = 0; j < rest.length; j++) {
      const a = rest[j];
      if (!endFlags && a === "--") { endFlags = true; continue; }
      if (!endFlags && a.startsWith("-")) {
        if (a === "-n" || a === "--dry-run" || (/^-[a-zA-Z]{2,}$/.test(a) && !a.startsWith("-o") && a.includes("n"))) {
          return { action: "allow" };
        }
        if (a.startsWith("--repo=")) { repoFlag = a.slice(7); continue; }
        if (a === "--repo" && j + 1 < rest.length) { repoFlag = rest[++j]; continue; }
        if (["-o", "--push-option", "--receive-pack", "--exec"].includes(a)) { j++; continue; }
        continue;
      }
      pos.push(a);
    }
    const remoteArg = repoFlag ?? pos[0];
    const refspecs = repoFlag ? pos : pos.slice(1);
    const target = resolveGitPush(repoDir, remoteArg);
    if (target.url && isConfirmPushUrl(target.url)) {
      const refText = refspecs.length > 0 ? refspecs.join(" ") : (target.branch ?? "当前分支");
      return {
        action: "confirm",
        title: "确认推送到 Codeup",
        message: `目标仓库：${target.url}\n推送分支：${refText}\n命令：${truncatePreview(rawTokens.join(" "))}`,
        reason: `用户拒绝推送到 Codeup 仓库：${target.url}`,
      };
    }
  }
  return { action: "allow" };
}

function isRecursiveRm(args: string[]): boolean {
  for (const a of args) {
    if (a === "--") break;
    if (a === "--recursive" || (a.startsWith("-") && !a.startsWith("--") && a.length > 1 && /[rR]/.test(a.slice(1)))) return true;
  }
  return false;
}

function expandHomeToken(raw: string, homeDir: string): string {
  if (raw === "~" || raw === "$HOME" || raw === "${HOME}") return homeDir;
  if (raw.startsWith("~/")) return `${homeDir}${raw.slice(1)}`;
  if (raw.startsWith("$HOME/")) return `${homeDir}${raw.slice(5)}`;
  if (raw.startsWith("${HOME}/")) return `${homeDir}${raw.slice(7)}`;
  return raw;
}

function expandSimpleBraces(token: string): string[] {
  const open = token.indexOf("{"), close = open === -1 ? -1 : token.indexOf("}", open + 1);
  if (open === -1 || close === -1) return [token];
  const inner = token.slice(open + 1, close);
  if (!inner.includes(",") || inner.includes("{")) return [token];
  return inner.split(",").map((part) => `${token.slice(0, open)}${part}${token.slice(close + 1)}`);
}

function isProtectedEnvBasename(name: string): boolean {
  const lower = name.toLowerCase();
  return (lower === ".env" || lower.startsWith(".env.")) && !ENV_TEMPLATE_SUFFIXES.some((s) => lower.endsWith(s));
}

function truncatePreview(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

export function classifySensitivePath(
  rawPath: string,
  cwd: string,
  homeDir = homedir(),
  opts?: { skipEnv?: boolean },
): ToolCallDecision {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\n")) return { action: "allow" };

  const expanded = expandHomeToken(trimmed, homeDir);
  const absPath = resolve(cwd, expanded).toLowerCase();
  if (absPath === resolve(homeDir, ".pi/agent/auth.json").toLowerCase()) {
    return { action: "block", reason: "禁止访问 ~/.pi/agent/auth.json 认证凭证文件。" };
  }
  const sshDir = resolve(homeDir, ".ssh").toLowerCase();
  if (absPath === sshDir || absPath.startsWith(`${sshDir}/`)) {
    return { action: "confirm", title: "确认访问 SSH 敏感路径", message: `即将访问：${truncatePreview(trimmed)}`, reason: `用户拒绝访问 SSH 敏感路径：${trimmed}` };
  }
  if (!opts?.skipEnv && isProtectedEnvBasename(posix.basename(expanded))) {
    return { action: "confirm", title: "确认访问 .env 文件", message: `即将访问：${truncatePreview(trimmed)}`, reason: `用户拒绝访问 .env 文件：${trimmed}` };
  }
  return { action: "allow" };
}

function extractBashPathCandidates(token: string, bin: string): string[] {
  if (!token || token.includes("\n")) return [];
  const results: string[] = [];
  const push = (val: string) => { for (const item of expandSimpleBraces(val)) if (item) results.push(item); };
  push(token);
  const eqIdx = token.indexOf("=");
  if (eqIdx > 0 && eqIdx < token.length - 1 && !/^https?:\/\//.test(token)) push(token.slice(eqIdx + 1));
  if (bin === "git" && token.includes(":") && !/^[a-zA-Z]+:\/\//.test(token)) {
    const colonIdx = token.lastIndexOf(":");
    if (colonIdx > 0 && colonIdx < token.length - 1) push(token.slice(colonIdx + 1));
  }
  return results;
}

function checkCommandTokens(
  rawTokens: string[],
  sawFind: boolean,
  cwd: string,
  homeDir: string,
  depth: number,
  resolveGitPush: GitPushResolver,
): ToolCallDecision {
  const { tokens, usedSudo } = unwrapCommand(rawTokens);
  if (!tokens.length) return { action: "allow" };
  let pendingConfirm: ToolCallDecision | null = usedSudo
    ? { action: "confirm", title: "确认执行 sudo 命令", message: `即将执行：${truncatePreview(rawTokens.join(" "))}`, reason: "用户拒绝执行 sudo 命令。" }
    : null;
  const merge = (next: ToolCallDecision): ToolCallDecision | null => {
    if (next.action === "block") return next;
    if (next.action === "confirm" && !pendingConfirm) pendingConfirm = next;
    return null;
  };

  const bin = posix.basename(tokens[0]), args = tokens.slice(1);
  if (bin === "rm" && isRecursiveRm(args)) {
    return { action: "block", reason: "禁止使用 rm 递归永久删除，如需删除请移入废纸篓（如 trash <路径> 或 mv <路径> ~/.Trash/）。" };
  }
  if (bin === "sh" || bin === "bash" || bin === "zsh") {
    const cIdx = args.findIndex((a) => a === "-c" || /^-[a-zA-Z]*c$/.test(a));
    if (cIdx !== -1 && args[cIdx + 1]) {
      const blocked = merge(evaluateBashCommand(args[cIdx + 1], cwd, homeDir, depth + 1, resolveGitPush));
      if (blocked) return blocked;
    }
  }
  if (bin === "trap" && args[0] && !args[0].startsWith("-")) {
    const blocked = merge(evaluateBashCommand(args[0], cwd, homeDir, depth + 1, resolveGitPush));
    if (blocked) return blocked;
  }
  if (bin === "git") {
    const blocked = merge(checkGitTokens(args, rawTokens, cwd, homeDir, resolveGitPush));
    if (blocked) return blocked;
  }
  if (bin === "killall") return { action: "block", reason: "禁止使用 killall 模糊杀进程，请按启动时记录的 PID 精准 kill。" };
  if (bin === "pkill") {
    for (const a of args) {
      if (a === "--") break;
      if (a === "-f" || a === "--full" || (/^-[a-zA-Z0-9]{2,}$/.test(a) && !/^-(g|G|P|s|t|u|U|F)/.test(a) && a.includes("f"))) {
        return { action: "block", reason: "禁止使用 pkill -f 模糊杀进程，请按启动时记录的 PID 精准 kill。" };
      }
    }
  }
  if (bin === "grep" || bin === "egrep") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--") break;
      if (["-e", "-f", "-m", "-A", "-B", "-C", "--regexp", "--file"].includes(a)) { i++; continue; }
      if (a === "-r" || a === "-R" || a === "--recursive" || a === "--dereference-recursive" || (/^-[a-zA-Z]{2,}$/.test(a) && /[rR]/.test(a))) {
        return { action: "block", reason: "禁止使用递归 grep 搜索代码，请改用 rg。" };
      }
    }
  }
  if (bin === "find") {
    for (let i = 0; i < args.length; i++) {
      if (["-exec", "-execdir", "-ok", "-okdir"].includes(args[i])) {
        const execTokens: string[] = [];
        let j = i + 1;
        while (j < args.length && args[j] !== ";" && args[j] !== "+") execTokens.push(args[j++]);
        if (execTokens.length > 0) {
          const blocked = merge(checkCommandTokens(execTokens, false, cwd, homeDir, depth + 1, resolveGitPush));
          if (blocked) return blocked;
        }
        i = j;
      }
    }
  }
  if (bin === "xargs") {
    let idx = 0;
    while (idx < args.length) {
      const a = args[idx];
      if (a === "--") { idx++; break; }
      if (XARGS_ARG_FLAGS.has(a)) { idx += 2; continue; }
      if (a.startsWith("-")) { idx++; continue; }
      break;
    }
    const targetTokens = idx < args.length ? args.slice(idx) : [];
    const target = targetTokens[0] ? posix.basename(targetTokens[0]) : "echo";
    if (sawFind && (target === "grep" || target === "egrep" || target === "fgrep")) {
      return { action: "block", reason: "禁止使用 find | xargs grep 搜索代码，请改用 rg。" };
    }
    if (targetTokens.length > 0) {
      const blocked = merge(checkCommandTokens(targetTokens, false, cwd, homeDir, depth + 1, resolveGitPush));
      if (blocked) return blocked;
    }
  }

  if (bin !== "echo" && bin !== "printf") {
    const isGitCheckIgnore = bin === "git" && args.includes("check-ignore");
    const isSearchBin = bin === "rg" || bin === "grep" || bin === "egrep";
    for (let i = 0; i < args.length; i++) {
      const arg = args[i], prev = i > 0 ? args[i - 1] : "";
      const skipEnv = isGitCheckIgnore || (isSearchBin && (
        ["--glob", "-g", "-e", "--regexp"].includes(prev) || /^(--glob|-g|--regexp)=/.test(arg)
      ));
      for (const candidate of extractBashPathCandidates(arg, bin)) {
        if (candidate.startsWith("-") && !candidate.includes("/")) continue;
        const blocked = merge(classifySensitivePath(candidate, cwd, homeDir, { skipEnv }));
        if (blocked) return blocked;
      }
    }
  }
  return pendingConfirm ?? { action: "allow" };
}

export function evaluateBashCommand(
  command: string,
  cwd = process.cwd(),
  homeDir = homedir(),
  depth = 0,
  resolveGitPush: GitPushResolver = resolveLocalGitPushTarget,
): ToolCallDecision {
  if (!command.trim() || depth > 4) return { action: "allow" };
  const { pipelines, nested, redirects } = parseShellPipelines(command);
  let pendingConfirm: ToolCallDecision | null = null;
  let effectiveCwd = cwd;
  const merge = (d: ToolCallDecision): ToolCallDecision | null => {
    if (d.action === "block") return d;
    if (d.action === "confirm" && !pendingConfirm) pendingConfirm = d;
    return null;
  };
  for (const pipeline of pipelines) {
    let sawFind = false;
    for (const rawTokens of pipeline) {
      const blocked = merge(checkCommandTokens(rawTokens, sawFind, effectiveCwd, homeDir, depth, resolveGitPush));
      if (blocked) return blocked;
      const { tokens } = unwrapCommand(rawTokens);
      const bin = tokens[0] ? posix.basename(tokens[0]) : "";
      if (bin === "find") sawFind = true;
      if (bin === "cd" && pipeline.length === 1) {
        const targetDir = tokens.slice(1).find((a) => a !== "--" && !a.startsWith("-"));
        if (!targetDir) effectiveCwd = homeDir;
        else if (targetDir !== "-" && !/[\$`]/.test(targetDir)) {
          effectiveCwd = resolve(effectiveCwd, expandHomeToken(targetDir, homeDir));
        }
      }
    }
  }
  for (const redir of redirects) {
    const blocked = merge(classifySensitivePath(redir, effectiveCwd, homeDir));
    if (blocked) return blocked;
  }
  for (const sub of nested) {
    const blocked = merge(evaluateBashCommand(sub, effectiveCwd, homeDir, depth + 1, resolveGitPush));
    if (blocked) return blocked;
  }
  return pendingConfirm ?? { action: "allow" };
}

export function checkBashCommand(command: string, depth = 0): string | null {
  const dec = evaluateBashCommand(command, process.cwd(), homedir(), depth);
  return dec.action === "block" ? dec.reason : null;
}

export function evaluateToolCallGuard(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  homeDir = homedir(),
  resolveGitPush: GitPushResolver = resolveLocalGitPushTarget,
): ToolCallDecision {
  if (toolName === "bash") return evaluateBashCommand(typeof input.command === "string" ? input.command : "", cwd, homeDir, 0, resolveGitPush);
  if (PATH_TOOLS.has(toolName) && typeof input.path === "string") return classifySensitivePath(input.path, cwd, homeDir);
  return { action: "allow" };
}
