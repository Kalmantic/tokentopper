import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";

// One deduplicated turn from any supported CLI, reduced to the numbers we care
// about. We never keep prompt/response content, file paths, or branch names.
export interface Rec {
  ts: string;
  day: string; // YYYY-MM-DD
  tool: "claude" | "codex" | "opencode" | "gemini"; // the CLI it came from
  provider: string;
  model: string;
  sessionId: string;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  webSearch: number;
  webFetch: number;
  costUSD?: number;
}

/* ------------------------------ notices ------------------------------ */
// Gaps that leave totals understated. A partial read must never be mistaken for
// a complete one, so the CLI prints these to stderr after collecting records.
const notices = new Set<string>();

export function usageNotices(): string[] {
  return [...notices];
}

// Test-only reset; the CLI reads notices once per process.
export function clearUsageNotices(): void {
  notices.clear();
}

const UNREADABLE_NOTICE = "Some agent transcript files could not be read, so totals may be understated.";
const OVERSIZE_NOTICE = "Some agent transcript lines were too large to parse, so totals may be understated.";

function walk(dir: string, match: (name: string) => boolean, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, match, out);
    else if (e.isFile() && match(e.name)) out.push(p);
  }
}

/* --------------------------- line streaming --------------------------- */
// Transcripts are append-only JSONL and grow without bound: Codex rollouts of
// resumed sessions reach several gigabytes. Reading one into a string throws
// ERR_STRING_TOO_LONG past V8's 512 MB limit, and the intermediate array from
// split("\n") exhausts the heap well before that — an OOM abort no caller can
// catch. So every reader streams instead, holding one line at a time.
const CHUNK_BYTES = 1 << 20;
const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const EMPTY = Buffer.alloc(0);

interface LineLimits {
  // Longest line the reader is willing to materialize as a string.
  maxLineBytes: number;
  // Whether dropping an over-long line is a real gap. Readers that only need
  // small records (Codex counts usage events, never the megabyte-sized history
  // entries beside them) skip quietly; readers that parse every line say so.
  noteOversize: boolean;
}

function eachLine(file: string, limits: LineLimits, onLine: (line: string) => void): void {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    notices.add(UNREADABLE_NOTICE);
    return;
  }

  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  let held: Buffer[] = [];
  let heldBytes = 0;
  let dropped = false;

  const hold = (part: Buffer): void => {
    if (dropped) return;
    if (heldBytes + part.length > limits.maxLineBytes) {
      dropped = true;
      held = [];
      heldBytes = 0;
      if (limits.noteOversize) notices.add(OVERSIZE_NOTICE);
      return;
    }
    held.push(Buffer.from(part)); // the chunk buffer is reused, so copy
    heldBytes += part.length;
  };

  const complete = (tail: Buffer): void => {
    if (dropped) {
      dropped = false;
      return;
    }
    let line = heldBytes === 0 ? tail : Buffer.concat([...held, tail], heldBytes + tail.length);
    held = [];
    heldBytes = 0;
    if (line.length && line[line.length - 1] === CARRIAGE_RETURN) line = line.subarray(0, -1);
    if (line.length) onLine(line.toString("utf8"));
  };

  try {
    for (;;) {
      const read = readSync(fd, chunk, 0, CHUNK_BYTES, null);
      if (read <= 0) break;
      const data = chunk.subarray(0, read);
      let start = 0;
      for (;;) {
        const nl = data.indexOf(NEWLINE, start);
        if (nl === -1) break;
        complete(data.subarray(start, nl));
        start = nl + 1;
      }
      if (start < read) hold(data.subarray(start));
    }
    if (heldBytes > 0 || dropped) complete(EMPTY); // last line without a trailing newline
  } catch {
    notices.add(UNREADABLE_NOTICE);
  } finally {
    closeSync(fd);
  }
}

