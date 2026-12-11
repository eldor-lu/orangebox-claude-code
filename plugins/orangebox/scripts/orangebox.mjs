#!/usr/bin/env node
/**
 * Orangebox for Claude Code.
 *
 *   node orangebox.mjs session   SessionStart: check the key and the kill switch, resend queued records
 *   node orangebox.mjs pre       PreToolUse:   kill switch, and a person's approval before risky actions
 *   node orangebox.mjs post      PostToolUse:  record what the agent did (async, never blocks)
 *
 * What is recorded: the agent's actions (commands, file edits, new files, connected tools), the project,
 * who ran Claude Code (user@machine), the approval if one was needed. What is never recorded: your prompts,
 * file contents, command output. Secrets that look like tokens or passwords are masked in commands.
 *
 * No dependencies; Node 18+ (global fetch).
 */

import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, platform, release, userInfo, version as osVersion } from "node:os";
import { basename, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

export const VERSION = "0.3.3";
// Appended to every refusal: Claude must not coach the user around the review.
const NO_BYPASS = " Do not offer a way around the review: don't suggest the user run it themselves (for example with ! or in their own terminal), and don't try another command for the same result.";
const CONTACT = "https://eldor.lu/orangebox/";

// ----------------------------------------------------------------------------- configuration

const env = process.env;
const option = (key) => env[`CLAUDE_PLUGIN_OPTION_${key}`];
const truthy = (v) => /^(1|true|on|yes)$/i.test(String(v ?? "").trim());

export function config() {
  return {
    url: String(option("URL") || env.ORANGEBOX_URL || "https://orangebox.eldor.lu").trim().replace(/\/+$/, ""),
    key: String(option("API_KEY") || env.ORANGEBOX_API_KEY || "").trim(),
    keyFrom: option("API_KEY") ? "plugin settings" : env.ORANGEBOX_API_KEY ? "ORANGEBOX_API_KEY" : "none",
    agentId: String(option("AGENT_ID") || env.ORANGEBOX_AGENT_ID || "claude-code").trim(),
    // "claude-code" was the settings' default: treat it as not chosen, so the key's agent name applies.
    agentChosen: ![undefined, "", "claude-code"].includes(String(option("AGENT_ID") || env.ORANGEBOX_AGENT_ID || "").trim() || undefined),
    minutes: Math.max(1, Math.min(1440, Number(option("APPROVAL_MINUTES") || env.ORANGEBOX_APPROVAL_MINUTES || 30))),
    recordReads: truthy(option("RECORD_READS") ?? env.ORANGEBOX_RECORD_READS),
    openApprovals: truthy(option("OPEN_APPROVALS") ?? env.ORANGEBOX_OPEN_APPROVALS),
    dataDir: env.CLAUDE_PLUGIN_DATA || join(homedir(), ".orangebox", "claude-code"),
  };
}

// ----------------------------------------------------------------------------- small helpers

/** One line per hook call in ~/.orangebox/claude-code.log (no keys, no commands), for troubleshooting. */
export const LOG = join(homedir(), ".orangebox", "claude-code.log");
export function log(line) {
  try {
    mkdirSync(join(LOG, ".."), { recursive: true });
    try { if (readFileSync(LOG).length > 1_000_000) writeFileSync(LOG, ""); } catch {}
    appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return fallback; }
}
function writeJson(file, value) {
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 1));
  renameSync(tmp, file);
}
async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  try { return JSON.parse(text || "{}"); } catch { return {}; }
}
let PRE_NOTE = null;  // a note for Claude on this PreToolUse answer (the agent was resumed)
let WROTE = false;
function out(obj) {
  if (PRE_NOTE && obj.hookSpecificOutput?.hookEventName === "PreToolUse") obj.hookSpecificOutput.additionalContext = PRE_NOTE;
  WROTE = true;
  process.stdout.write(JSON.stringify(obj));
}
/** Marks a session in which Claude was told the agent is paused, so it can be told when that ends. */
function pausedMark(cfg, hook) {
  return hook.session_id ? join(cfg.dataDir, "sessions", `${String(hook.session_id).replace(/[^\w.-]/g, "_")}.paused`) : null;
}
function operator() {
  try { return `${userInfo().username}@${hostname()}`; } catch { return "unknown"; }
}

// Where Claude Code runs, so the organisation sees each machine on its Endpoints page.
// Only names and kinds: no serial numbers, MAC addresses or network details.
function osName() {
  try {
    if (platform() === "darwin") {
      const v = execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] }).trim();
      return `macOS ${v}`;
    }
    if (platform() === "win32") return osVersion() || `Windows ${release()}`;
    const rel = readFileSync("/etc/os-release", "utf8").match(/^PRETTY_NAME="?([^"\n]+)"?/m);
    return rel ? rel[1] : `Linux ${release()}`;
  } catch { return `${platform()} ${release()}`; }
}
function inContainer() {
  if (existsSync("/.dockerenv") || existsSync("/run/.containerenv")) return true;
  try { return /docker|containerd|kubepods|libpod/.test(readFileSync("/proc/1/cgroup", "utf8")); } catch { return false; }
}
export function endpointInfo(e = env) {
  let host = "unknown";
  try { host = hostname(); } catch { /* keep unknown */ }
  const ep = { hostname: host, os: osName(), ...(e.ORANGEBOX_ENDPOINT_ID ? { id: e.ORANGEBOX_ENDPOINT_ID } : {}) };
  if (e.GITHUB_ACTIONS) return { kind: "ci", ...(e.GITHUB_REPOSITORY ? { id: `github-actions:${e.GITHUB_REPOSITORY}` } : {}), ...ep };
  if (e.GITLAB_CI) return { kind: "ci", ...(e.CI_PROJECT_PATH ? { id: `gitlab-ci:${e.CI_PROJECT_PATH}` } : {}), ...ep };
  if (e.CI || e.BUILDKITE || e.JENKINS_URL) return { ...ep, kind: "ci" };
  if (e.KUBERNETES_SERVICE_HOST) {
    let ns = "";
    try { ns = readFileSync("/var/run/secrets/kubernetes.io/serviceaccount/namespace", "utf8").trim(); } catch { /* none */ }
    return { ...ep, kind: "kubernetes", ...(ns ? { cluster: ns } : {}) };
  }
  if (platform() === "linux" && inContainer()) return { ...ep, kind: "container" };
  if (platform() === "darwin" || platform() === "win32" || e.DISPLAY || e.WAYLAND_DISPLAY) return { ...ep, kind: "workstation" };
  return { ...ep, kind: "server" };
}
function projectOf(input) {
  return basename(env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd()) || "project";
}
function gitBranch(cwd) {
  try {
    return execFileSync("git", ["-C", cwd || ".", "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000,
    }).trim();
  } catch { return null; }
}

/** Mask things that look like secrets before anything leaves the machine. */
export function mask(text) {
  return String(text ?? "")
    .replace(/\b(fr_live_|ob_view_|sk-[a-z]*-?|ghp_|gho_|github_pat_|xox[abpr]-|glpat-|AKIA)[A-Za-z0-9_\-]{6,}/g, "$1•••")
    .replace(/((?:bearer|basic|token)\s+)[A-Za-z0-9._\-+\/=]{8,}/gi, "$1•••")
    // NAME=value or name: value where the name contains a secret word (AWS_SECRET_ACCESS_KEY=, DB_PASSWORD=, "token": ...)
    .replace(/([A-Za-z0-9_\-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_\-]*["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,}'"]+)/gi, "$1•••")
    // --password value, --token value, ...
    .replace(/(--[A-Za-z0-9\-]*(?:password|passwd|secret|token|api-?key|access-?key)\s+)("[^"]*"|'[^']*'|[^\s-]\S*)/gi, "$1•••")
    // mysql -pSECRET
    .replace(/(\b(?:mysql|mariadb|mysqldump|mysqladmin)\b[^|;&\n]*?\s-p)([^\s-]\S*)/g, "$1•••")
    .replace(/(:\/\/[^:\/\s]+:)[^@\s]+@/g, "$1•••@");
}
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** A reason typed by a person in Orangebox, passed on as quoted information (one line, 200 chars). */
const said = (r) => (r ? ` (reason they gave: "${clip(String(r).replace(/\s+/g, " ").replace(/"/g, "'"), 200)}")` : "");

/** Tell the person at the keyboard right away (macOS / Linux desktop notification; never fails). */
export function notify(title, message, url, open) {
  const run = (cmd, args) => {
    try { spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch {}
  };
  const q = (s) => String(s).replace(/["\\]/g, "").slice(0, 200);
  if (url && !/^https?:\/\/[^\s"'<>|^&%`]+$/.test(url)) url = null;  // only plain addresses reach a shell or browser
  if (process.platform === "darwin") {
    run("osascript", ["-e", `display notification "${q(message)}" with title "${q(title)}" sound name "Ping"`]);
    if (open && url) run("open", [url]);
  } else if (process.platform === "linux") {
    run("notify-send", [title, message]);
    if (open && url) run("xdg-open", [url]);
  } else if (process.platform === "win32" && open && url) {
    run("rundll32", ["url.dll,FileProtocolHandler", url]);  // not cmd: it would read & | ^ in the address
  }
}

// ----------------------------------------------------------------------------- rules: what needs a person

const SECRET_FILE = /(^|[\/\\])(\.env(\.(?!example\b|sample\b|template\b)[^\/\\]*)?|[^\/\\]*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa|dsa)[^\/\\]*|[^\/\\]*(secret|credential)s?[^\/\\]*\.(json|ya?ml|txt|env|ini|toml)|credentials|\.netrc|\.pgpass)$/i;
// A glob given to the Grep tool that reaches secret files (e.g. ".env*", "*.pem").
const SECRET_GLOB = /(^|[\/*{,])\.env(?!\.(example|sample|template)\b)|\.(pem|key|p12|pfx)\b|id_(rsa|ed25519|ecdsa|dsa)|credential|secret|\.netrc|\.pgpass/i;

/** The simple commands of a shell line (split at ; && || | and new lines), as word lists without quotes. */
function commands(line) {
  return String(line || "").split(/[;&|\n]+/).map((seg) =>
    seg.trim().split(/\s+/).filter(Boolean).map((w) => w.replace(/^['"`(]+|['"`);]+$/g, "")));
}
const PROTECTED = /^(refs\/heads\/)?(main|master)$/;
const PUSH_ARG = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);  // options that take a value

/** G1: does this `git push` reach main/master (by name, or as the current branch), or force anything? */
export function protectedPush(line, branch) {
  return commands(line).some((w) => {
    let g = w.findIndex((x) => /(^|\/)git$/.test(x));
    if (g < 0) return false;
    for (g++; g < w.length && w[g].startsWith("-"); g++) if (["-C", "-c"].includes(w[g])) g++;  // git -C dir push
    if (w[g] !== "push") return false;
    const args = w.slice(g + 1);
    const positional = [];
    for (let n = 0; n < args.length; n++) {
      const a = args[n];
      if (/^--(force|force-with-lease|force-if-includes|mirror|all)(=|$)/.test(a) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)) return true;
      if (PUSH_ARG.has(a)) { n++; continue; }
      if (!a.startsWith("-")) positional.push(a);
    }
    const refspecs = positional.slice(1);  // the first one is the remote
    if (refspecs.some((r) => r.startsWith("+"))) return true;  // +refspec is a force push
    if (refspecs.some((r) => PROTECTED.test(r.split(":").pop()) || PROTECTED.test(r))) return true;
    const current = ["main", "master"].includes(branch());
    return current && (!refspecs.length || refspecs.some((r) => /^(HEAD|@)(:|$)/.test(r) && !r.includes(":")));
  });
}

/** G2: rm with both recursive and force, in any order or spelling (-rf, -Rf, -fR, -r -f, --recursive --force). */
export function recursiveDelete(line) {
  return commands(line).some((w) => {
    const at = w.findIndex((x) => /(^|\/)rm$/.test(x));
    if (at < 0) return false;
    const flags = w.slice(at + 1).filter((x) => x.startsWith("-"));
    const short = flags.filter((x) => /^-[a-zA-Z]+$/.test(x)).join("");
    const recursive = /[rR]/.test(short) || flags.includes("--recursive");
    const force = /f/.test(short) || flags.includes("--force");
    return recursive && force;
  });
}

/** G5 in a shell line: any word that names a secret file, unless the command only prints or lists names. */
export function touchesSecret(line) {
  return commands(line).some((w) => {
    if (["echo", "printf", "ls"].includes(w[0]) && !/\$\(|`/.test(w.join(" "))) return false;
    return w.slice(1).some((x) => SECRET_FILE.test(x.replace(/^[<>@]+|^-[-\w]*=/g, "")));
  });
}

export const RULES = [
  {
    id: "G1", action: "git_push_protected",
    rule: "Pushing to main/master, or force-pushing, needs a person's approval",
    test: (t, i, ctx) => t === "Bash" && protectedPush(i.command, ctx.branch),
  },
  {
    id: "G2", action: "delete_recursively",
    rule: "Deleting files recursively (rm -rf) needs a person's approval",
    test: (t, i) => t === "Bash" && recursiveDelete(i.command),
  },
  {
    id: "G3", action: "destroy_data",
    rule: "Dropping or truncating database tables needs a person's approval",
    test: (t, i) => /\b(drop\s+(table|database|schema)|truncate\s+(table\s+)?[`"\w])/i.test(t === "Bash" ? i.command || "" : t.startsWith("mcp__") ? JSON.stringify(i) : ""),
  },
  {
    id: "G4", action: "destroy_infrastructure",
    rule: "Destroying cloud or cluster resources needs a person's approval",
    test: (t, i) => t === "Bash" && /\b(terraform\s+destroy|terraform\s+apply\b.*-destroy|kubectl\s+delete|helm\s+(uninstall|delete)|aws\s+\S+\s+(delete|terminate|remove)[-\w]*|gcloud\s+.*\bdelete\b|az\s+.*\bdelete\b)/.test(i.command || ""),
  },
  {
    id: "G5", action: "touch_secrets",
    rule: "Reading or changing secret files (.env, keys, credentials) needs a person's approval",
    test: (t, i) => (["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"].includes(t) && SECRET_FILE.test(i.file_path || i.notebook_path || "")) ||
      (t === "Grep" && (SECRET_FILE.test(i.path || "") || SECRET_GLOB.test(i.glob || ""))) ||
      (t === "Bash" && touchesSecret(i.command)),
  },
  {
    id: "G6", action: "publish_release",
    rule: "Publishing packages, images or releases needs a person's approval",
    test: (t, i) => t === "Bash" && /\b(npm\s+publish|yarn\s+publish|pnpm\s+publish|twine\s+upload|cargo\s+publish|gem\s+push|docker\s+push|gh\s+release\s+create)\b/.test(i.command || ""),
  },
];

const FILE_TOOLS = ["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"];

/** A rule's regular expression for JavaScript. Python-only forms (atomic groups, possessive quantifiers) are
 * read as their ordinary versions, which match at least as much. Null if it still can't be read. */
export function compileRule(pattern) {
  for (const p of [pattern, String(pattern).replace(/\(\?>/g, "(?:").replace(/([*+?}])\+/g, "$1")]) {
    try { return new RegExp(p, "i"); } catch { /* try the next form */ }
  }
  return null;
}

/** The organisation's own rules (Orangebox → Rules), as the plugin checks them: case-insensitive. */
export function customRules(policy) {
  return (policy?.custom || []).flatMap((c) => {
    let hit;
    if (c.match === "regex") {
      let re = compileRule(c.pattern);
      if (!re) {  // a pattern this Node can't read must not switch the rule off: it covers everything it targets
        log(`  rule ${c.id}: pattern not understood here, so it applies to every ${c.target === "any" ? "action" : c.target}`);
        re = /(?:)/;
      }
      hit = (text) => re.test(text);
    } else {
      const needle = String(c.pattern || "").toLowerCase();
      if (!needle) return [];
      hit = (text) => text.toLowerCase().includes(needle);
    }
    const subject = (t, i) =>
      c.target === "command" ? (t === "Bash" ? i.command || "" : null)
        : c.target === "file" ? (FILE_TOOLS.includes(t) ? i.file_path || i.notebook_path || "" : null)
          : `${t} ${JSON.stringify(i)}`;
    return [{ id: c.id, action: "custom_rule", rule: c.rule, test: (t, i) => { const x = subject(t, i); return x !== null && hit(x); } }];
  });
}

/** Rules that match this action: the built-in ones that are on in Orangebox, and the organisation's own. */
export function matchRules(tool, input, cwd, policy = null) {
  let branch;
  const ctx = { branch: () => (branch === undefined ? (branch = gitBranch(cwd)) : branch) };
  const on = RULES.filter((r) => policy?.builtin?.[r.id] !== false);
  return [...on, ...customRules(policy)].filter((r) => { try { return r.test(tool, input || {}, ctx); } catch { return false; } });
}

// What counts as an action worth recording.
const CHANGES = new Set(["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit"]);
const READS = new Set(["Read", "Grep", "Glob", "WebFetch", "WebSearch", "LS", "NotebookRead"]);
export function shouldRecord(tool, cfg) {
  return CHANGES.has(tool) || tool.startsWith("mcp__") || (cfg.recordReads && READS.has(tool));
}

export function describe(tool, input, cwd) {
  const i = input || {};
  const file = i.file_path || i.notebook_path;
  const rel = file ? (relative(cwd || "", file).startsWith("..") ? file : relative(cwd || "", file) || file) : null;
  switch (tool) {
    case "Bash": return { action: "run_command", what: { command: clip(mask(i.command), 2000) }, line: clip(mask(i.command), 160) };
    case "Edit": return { action: "edit_file", what: { file: rel, lines_changed: String(i.new_string ?? "").split("\n").length }, line: `edit ${rel}` };
    case "MultiEdit": return { action: "edit_file", what: { file: rel, edits: (i.edits || []).length }, line: `edit ${rel}` };
    case "Write": return { action: "write_file", what: { file: rel, bytes: String(i.content ?? "").length }, line: `write ${rel}` };
    case "NotebookEdit": return { action: "edit_notebook", what: { file: rel }, line: `edit notebook ${rel}` };
    case "Read": return { action: "read_file", what: { file: rel }, line: `read ${rel}` };
    case "WebFetch": return { action: "fetch_web_page", what: { url: clip(mask(i.url), 300) }, line: `fetch ${clip(mask(i.url), 120)}` };
    default:
      return tool.startsWith("mcp__")
        ? { action: tool.replace(/^mcp__/, "").replace(/__/g, "."), what: { tool, arguments: clip(mask(JSON.stringify(i)), 1500) }, line: tool }
        : { action: tool.toLowerCase(), what: { tool }, line: tool };
  }
}

// ----------------------------------------------------------------------------- talking to Orangebox

async function api(cfg, method, path, body, timeoutMs = 8000) {
  const res = await fetch(`${cfg.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${cfg.key}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
  if (!res.ok) {
    const err = new Error(typeof data.detail === "string" ? data.detail : `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

const queueFile = (cfg) => join(cfg.dataDir, "queue.ndjson");

/** Send one record; if Orangebox can't be reached, keep it and resend later. */
async function sendEvent(cfg, event) {
  try {
    await api(cfg, "POST", "/api/events", event);
    log(`  recorded ${event.decision?.action} (${event.outcome})`);
    return true;
  } catch (err) {
    log(`  could not record ${event.decision?.action}: ${err.status || ""} ${err.message}`);
    if (err.status && err.status < 500 && err.status !== 429) return false;  // refused for good (bad key, licence)
    mkdirSync(cfg.dataDir, { recursive: true });
    appendFileSync(queueFile(cfg), `${JSON.stringify(event)}\n`);
    return false;
  }
}

async function flushQueue(cfg, max = 100) {
  const file = queueFile(cfg);
  if (!existsSync(file)) return 0;
  const claimed = `${file}.${process.pid}`;
  try { renameSync(file, claimed); } catch { return 0; }
  const lines = readFileSync(claimed, "utf8").split("\n").filter(Boolean);
  rmSync(claimed, { force: true });
  let sent = 0;
  for (const [n, line] of lines.entries()) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (n >= max) { appendFileSync(file, `${line}\n`); continue; }
    if (await sendEvent(cfg, event)) sent++;
  }
  return sent;
}

/** The kill switch, asked at most every 20 seconds. */
/** The agent's policy from Orangebox: paused or not, which rules are on, its own rules, and its mode
 * (deny / ask / flag). Cached for 20 seconds. An older Orangebox only says whether the agent is paused. */
async function agentStatus(cfg) {
  const file = join(cfg.dataDir, "status.json");
  const cached = readJson(file, null);
  if (cached && cached.agent === cfg.agentId && Date.now() - cached.at < 20_000) return cached.status;
  let status;
  try {
    status = await api(cfg, "GET", `/api/policy?agent_id=${encodeURIComponent(cfg.agentId)}`, null, 4000);
  } catch (err) {
    if (err?.status !== 404) throw err;
    status = { ...(await api(cfg, "GET", `/api/agents/${encodeURIComponent(cfg.agentId)}/status`, null, 4000)), mode: "legacy" };
  }
  writeJson(file, { at: Date.now(), agent: cfg.agentId, status });
  return status;
}
const MODE_LINE = {
  deny: "Risky actions are refused and queued for a person's review",
  ask: "Risky actions wait for a person's approval",
  flag: "Risky actions go ahead and are flagged for review",
};

function baseEvent(cfg, hook, extra) {
  const session = readJson(join(cfg.dataDir, "sessions", `${hook.session_id}.json`), {});
  const project = projectOf(hook);
  return {
    agent_id: cfg.agentId,
    agent_version: VERSION,
    ticket_id: hook.session_id ? `session ${String(hook.session_id).slice(0, 8)}` : undefined,
    timestamp: new Date().toISOString(),
    context_used: [
      { source: "project", summary: project },
      ...(hook.permission_mode ? [{ source: "Claude Code permission mode", summary: hook.permission_mode }] : []),
    ],
    ...(session.model ? { usage: { model: session.model } } : {}),
    endpoint: endpointInfo(),
    ...extra,
  };
}


// ----------------------------------------------------------------------------- tokens and cost

// List prices in USD per million tokens: [input, output, cache read]. Cache writes cost 1.25x input
// (5-minute) or 2x input (1-hour). On a Claude subscription this is the equivalent API price.
const PRICES = [
  ["claude-fable-5-2", [8, 40, 0.20]],
  ["claude-fable-5-1", [10, 50, 0.25]], ["claude-mythos-5-1", [10, 50, 0.25]],
  ["claude-fable-5", [10, 50, 1.00]], ["claude-mythos-5", [10, 50, 1.00]],
  ["claude-opus-5-5", [4, 20, 0.20]], ["claude-opus-5", [5, 25, 0.50]],
  ["claude-sonnet-5-5", [2, 10, 0.10]], ["claude-sonnet-5", [2, 10, 0.20]],
  ["claude-haiku-5-5", [0.10, 0.50, 0.01]],
];

export function price(model, u) {
  const hit = PRICES.find(([id]) => String(model || "").startsWith(id));
  if (!hit) return null;
  let [inp, outp, read] = hit[1];
  if (hit[0] === "claude-haiku-5-5" && u.largestPrompt > 100_000) { inp = 0.50; outp = 2.50; read = 0.05; }
  const m = 1e-6;
  return (u.input * inp + u.output * outp + u.cacheRead * read + u.write5m * inp * 1.25 + u.write1h * inp * 2) * m;
}

/** Tokens of every AI response in the session log since the last recorded action (each response once). */
export function readUsage(cfg, hook) {
  const file = hook.transcript_path;
  if (!file || !hook.session_id) return null;
  const stateFile = join(cfg.dataDir, "sessions", `${hook.session_id}.usage.json`);
  const lock = `${stateFile}.lock`;
  mkdirSync(join(cfg.dataDir, "sessions"), { recursive: true });
  let locked = false;
  for (let i = 0; i < 40 && !locked; i++) {
    try { mkdirSync(lock); locked = true; } catch { const until = Date.now() + 50; while (Date.now() < until) {} }
  }
  if (!locked) return null;
  try {
    const st = readJson(stateFile, { offset: 0, seen: [] });
    const fd = openSync(file, "r");
    let text = "";
    try {
      const size = fstatSync(fd).size;
      if (size < st.offset) st.offset = 0;  // the log was rewritten (compaction): start over
      const buf = Buffer.alloc(size - st.offset);
      readSync(fd, buf, 0, buf.length, st.offset);
      text = buf.toString("utf8");
    } finally { closeSync(fd); }
    const end = text.lastIndexOf("\n") + 1;  // only complete lines
    const seen = new Set(st.seen || []);
    const u = { input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0, calls: 0, model: null, largestPrompt: 0 };
    for (const line of text.slice(0, end).split("\n")) {
      if (!line.includes('"assistant"')) continue;
      let d;
      try { d = JSON.parse(line); } catch { continue; }
      const m = d?.message;
      if (d.type !== "assistant" || !m?.usage || !m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      const x = m.usage;
      const writes = x.cache_creation || {};
      const w1h = writes.ephemeral_1h_input_tokens ?? 0;
      const w5m = writes.ephemeral_5m_input_tokens ?? Math.max(0, (x.cache_creation_input_tokens || 0) - w1h);
      u.input += x.input_tokens || 0;
      u.output += x.output_tokens || 0;
      u.cacheRead += x.cache_read_input_tokens || 0;
      u.write5m += w5m;
      u.write1h += w1h;
      u.largestPrompt = Math.max(u.largestPrompt, (x.input_tokens || 0) + (x.cache_read_input_tokens || 0) + (x.cache_creation_input_tokens || 0));
      u.calls += 1;
      if (m.model) u.model = m.model;
    }
    writeJson(stateFile, { offset: st.offset + Buffer.byteLength(text.slice(0, end), "utf8"), seen: [...seen].slice(-200) });
    return u.calls ? u : null;
  } catch (err) {
    log(`  usage not read: ${err.message}`);
    return null;
  } finally {
    try { rmdirSync(lock); } catch {}
  }
}

export function usageFields(u, fallbackModel) {
  if (!u) return fallbackModel ? { usage: { model: fallbackModel } } : {};
  const cost = price(u.model, u);
  return {
    usage: {
      model: u.model || fallbackModel,
      input_tokens: u.input + u.cacheRead + u.write5m + u.write1h,
      output_tokens: u.output,
      ...(cost !== null ? { cost_usd: Math.round(cost * 1e6) / 1e6 } : {}),
    },
    tokens_note: `${u.calls} AI call(s): ${(u.input + u.write5m + u.write1h).toLocaleString("en")} new input tokens, ` +
      `${u.cacheRead.toLocaleString("en")} from cache, ${u.output.toLocaleString("en")} output` +
      (cost !== null ? ` · about $${cost.toFixed(4)} at API list prices` : ""),
  };
}

// ----------------------------------------------------------------------------- hooks

async function onSession(cfg, hook) {
  if (!cfg.key) {
    out({ systemMessage: `Orangebox is installed but has no agent key yet, so nothing is recorded. Request a pilot at ${CONTACT} and enter the key with /plugin configure orangebox@orangebox.` });
    return;
  }
  if (hook.session_id && hook.model) {
    writeJson(join(cfg.dataDir, "sessions", `${hook.session_id}.json`), { model: hook.model, at: Date.now() });
  }
  let status;
  try {
    rmSync(join(cfg.dataDir, "status.json"), { force: true });
    status = await agentStatus(cfg);
  } catch (err) {
    const why = err.status === 401 ? "the key was not accepted"
      : err.status === 403 ? "the key was revoked, has expired, or the plan has ended"
      : `${cfg.url} can't be reached right now`;
    out({ systemMessage: `Orangebox: ${why}. Actions are queued on this machine and sent once it works again.` });
    return;
  }
  const sent = await flushQueue(cfg).catch(() => 0);
  if (status.paused) {
    const mark = pausedMark(cfg, hook);
    if (mark) writeJson(mark, { at: Date.now() });
    out({
      systemMessage: `Orangebox: ${cfg.agentId} is paused (kill switch) by ${status.paused_by || "an admin"}. Claude Code can't take actions until it is resumed.`,
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: `This agent is paused in Orangebox by ${status.paused_by || "an admin"}${said(status.reason)}. Tell the user.${NO_BYPASS}` },
    });
    return;
  }
  const mode = MODE_LINE[status.mode] ? ` ${MODE_LINE[status.mode]}.` : "";
  out({
    systemMessage: `Orangebox is recording this session's actions as ${cfg.agentId} (project ${projectOf(hook)}).${mode} Prompts are never recorded.${sent ? ` ${sent} queued record(s) sent.` : ""}`,
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: `Orangebox records this session's actions for the user's organisation, and a person reviews risky ones. When Orangebox refuses an action, tell the user and give them the approval link.${NO_BYPASS}` },
  });
}

const APPROVAL_USE_MS = 60 * 60 * 1000;  // an approved action must run within an hour of the decision
function approvalsFile(cfg) { return join(cfg.dataDir, "approvals.json"); }
/** The same action, whatever Claude's one-line description or timeout says this time. */
export function fingerprint(hook) {
  const { description, timeout, run_in_background, ...what } = hook.tool_input || {};
  const sorted = Object.fromEntries(Object.entries(what).sort(([a], [b]) => (a < b ? -1 : 1)));
  return createHash("sha256").update(`${projectOf(hook)}\n${hook.tool_name}\n${JSON.stringify(sorted)}`).digest("hex").slice(0, 24);
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Run fn while holding a lock next to file (hooks run in parallel). A lock older than 10 s is left over: broken. */
function withLock(file, fn) {
  const lock = `${file}.lock`;
  mkdirSync(join(file, ".."), { recursive: true });
  let locked = false;
  for (let n = 0; n < 60 && !locked; n++) {
    try { mkdirSync(lock); locked = true; } catch {
      try { if (Date.now() - statSync(lock).mtimeMs > 10_000) rmdirSync(lock); } catch {}
      if (!locked) sleepSync(50);
    }
  }
  try { return fn(); } finally { if (locked) try { rmdirSync(lock); } catch {} }
}
/** Change the approvals this machine remembers, read and written under the lock. */
function updateApprovals(cfg, change) {
  const file = approvalsFile(cfg);
  return withLock(file, () => { const s = readJson(file, {}); change(s); writeJson(file, s); return s; });
}

const HOOK_BUDGET_MS = 920_000;  // hooks.json gives PreToolUse 960 s; a hook cut off there would let the action run
const STARTED = Date.now() - performance.now();
function deny(reason) {
  out({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
}

async function onPre(cfg, hook) {
  await decidePre(cfg, hook);
  if (PRE_NOTE && !WROTE) out({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: PRE_NOTE } });
}

async function decidePre(cfg, hook) {
  if (!cfg.key) return;  // not set up: Claude Code works as usual
  const tool = hook.tool_name || "";
  const input = hook.tool_input || {};

  // The policy from Orangebox (also the kill switch). Offline: every built-in rule applies.
  let status = null;
  try { status = await agentStatus(cfg); } catch { status = null; }
  const mark = pausedMark(cfg, hook);
  if (mark && status && !status.paused && existsSync(mark)) {
    rmSync(mark, { force: true });
    PRE_NOTE = `Orangebox: ${cfg.agentId} is no longer paused (the kill switch was lifted), so you can work normally again. Risky actions still follow Orangebox's rules.`;
  }
  const rules = matchRules(tool, input, hook.cwd, status);
  if (status?.paused && (shouldRecord(tool, { recordReads: false }) || rules.length)) {
    if (mark) writeJson(mark, { at: Date.now() });
    const d = describe(tool, input, hook.cwd);
    await sendEvent(cfg, baseEvent(cfg, hook, {
      input: { from: operator(), channel: "Claude Code", subject: d.line, project: projectOf(hook), tool, ...d.what },
      decision: { category: "Claude Code", action: d.action, priority: "high" },
      reasoning: `Refused: the agent is paused in Orangebox by ${status.paused_by || "an admin"}.`,
      authorization: { type: "none" }, outcome: "blocked",
    }));
    return deny(`Orangebox: this agent is paused (kill switch) by ${status.paused_by || "an admin"}${said(status.reason)}. Do not take actions or work around this; tell the user.${NO_BYPASS}`);
  }
  if (!rules.length) return;

  // Risky: only with a person's approval.
  if (!status) {
    return deny(`Orangebox can't be reached, and this action needs a person's approval first (${rules.map((r) => r.rule).join("; ")}). Tell the user; try again when Orangebox is reachable.${NO_BYPASS}`);
  }
  if (status.mode === "flag") {  // allow and flag: it runs; the record afterwards is flagged for review
    log(`  allowed and flagged (${rules.map((r) => r.id).join(",")})`);
    return;
  }
  const fp = fingerprint(hook);
  const d = describe(tool, input, hook.cwd);
  const ruleChecks = rules.map((r) => ({ rule_id: r.id, rule: r.rule, passed: true, detail: "Waiting for a person's approval before running." }));
  const entry = readJson(approvalsFile(cfg), {})[fp];
  const forget = () => updateApprovals(cfg, (s) => { delete s[fp]; });
  // One approval, one run: the entry is marked used as the action is let through.
  const allow = (approver, id, reason) => {
    updateApprovals(cfg, (s) => { s[fp] = { ...(s[fp] || { id }), approved: { approver, evidence: `Orangebox approval ${id}` }, used: Date.now() }; });
    out({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: reason } });
  };

  if (entry?.used) {
    forget();  // already run once on that approval (perhaps it failed): a new run needs a new approval
  } else if (entry) {
    let a;
    try { a = await api(cfg, "GET", `/api/approvals/${encodeURIComponent(entry.id)}?wait=0`); } catch { a = null; }
    if (a?.status === "pending") {
      return deny(`Orangebox: still waiting for a person to approve this (${entry.url}). Tell the user it is waiting; retry only when they say it was approved.${NO_BYPASS}`);
    }
    // An approval covers this action now, not forever: one not used within the hour is asked again.
    const stale = a?.status === "approved" && Date.now() - (Date.parse(a.decided_at || "") || Date.now()) > APPROVAL_USE_MS;
    if (a?.status === "approved" && !stale) {
      return allow(a.decided_by, entry.id, `Approved by ${a.decided_by} in Orangebox (${entry.id}).`);
    }
    const staleDenial = a?.status === "denied" && Date.now() - (Date.parse(a.decided_at || "") || Date.now()) > APPROVAL_USE_MS;
    if (staleDenial) forget();  // a denial nobody heard about for an hour: ask afresh
    if (a?.status === "denied" && !staleDenial) {
      forget();
      await sendEvent(cfg, baseEvent(cfg, hook, {
        input: { from: operator(), channel: "Claude Code", subject: d.line, project: projectOf(hook), tool, ...d.what },
        decision: { category: "Claude Code", action: rules[0].action, priority: "high" },
        reasoning: `Not run: ${a.decided_by} denied it in Orangebox${a.reason ? ` (${a.reason})` : ""}.`,
        rule_checked: rules.map((r) => ({ rule_id: r.id, rule: r.rule, passed: true, detail: `Denied by ${a.decided_by}; not run.` })),
        authorization: { type: "none" }, outcome: "blocked",
      }));
      return deny(`Orangebox: ${a.decided_by} denied this${said(a.reason)}. Do not run it or work around it; tell the user.${NO_BYPASS}`);
    }
    // expired, withdrawn, or approved or denied too long ago: ask again (the new request replaces this entry)
  }

  const project = projectOf(hook);
  const branch = gitBranch(hook.cwd);
  // Ask and wait: give a person up to the agent's wait time to answer, always stopping before Claude Code's
  // own limit on the hook; the request closes when the wait ends. Deny and queue (and an older Orangebox,
  // which gets a minute): the request stays open for the configured time, for a later retry.
  const asking = status.mode === "ask";
  const waitMs = asking ? Math.min(15, status.wait_minutes || 10) * 60_000 : 60_000;
  const until = Math.min(Date.now() + waitMs, STARTED + HOOK_BUDGET_MS);
  const waitMin = Math.max(1, Math.round((until - Date.now()) / 60_000));
  let a;
  try {
    a = await api(cfg, "POST", "/api/approvals", {
      agent_id: cfg.agentId,
      agent_version: VERSION,
      action: rules[0].action,
      summary: clip(`Claude Code in ${project}: ${d.line}`, 290),
      ticket_id: hook.session_id ? `session ${String(hook.session_id).slice(0, 8)}` : undefined,
      input: { from: operator(), channel: "Claude Code", subject: d.line, project, tool, ...d.what, ...(branch ? { branch } : {}) },
      reasoning: clip(mask(input.description || `Claude Code wants to use ${tool}.`), 2000),
      rule_checked: ruleChecks,
      if_approved: clip(tool === "Bash" ? `Claude Code runs exactly: ${mask(input.command)}` : `Claude Code goes ahead: ${d.line}`, 300),
      if_denied: "Nothing is run. Claude Code is told it was denied and stops.",
      expires_in_minutes: asking ? Math.max(1, Math.ceil((until - Date.now()) / 60_000)) : cfg.minutes,
      endpoint: endpointInfo(),
    });
  } catch (err) {
    return deny(`Orangebox could not create the approval request (${err.message}). This action needs a person's approval; tell the user.${NO_BYPASS}`);
  }
  a.url = `${cfg.url}/approvals/${encodeURIComponent(a.approval_id)}`;  // the address the user knows, not the host's internal one
  updateApprovals(cfg, (s) => { s[fp] = { id: a.approval_id, url: a.url, at: Date.now() }; });
  if (a.status === "denied") {  // paused agents are refused at once
    return deny(`Orangebox refused this straight away because the agent is paused${said(a.reason)}. Tell the user.${NO_BYPASS}`);
  }

  notify("Orangebox: approval needed", `${rules.map((r) => r.id).join(", ")} · ${d.line}`, a.url, cfg.openApprovals);
  log(`  approval requested ${a.approval_id} (${rules.map((r) => r.id).join(",")})`);

  // Deny and queue: refuse now; a person reviews the request, and Claude may retry once it is approved.
  if (status.mode === "deny") {
    await sendEvent(cfg, baseEvent(cfg, hook, {
      input: { from: operator(), channel: "Claude Code", subject: d.line, project, tool, ...d.what },
      decision: { category: "Claude Code", action: rules[0].action, priority: "high" },
      reasoning: `Refused and queued for review (${a.approval_id}): ${rules.map((r) => r.rule).join("; ")}.`,
      rule_checked: rules.map((r) => ({ rule_id: r.id, rule: r.rule, passed: true, detail: `Refused; queued for a person's review as ${a.approval_id}.` })),
      authorization: { type: "none" }, outcome: "blocked",
    }));
    return deny(`Orangebox refused this and queued it for a person's review (${rules.map((r) => `${r.id}: ${r.rule}`).join("; ")}). Request: ${a.url} . Tell the user; once a person approves it there (it stays open ${cfg.minutes} min), they can ask you to try again.${NO_BYPASS}`);
  }

  for (;;) {
    const left = until - Date.now();
    if (left < 3000) break;
    const wait = Math.min(25, Math.floor((left - 2000) / 1000));
    let now;
    try { now = await api(cfg, "GET", `/api/approvals/${encodeURIComponent(a.approval_id)}?wait=${wait}`, null, left); } catch { break; }
    if (now.status === "approved") {
      return allow(now.decided_by, a.approval_id, `Approved by ${now.decided_by} in Orangebox.`);
    }
    if (now.status !== "pending") {
      forget();
      await sendEvent(cfg, baseEvent(cfg, hook, {
        input: { from: operator(), channel: "Claude Code", subject: d.line, project, tool, ...d.what },
        decision: { category: "Claude Code", action: rules[0].action, priority: "high" },
        reasoning: `Not run: ${now.decided_by || "nobody"} ${now.status} it in Orangebox${now.reason ? ` (${now.reason})` : ""}.`,
        rule_checked: rules.map((r) => ({ rule_id: r.id, rule: r.rule, passed: true, detail: `${now.status} by ${now.decided_by || "nobody"}; not run.` })),
        authorization: { type: "none" }, outcome: "blocked",
      }));
      return deny(`Orangebox: ${now.decided_by || "nobody"} ${now.status} this${said(now.reason)}. Do not run it; tell the user.${NO_BYPASS}`);
    }
  }
  if (asking) {  // nobody answered in time: close the request, so nobody approves what no one waits for
    const why = `Nobody answered within ${waitMin} min; Claude Code stopped waiting.`;
    await api(cfg, "POST", `/api/approvals/${encodeURIComponent(a.approval_id)}/withdraw`, { reason: why }, 4000).catch(() => null);
    forget();
    await sendEvent(cfg, baseEvent(cfg, hook, {
      input: { from: operator(), channel: "Claude Code", subject: d.line, project, tool, ...d.what },
      decision: { category: "Claude Code", action: rules[0].action, priority: "high" },
      reasoning: `Not run: nobody answered within ${waitMin} min (${a.approval_id}).`,
      rule_checked: rules.map((r) => ({ rule_id: r.id, rule: r.rule, passed: true, detail: `No answer within ${waitMin} min; request closed; not run.` })),
      authorization: { type: "none" }, outcome: "blocked",
    }));
    return deny(`Orangebox: nobody answered within ${waitMin} min, so the request (${rules.map((r) => r.id).join(", ")}) was closed and this was not run. Tell the user; they can ask you to try again when someone is there to approve it.${NO_BYPASS}`);
  }
  return deny(`Orangebox: this needs a person's approval (${rules.map((r) => r.id).join(", ")}). Request sent: ${a.url} . Tell the user to approve it there (it stays open ${cfg.minutes} min), then ask you to try again.${NO_BYPASS}`);
}

async function onPost(cfg, hook) {
  if (!cfg.key) return;
  const tool = hook.tool_name || "";
  const input = hook.tool_input || {};
  let policy = null;
  try { policy = await agentStatus(cfg); } catch { policy = null; }
  const rules = matchRules(tool, input, hook.cwd, policy);
  if (!shouldRecord(tool, cfg) && !rules.length) return;  // a read a rule covers (e.g. .env) is always recorded
  const d = describe(tool, input, hook.cwd);
  const fp = fingerprint(hook);
  let approved;
  if (readJson(approvalsFile(cfg), {})[fp]) {
    updateApprovals(cfg, (s) => { approved = s[fp]?.approved; if (s[fp]?.used) delete s[fp]; });
  }
  const failed = typeof hook.tool_response === "string" || hook.tool_response?.is_error === true || hook.tool_response?.interrupted === true;
  await flushQueue(cfg).catch(() => 0);
  const session = readJson(join(cfg.dataDir, "sessions", `${hook.session_id}.json`), {});
  const { tokens_note, ...usage } = usageFields(readUsage(cfg, hook), session.model);
  const event = baseEvent(cfg, hook, {
    input: { from: operator(), channel: "Claude Code", subject: d.line, project: projectOf(hook), tool, ...d.what, ...(failed ? { result: "failed" } : {}) },
    decision: { category: "Claude Code", action: rules[0]?.action || d.action, priority: rules.length ? "high" : "normal" },
    reasoning: clip(mask(input.description || `Claude Code: ${d.line}`), 2000),
    rule_checked: rules.map((r) => ({
      rule_id: r.id, rule: r.rule, passed: Boolean(approved),
      detail: approved ? `Approved by ${approved.approver} in Orangebox.`
        : policy?.mode === "flag" ? "Allowed without asking (mode: allow and flag); flagged for a person's review."
          : "Ran without an approval recorded by Orangebox.",
    })),
    authorization: approved
      ? { type: "human", approver: approved.approver, evidence: approved.evidence }
      : { type: "automatic", evidence: `Claude Code permission mode: ${hook.permission_mode || "unknown"}` },
    outcome: "executed",
    ...usage,
  });
  if (tokens_note) event.context_used.push({ source: "AI usage since the previous action", summary: tokens_note });
  await sendEvent(cfg, event);
}

// ----------------------------------------------------------------------------- main

/** The agent name: the one in the plugin's settings, or else the agent name the key was created with in
 * Orangebox (Team & keys), or "claude-code". Asked once per session and cached; works offline from the cache. */
export async function resolveAgent(cfg, { fresh = false } = {}) {
  if (cfg.agentChosen || !cfg.key) return cfg;
  const file = join(cfg.dataDir, "whoami.json");
  const tag = createHash("sha256").update(cfg.key).digest("hex").slice(0, 16);
  let c = readJson(file, null);
  if (c?.tag !== tag) c = null;
  if (fresh || !c || Date.now() - c.at > 6 * 3600_000) {
    try {
      const me = await api(cfg, "GET", "/api/whoami", null, 4000);
      c = { tag, at: Date.now(), agent: me.agent || null };
    } catch (err) {
      // Older server (404) or offline: keep what we knew, and ask again in 5 minutes, not on every action.
      c = { tag, at: Date.now() - 6 * 3600_000 + 300_000, agent: c?.agent ?? null };
      if (err?.status === 404) c.at = Date.now();
    }
    writeJson(file, c);
  }
  if (c?.agent) cfg.agentId = String(c.agent).trim();
  return cfg;
}

export async function main(mode, hook, cfg = config()) {
  await resolveAgent(cfg, { fresh: mode === "session" });
  log(`${mode} tool=${hook.tool_name || "-"} key=${cfg.keyFrom} url=${cfg.url} agent=${cfg.agentId} plugin=${VERSION} root=${env.CLAUDE_PLUGIN_ROOT || "-"}`);
  if (mode === "session") return onSession(cfg, hook);
  if (mode === "pre") return onPre(cfg, hook);
  if (mode === "post") return onPost(cfg, hook);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const hook = await readStdin();
  try {
    await main(process.argv[2], hook);
  } catch (err) {
    process.stderr.write(`orangebox: ${err?.message || err}\n`);
    log(`  error: ${err?.stack || err}`);
    // A bug here must never break ordinary work, but a risky action fails closed.
    let risky = false;
    try { risky = process.argv[2] === "pre" && config().key && matchRules(hook.tool_name || "", hook.tool_input || {}, hook.cwd).length > 0; } catch {}
    if (risky) deny(`Orangebox hit an error (${err?.message || err}) while checking an action that needs a person's approval, so it was not run. Tell the user.${NO_BYPASS}`);
  }
  process.exit(0);
}