// The first bytes of a file, for markers that only ever appear in its header.
function readHead(file: string, bytes: number): string {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return "";
  }
  try {
    const buf = Buffer.allocUnsafe(bytes);
    const read = readSync(fd, buf, 0, bytes, 0);
    return read > 0 ? buf.subarray(0, read).toString("utf8") : "";
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

/* ----------------------------- Claude Code ----------------------------- */
// ~/.claude/projects/**/*.jsonl (also ~/.config/claude, $CLAUDE_CONFIG_DIR)
function claudeRoots(): string[] {
  const roots: string[] = [];
  const env = process.env.CLAUDE_CONFIG_DIR;
  if (env) for (const d of env.split(",")) roots.push(join(d.trim(), "projects"));
  roots.push(join(homedir(), ".claude", "projects"));
  roots.push(join(homedir(), ".config", "claude", "projects"));
  return [...new Set(roots)];
}

interface ClaudeRaw {
  type?: string;
  timestamp?: string;
  sessionId?: string;
  uuid?: string;
  message?: {
    id?: string;
    model?: string;
    content?: { type?: string; name?: string }[];
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
      server_tool_use?: { web_search_requests?: number; web_fetch_requests?: number };
    };
  };
}

// Assistant turns are small, but a transcript can hold much larger lines beside
// them (pasted files, base64 images), so the cap is generous rather than tight.
const TRANSCRIPT_LIMITS: LineLimits = { maxLineBytes: 64 << 20, noteOversize: true };

export function loadClaude(roots = claudeRoots()): Rec[] {
  const files: string[] = [];
  for (const root of roots) walk(root, (n) => n.endsWith(".jsonl"), files);
  const seen = new Map<string, Rec>();
  for (const file of files) {
    eachLine(file, TRANSCRIPT_LIMITS, (line) => {
      if (!line.includes('"usage"')) return;
      let o: ClaudeRaw;
      try {
        o = JSON.parse(line) as ClaudeRaw;
      } catch {
        return;
      }
      if (o.type !== "assistant") return;
      const msg = o.message;
      const u = msg?.usage;
      if (!msg || !u) return;
      const ts = o.timestamp ?? "";
      const key = "claude:" + String(msg.id ?? o.uuid ?? `${file}:${ts}`);
      const server = u.server_tool_use ?? {};
      // Claude Code's WebSearch/WebFetch are client-side tools dispatched as
      // tool_use content blocks; server_tool_use only counts the API's
      // server-side web tools, which is always zero in local transcripts.
      let webSearch = server.web_search_requests ?? 0;
      let webFetch = server.web_fetch_requests ?? 0;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type !== "tool_use") continue;
          if (block.name === "WebSearch") webSearch += 1;
          else if (block.name === "WebFetch") webFetch += 1;
        }
      }
      const next: Rec = {
        ts,
        day: ts.slice(0, 10),
        tool: "claude",
        provider: "anthropic",
        model: msg.model ?? "unknown",
        sessionId: o.sessionId ?? "unknown",
        input: u.input_tokens ?? 0,
        output: u.output_tokens ?? 0,
        cacheWrite: u.cache_creation_input_tokens ?? 0,
        cacheRead: u.cache_read_input_tokens ?? 0,
        webSearch,
        webFetch,
      };
      // The same message id can appear on multiple lines (streaming partials,
      // history copied forward on resume) with growing usage. Keep the largest
      // value per counter instead of whichever line the walk hits last.
      const prev = seen.get(key);
      if (prev) {
        next.input = Math.max(prev.input, next.input);
        next.output = Math.max(prev.output, next.output);
        next.cacheWrite = Math.max(prev.cacheWrite, next.cacheWrite);
        next.cacheRead = Math.max(prev.cacheRead, next.cacheRead);
        next.webSearch = Math.max(prev.webSearch, next.webSearch);
        next.webFetch = Math.max(prev.webFetch, next.webFetch);
        if (!next.ts) {
          next.ts = prev.ts;
          next.day = prev.day;
        }
      }
      seen.set(key, next);
    });
  }
  return [...seen.values()];
}

/* -------------------------------- Codex -------------------------------- */
// ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl. token_count events carry a
// cumulative total_token_usage; the last one per session is the session total.
function codexRoots(): string[] {
  const roots = [join(homedir(), ".codex", "sessions")];
  const env = process.env.CODEX_HOME;
  if (env) roots.push(join(env, "sessions"));
  return [...new Set(roots)];
}

// rollout-<local start time>-<thread id>.jsonl. Reports abbreviate a session to
// its first characters, so the identifier has to lead, not the shared prefix.
// The thread id is unique per rollout; a session that spawns sub-agents writes
// one file per agent and each is counted separately.
function sessionFromRollout(name: string): string {
  const m = name.match(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/);
  return m ? m[1]! : name;
}

interface CodexUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}
function sub(a: CodexUsage, b: CodexUsage | null): CodexUsage {
  const p = b ?? {};
  return {
    input_tokens: (a.input_tokens ?? 0) - (p.input_tokens ?? 0),
    cached_input_tokens: (a.cached_input_tokens ?? 0) - (p.cached_input_tokens ?? 0),
    output_tokens: (a.output_tokens ?? 0) - (p.output_tokens ?? 0),
    reasoning_output_tokens: (a.reasoning_output_tokens ?? 0) - (p.reasoning_output_tokens ?? 0),
    total_tokens: (a.total_tokens ?? 0) - (p.total_tokens ?? 0),
  };
}

interface CodexLine {
  type?: string;
  timestamp?: string;
  payload?: {
    type?: string;
    model?: string;
    action?: { type?: string };
    info?: { last_token_usage?: CodexUsage; total_token_usage?: CodexUsage } | null;
  };
}

// A rollout holds usage events beside history entries that can be tens of
// megabytes each; only the small events matter, so oversized lines are skipped
// without treating them as a gap.
const CODEX_LIMITS: LineLimits = { maxLineBytes: 1 << 20, noteOversize: false };
const CODEX_HEAD_BYTES = 16384;
// A forked or spawned rollout opens by replaying its parent's whole history:
// thousands of token_count events written back to back in one burst, all
// stamped with the fork time rather than the original turn times. Live turns
// are seconds apart, so the leading run of near-instant events is the replay.
const CODEX_REPLAY_GAP_MS = 1000;
const FIRST_TIMESTAMP = /"timestamp"\s*:\s*"([^"]+)"/;

// Per token_count event use last_token_usage (or total-minus-previous), dedup
// identical events within a file, and skip a forked session's replayed parent
// history, which the parent's own rollout already accounts for.
export function loadCodex(roots = codexRoots()): Rec[] {
  const files: string[] = [];
  for (const root of roots) walk(root, (n) => n.startsWith("rollout-") && n.endsWith(".jsonl"), files);
  files.sort();
  const recs: Rec[] = [];
  for (const file of files) {
    const head = readHead(file, CODEX_HEAD_BYTES);
    const forked = head.includes("forked_from_id") || head.includes("thread.spawn");
    // The replay, when there is one, starts the instant the rollout is opened.
    // A spawned session whose parent had no turns of its own opens with live
    // work instead, and its first turn is minutes of model time away.
    const startedAt = Date.parse(head.match(FIRST_TIMESTAMP)?.[1] ?? "");

    const sessionId = sessionFromRollout(basename(file));
    const seen = new Set<string>();
    let skip = forked;
    let first = true;
    let prevAt = Number.NaN;
    let prev: CodexUsage | null = null;
    let model = "gpt-5-codex";
    let webSearch = 0;
    let webFetch = 0;

    eachLine(file, CODEX_LIMITS, (line) => {
      const counted = line.includes('"token_count"');
      if (
        !counted &&
        !line.includes('"web_search_end"') &&
        !line.includes('"turn_context"') &&
        !line.includes('"session_meta"')
      ) {
        return;
      }
      let o: CodexLine;
      try {
        o = JSON.parse(line) as CodexLine;
      } catch {
        return;
      }
      const payload = o.payload ?? {};
      // Recent Codex records the model per turn in turn_context; older rollouts
      // carry it in session_meta. Reading only those two keeps a model name
      // quoted inside a message from being mistaken for the model in use.
      if (o.type === "turn_context" || o.type === "session_meta") {
        if (typeof payload.model === "string" && payload.model) model = payload.model;
        return;
      }
      if (o.type !== "event_msg") return;
      // Codex reports both web searches and page fetches as web_search_end.
      if (payload.type === "web_search_end") {
        if (payload.action?.type === "open_page") webFetch += 1;
        else webSearch += 1;
        return;
      }
      if (payload.type !== "token_count") return;

      const ts = o.timestamp ?? "";
      const at = Date.parse(ts);
      const info = payload.info ?? {};
      const total = info.total_token_usage ?? null;

      if (skip && first && Number.isFinite(startedAt) && Number.isFinite(at) && at - startedAt >= CODEX_REPLAY_GAP_MS) {
        skip = false; // nothing was replayed; this turn is the session's own
      }
      if (skip) {
        if (first || (Number.isFinite(at) && Number.isFinite(prevAt) && at - prevAt < CODEX_REPLAY_GAP_MS)) {
          first = false;
          prevAt = at;
          if (total) prev = total;
          // Replayed web tool calls belong to the parent session too.
          webSearch = 0;
          webFetch = 0;
          return;
        }
        skip = false;
      }
      first = false;
      prevAt = at;

      const raw: CodexUsage | null = info.last_token_usage ?? (total ? sub(total, prev) : null);
      if (total) prev = total;
      if (!raw) return;
      const it = raw.input_tokens ?? 0;
      const rawCached = raw.cached_input_tokens ?? 0;
      const ot = raw.output_tokens ?? 0;
      const rt = raw.reasoning_output_tokens ?? 0;
      const tt = raw.total_tokens ?? 0;
      if (it === 0 && rawCached === 0 && ot === 0 && rt === 0) return;
      const key = `${ts}|${it}|${rawCached}|${ot}|${rt}|${tt}`;
      if (seen.has(key)) return;
      seen.add(key);
      const cacheRead = Math.min(rawCached, it);
      recs.push({
        ts,
        day: ts.slice(0, 10),
        tool: "codex",
        provider: "openai",
        model,
        sessionId,
        input: Math.max(0, it - cacheRead),
        output: ot + rt,
        cacheWrite: 0,
        cacheRead,
        webSearch,
        webFetch,
      });
      webSearch = 0;
      webFetch = 0;
    });
  }
  return recs;
}

/* ------------------------------ OpenCode ------------------------------ */
// OpenCode stores messages in ~/.local/share/opencode/opencode.db. Older
// installs may use storage/message/**/*.json; SQLite wins when both contain
// the same message ID, matching ccusage's reader.
function openCodeRoots(): string[] {
  const env = process.env.OPENCODE_DATA_DIR;
  const roots = env ? env.split(",").map((d) => d.trim()).filter(Boolean) : [];
  roots.push(join(homedir(), ".local", "share", "opencode"));
  return [...new Set(roots)];
}

interface OpenCodeRaw {
  id?: string;
  sessionID?: string;
  session_id?: string;
  providerID?: string;
  modelID?: string;
  role?: string;
  time?: { created?: number | string };
  tokens?: {
    input?: number;
    output?: number;
    total?: number;
    cache?: { read?: number; write?: number };
  };
  cost?: number;
}

interface OpenCodeRow {
  id: string;
  session_id?: string;
  data: string;
}

interface SQLiteReader {
  rows: () => OpenCodeRow[];
  close: () => void;
}

function openCodeDatabaseNotice(error: unknown): string {
  const code = (error as { code?: string } | null | undefined)?.code;
  const noDriver = code === "ERR_UNKNOWN_BUILTIN_MODULE" || code === "ERR_MODULE_NOT_FOUND";
  return noDriver
    ? "OpenCode SQLite databases were skipped because this runtime has no SQLite driver, so OpenCode totals may be understated. Node.js 22.13 or newer, or Bun, reads them."
    : "OpenCode SQLite databases could not be read, so OpenCode totals may be understated.";
}

async function openSQLiteReadOnly(path: string): Promise<SQLiteReader> {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path, { readOnly: true });
    return {
      rows: () => db.prepare("SELECT id, session_id, data FROM message").all() as unknown as OpenCodeRow[],
      close: () => db.close(),
    };
  } catch (nodeError) {
    // Bun deliberately does not implement node:sqlite, but its native driver is
    // available in bunx and compiled executables. The literal specifier lets JSR
    // analyze and preserve the runtime-only import when publishing source.
    if (!process.versions.bun) throw nodeError;
    const { Database } = await import("bun:sqlite") as {
      Database: new (filename: string, options: { readonly: boolean; create: boolean }) => {
        query: (sql: string) => { all: () => OpenCodeRow[] };
        close: () => void;
      };
    };
    const db = new Database(path, { readonly: true, create: false });
    return {
      rows: () => db.query("SELECT id, session_id, data FROM message").all(),
      close: () => db.close(),
    };
  }
}

function openCodeRec(raw: OpenCodeRaw, fallbackId: string): Rec | null {
  const u = raw.tokens;
  if (!u || (raw.role && raw.role !== "assistant")) return null;
  const created = raw.time?.created;
  const ts = typeof created === "number"
    ? new Date(created).toISOString()
    : typeof created === "string"
      ? new Date(created).toISOString()
      : "";
  const input = Math.max(0, Number(u.input) || 0);
  const cacheRead = Math.max(0, Number(u.cache?.read) || 0);
  const cacheWrite = Math.max(0, Number(u.cache?.write) || 0);
  let output = Math.max(0, Number(u.output) || 0);
  const known = input + output + cacheRead + cacheWrite;
  const total = Math.max(0, Number(u.total) || 0);
  if (total > known) output += total - known;
  if (input + output + cacheRead + cacheWrite === 0) return null;
  return {
    ts,
    day: ts.slice(0, 10),
    tool: "opencode",
    provider: raw.providerID || "unknown",
    model: raw.modelID || "unknown",
    sessionId: raw.sessionID || raw.session_id || fallbackId,
    input,
    output,
    cacheWrite,
    cacheRead,
    webSearch: 0,
    webFetch: 0,
    ...(typeof raw.cost === "number" ? { costUSD: raw.cost } : {}),
  };
}

export async function loadOpenCode(roots = openCodeRoots()): Promise<Rec[]> {
  const records = new Map<string, Rec>();
  for (const root of roots) {
    const jsonFiles: string[] = [];
    walk(join(root, "storage", "message"), (name) => name.endsWith(".json"), jsonFiles);
    for (const file of jsonFiles) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as OpenCodeRaw;
        const rec = openCodeRec(raw, basename(file));
        if (rec) records.set(raw.id || `json:${file}`, rec);
      } catch {
        /* malformed historical records are ignored */
      }
    }

    const dbFiles = existsSync(root)
      ? readdirSync(root).filter((name) => name === "opencode.db" || /^opencode-.*\.db$/.test(name)).sort()
      : [];
    if (!dbFiles.length) continue;
    try {
      for (const name of dbFiles) {
        const db = await openSQLiteReadOnly(join(root, name));
        try {
          for (const row of db.rows()) {
            try {
              const raw = JSON.parse(row.data) as OpenCodeRaw;
              raw.id ||= row.id;
              raw.sessionID ||= row.session_id;
              const rec = openCodeRec(raw, row.id);
              if (rec) records.set(row.id, rec);
            } catch {
              /* ignore malformed database rows */
            }
          }
        } finally {
          db.close();
        }
      }
    } catch (error) {
      // Deno, Bun-less runtimes, and Node before 22.13 expose no usable SQLite
      // driver. The JSON fallback above still contributes records and the other
      // sources are unaffected, but OpenCode keeps current sessions in the
      // database, so record the gap rather than reporting a silently low total.
      notices.add(openCodeDatabaseNotice(error));
    }
  }
  return [...records.values()];
}

/* ----------------------------- Gemini CLI ----------------------------- */
// Gemini CLI records current sessions below ~/.gemini/tmp/<project>/chats.
// GEMINI_CLI_HOME replaces the OS home directory, so its sessions live below
// $GEMINI_CLI_HOME/.gemini/tmp. Each JSONL file is an append-only stream where
// later records for the same message ID replace earlier versions.
function geminiRoots(): string[] {
  const home = process.env.GEMINI_CLI_HOME || homedir();
  return [join(home, ".gemini", "tmp")];
}

interface GeminiTokens {
  input?: number;
  output?: number;
  cached?: number;
  thoughts?: number;
  tool?: number;
  total?: number;
}

interface GeminiMessage {
  id?: string;
  timestamp?: string;
  type?: string;
  model?: string;
  tokens?: GeminiTokens | null;
}

interface GeminiRecord {
  sessionId?: string;
  messages?: GeminiMessage[];
  $rewindTo?: string;
  $set?: {
    sessionId?: string;
    messages?: GeminiMessage[];
  };
}

function finiteToken(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, number) : 0;
}

function geminiRec(message: GeminiMessage, sessionId: string): Rec | null {
  const tokens = message.tokens;
  if (message.type !== "gemini" || !tokens) return null;

  // Gemini's prompt count includes cached input. Keep cached tokens in their
  // own bucket, and use totalTokenCount only for a positive residual such as
  // tool prompt tokens that is not represented by the named fields.
  const prompt = finiteToken(tokens.input);
  const cacheRead = Math.min(prompt, finiteToken(tokens.cached));
  const output = finiteToken(tokens.output) + finiteToken(tokens.thoughts);
  const known = prompt + output;
  const residual = Math.max(0, finiteToken(tokens.total) - known);
  const input = Math.max(0, prompt - cacheRead) + residual;
  if (input + output + cacheRead === 0) return null;

  const ts = typeof message.timestamp === "string" ? message.timestamp : "";
  return {
    ts,
    day: ts.slice(0, 10),
    tool: "gemini",
    provider: "google",
    model: message.model || "unknown",
    sessionId,
    input,
    output,
    cacheWrite: 0,
    cacheRead,
    webSearch: 0,
    webFetch: 0,
  };
}

export function loadGemini(roots = geminiRoots()): Rec[] {
  const files: string[] = [];
  for (const root of roots) walk(root, (name) => name.endsWith(".jsonl"), files);
  const records: Rec[] = [];

  for (const file of files) {
    let sessionId = basename(file, ".jsonl");
    const messages = new Map<string, GeminiMessage>();
    const order: string[] = [];
    const replaceMessages = (next: GeminiMessage[]): void => {
      messages.clear();
      order.length = 0;
      for (const message of next) {
        if (!message.id) continue;
        if (!messages.has(message.id)) order.push(message.id);
        messages.set(message.id, message);
      }
    };

    eachLine(file, TRANSCRIPT_LIMITS, (line) => {
      if (!line.trim()) return;
      let raw: GeminiRecord & GeminiMessage;
      try {
        raw = JSON.parse(line) as GeminiRecord & GeminiMessage;
      } catch {
        return;
      }

      if (typeof raw.sessionId === "string") sessionId = raw.sessionId;
      if (Array.isArray(raw.messages)) replaceMessages(raw.messages);
      if (raw.$set) {
        if (typeof raw.$set.sessionId === "string") sessionId = raw.$set.sessionId;
        if (Array.isArray(raw.$set.messages)) replaceMessages(raw.$set.messages);
        return;
      }
      if (typeof raw.$rewindTo === "string") {
        const index = order.indexOf(raw.$rewindTo);
        const removed = index >= 0 ? order.splice(index) : order.splice(0);
        for (const id of removed) messages.delete(id);
        return;
      }
      if (!raw.id) return;
      if (!messages.has(raw.id)) order.push(raw.id);
      messages.set(raw.id, raw);
    });

    for (const id of order) {
      const rec = geminiRec(messages.get(id)!, sessionId);
      if (rec) records.push(rec);
    }
  }

  return records;
}

/* ------------------------------ registry ------------------------------ */
export interface Source {
  tool: Rec["tool"];
  label: string;
  load: () => Rec[] | Promise<Rec[]>;
}
export const SOURCES: Source[] = [
  { tool: "claude", label: "Claude Code", load: loadClaude },
  { tool: "codex", label: "Codex", load: loadCodex },
  { tool: "opencode", label: "OpenCode", load: loadOpenCode },
  { tool: "gemini", label: "Gemini CLI", load: loadGemini },
];

// Read every supported CLI. Sources with no data simply contribute nothing.
export async function collectAll(): Promise<Rec[]> {
  const all: Rec[] = [];
  for (const s of SOURCES) {
    try {
      all.push(...await s.load());
    } catch {
      /* a broken source never breaks the others */
    }
  }
  return all;
}
