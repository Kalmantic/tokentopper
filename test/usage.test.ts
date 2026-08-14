import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { clearUsageNotices, loadClaude, loadCodex, loadGemini, loadOpenCode, usageNotices } from "../src/usage";

// node:sqlite only exists unflagged from Node 22.13. On older supported runtimes
// the SQLite fixture cannot be built, so those cases assert the documented
// degradation instead of being silently dropped.
const sqlite = await import("node:sqlite").then(
  (m) => m.DatabaseSync as unknown as new (path: string) => {
    exec: (sql: string) => void;
    prepare: (sql: string) => { run: (...params: string[]) => void };
    close: () => void;
  },
  () => null,
);

function fixtureDir(name: string): string {
  return mkdtempSync(join(tmpdir(), `tokentopper-${name}-`));
}

test("Claude reader extracts usage and deduplicates message IDs", () => {
  const root = fixtureDir("claude");
  try {
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });
    const record = {
      type: "assistant",
      timestamp: "2026-07-01T10:00:00.000Z",
      sessionId: "claude-session",
      message: {
        id: "message-1",
        model: "claude-sonnet-4",
        usage: {
          input_tokens: 100,
          output_tokens: 25,
          cache_creation_input_tokens: 30,
          cache_read_input_tokens: 40,
          server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
        },
      },
    };
    // The same message id appears three times: an early streaming partial, the
    // full line with client-side WebSearch/WebFetch tool_use blocks, then a
    // stale copy walked last. The reader must keep the max per counter and
    // count client-side web tools, not just server_tool_use.
    const complete = {
      ...record,
      message: {
        ...record.message,
        content: [
          { type: "text", text: "" },
          { type: "tool_use", name: "WebSearch" },
          { type: "tool_use", name: "WebFetch" },
        ],
        usage: { ...record.message.usage, output_tokens: 40 },
      },
    };
    const stale = {
      ...record,
      message: { ...record.message, usage: { ...record.message.usage, output_tokens: 10 } },
    };
    writeFileSync(
      join(project, "session.jsonl"),
      `${JSON.stringify(record)}\nnot-json\n${JSON.stringify(complete)}\n${JSON.stringify(stale)}\n`,
    );

    assert.deepEqual(loadClaude([root]), [
      {
        ts: "2026-07-01T10:00:00.000Z",
        day: "2026-07-01",
        tool: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4",
        sessionId: "claude-session",
        input: 100,
        output: 40,
        cacheWrite: 30,
        cacheRead: 40,
        webSearch: 3,
        webFetch: 2,
      },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex reader handles last usage, cumulative deltas, caching, and deduplication", () => {
  const root = fixtureDir("codex");
  try {
    const file = join(root, "rollout-2026-07-02T11-22-33-session.jsonl");
    const first = {
      type: "event_msg",
      timestamp: "2026-07-02T11:22:34.000Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 40,
            output_tokens: 10,
            reasoning_output_tokens: 2,
            total_tokens: 112,
          },
          total_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 40,
            output_tokens: 10,
            reasoning_output_tokens: 2,
            total_tokens: 112,
          },
        },
      },
    };
    const second = {
      type: "event_msg",
      timestamp: "2026-07-02T11:23:00.000Z",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 150,
            cached_input_tokens: 60,
            output_tokens: 15,
            reasoning_output_tokens: 3,
            total_tokens: 168,
          },
        },
      },
    };
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "session_meta", payload: { model: "gpt-5.3-codex" } }),
        JSON.stringify(first),
        JSON.stringify(first),
        JSON.stringify(second),
      ].join("\n"),
    );

    const records = loadCodex([root]);
    assert.equal(records.length, 2);
    assert.deepEqual(
      records.map(({ input, output, cacheRead, model }) => ({ input, output, cacheRead, model })),
      [
        { input: 60, output: 12, cacheRead: 40, model: "gpt-5.3-codex" },
        { input: 30, output: 6, cacheRead: 20, model: "gpt-5.3-codex" },
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Rollouts of resumed sessions reach gigabytes and hold single history lines of
// tens of megabytes. Reading one whole file into a string throws
// ERR_STRING_TOO_LONG past 512 MB and exhausts the heap long before that, so the
// reader streams instead. A line several read buffers wide covers the chunk and
// remainder handling that streaming introduces.
test("Codex reader streams past lines larger than the read buffer", () => {
  const root = fixtureDir("codex-large");
  try {
    const count = (ts: string, tokens: number) => JSON.stringify({
      type: "event_msg",
      timestamp: ts,
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: tokens, output_tokens: 1, total_tokens: tokens + 1 } },
      },
    });
    const huge = JSON.stringify({
      type: "response_item",
      timestamp: "2026-07-05T09:00:30.000Z",
      payload: { type: "message", text: "x".repeat(4 << 20) },
    });
    writeFileSync(
      join(root, "rollout-2026-07-05T09-00-00-huge.jsonl"),
      [
        count("2026-07-05T09:00:00.000Z", 100),
        huge,
        count("2026-07-05T09:01:00.000Z", 200),
      ].join("\n") + "\n",
    );

    const records = loadCodex([root]);
    assert.deepEqual(records.map((r) => r.input), [100, 200]);
    assert.deepEqual(usageNotices(), []);
  } finally {
    clearUsageNotices();
    rmSync(root, { recursive: true, force: true });
  }
});

// A forked rollout opens by replaying its parent's history in one burst, all of
// it stamped with the fork time. The burst can straddle a second boundary, so
// the replay is identified by the near-zero gaps between events, not by a shared
// timestamp prefix.
test("Codex reader skips replayed parent history across a second boundary", () => {
  const root = fixtureDir("codex-fork");
  try {
    const count = (ts: string, tokens: number) => JSON.stringify({
      type: "event_msg",
      timestamp: ts,
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: tokens, output_tokens: 1, total_tokens: tokens + 1 },
          total_token_usage: { input_tokens: tokens, output_tokens: 1, total_tokens: tokens + 1 },
        },
      },
    });
    writeFileSync(
      join(root, "rollout-2026-07-06T08-00-00-child.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-07-06T08:00:22.999Z",
          payload: { session_id: "child", forked_from_id: "parent", model: "gpt-5.3-codex" },
        }),
        count("2026-07-06T08:00:22.999Z", 500),
        count("2026-07-06T08:00:23.000Z", 600),
        count("2026-07-06T08:00:23.400Z", 700),
        // First live turn: seconds later, so the replay run ends here.
        count("2026-07-06T08:00:41.000Z", 11),
        count("2026-07-06T08:00:59.000Z", 22),
      ].join("\n") + "\n",
    );

    assert.deepEqual(loadCodex([root]).map((r) => r.input), [11, 22]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A spawned session whose parent had no turns of its own has nothing to replay,
// so its first usage event is real work and must be counted.
test("Codex reader counts the first turn of a spawned session with no replay", () => {
  const root = fixtureDir("codex-spawn");
  try {
    writeFileSync(
      join(root, "rollout-2026-07-09T05-00-00-spawned.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-07-09T05:00:00.000Z",
          payload: { session_id: "spawned", forked_from_id: "parent", model: "gpt-5.3-codex" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-07-09T05:00:12.000Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 300, output_tokens: 9, total_tokens: 309 },
              total_token_usage: { input_tokens: 300, output_tokens: 9, total_tokens: 309 },
            },
          },
        }),
      ].join("\n") + "\n",
    );

    assert.deepEqual(loadCodex([root]).map((r) => r.input), [300]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex reader records the turn model and web tool calls", () => {
  const root = fixtureDir("codex-tools");
  try {
    writeFileSync(
      join(root, "rollout-2026-07-07T07-00-00-tools.jsonl"),
      [
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-07-07T07:00:01.000Z",
          payload: { type: "message", text: 'the user asked about "model": "gpt-4o" yesterday' },
        }),
        JSON.stringify({
          type: "turn_context",
          timestamp: "2026-07-07T07:00:02.000Z",
          payload: { model: "gpt-5.6-sol" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-07-07T07:00:03.000Z",
          payload: { type: "web_search_end", action: { type: "search" } },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-07-07T07:00:04.000Z",
          payload: { type: "web_search_end", action: { type: "open_page" } },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-07-07T07:00:05.000Z",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-07-07T07:00:30.000Z",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24 } },
          },
        }),
      ].join("\n") + "\n",
    );

    assert.deepEqual(
      loadCodex([root]).map(({ model, input, webSearch, webFetch }) => ({ model, input, webSearch, webFetch })),
      [
        { model: "gpt-5.6-sol", input: 10, webSearch: 1, webFetch: 1 },
        { model: "gpt-5.6-sol", input: 20, webSearch: 0, webFetch: 0 },
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex reader deduplicates per file, not across sessions", () => {
  const root = fixtureDir("codex-sessions");
  try {
    const turn = JSON.stringify({
      type: "event_msg",
      timestamp: "2026-07-08T06:00:00.000Z",
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: 40, output_tokens: 5, total_tokens: 45 } },
      },
    });
    // Sibling sub-agents can report the same usage at the same instant; only a
    // repeat inside one rollout is a duplicate record. The session is named for
    // the rollout's thread id, not the timestamp prefix every file shares.
    writeFileSync(join(root, "rollout-2026-07-08T06-00-00-thread-a.jsonl"), [turn, turn].join("\n") + "\n");
    writeFileSync(join(root, "rollout-2026-07-08T06-00-00-thread-b.jsonl"), turn + "\n");

    const records = loadCodex([root]);
    assert.deepEqual(records.map((r) => r.sessionId), ["thread-a", "thread-b"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A file the reader cannot open would otherwise lower every total silently.
// Windows chmod only toggles the read-only flag and root ignores the mode
// outright, so neither can produce an unreadable file to test with.
const unreadableSkip = process.platform === "win32"
  ? "chmod cannot revoke read access on Windows"
  : process.getuid?.() === 0
    ? "root bypasses file permissions"
    : false;

test("readers report unreadable transcripts instead of understating totals", { skip: unreadableSkip }, () => {
  const root = fixtureDir("claude-unreadable");
  try {
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });
    const file = join(project, "session.jsonl");
    writeFileSync(file, "{}\n");
    chmodSync(file, 0o000);

    assert.deepEqual(loadClaude([root]), []);
    assert.match(usageNotices().join(" "), /could not be read/);
  } finally {
    clearUsageNotices();
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenCode reader combines JSON and SQLite with database records winning", { skip: sqlite ? false : "node:sqlite unavailable before Node 22.13" }, async () => {
  const root = fixtureDir("opencode");
  try {
    const messageDir = join(root, "storage", "message", "session-1");
    mkdirSync(messageDir, { recursive: true });
    writeFileSync(join(messageDir, "message-1.json"), JSON.stringify({
      id: "message-1",
      sessionID: "session-json",
      role: "assistant",
      providerID: "anthropic",
      modelID: "claude-sonnet-4",
      time: { created: 1782986400000 },
      tokens: { input: 10, output: 4, cache: { read: 2, write: 1 }, total: 17 },
      cost: 0.01,
    }));
    writeFileSync(join(messageDir, "message-2.json"), JSON.stringify({
      id: "message-2",
      sessionID: "session-json",
      role: "assistant",
      providerID: "openai",
      modelID: "gpt-5",
      time: { created: 1782986460000 },
      tokens: { input: 7, output: 3, total: 12 },
    }));

    const db = new sqlite!(join(root, "opencode.db"));
    db.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT NOT NULL)");
    db.prepare("INSERT INTO message (id,session_id,data) VALUES (?,?,?)").run(
      "message-1",
      "session-db",
      JSON.stringify({
        id: "message-1",
        role: "assistant",
        providerID: "openai",
        modelID: "gpt-5-codex",
        time: { created: 1782986520000 },
        tokens: { input: 20, output: 5, cache: { read: 3, write: 2 }, total: 30 },
        cost: 0.25,
      }),
    );
    db.close();

    const records = (await loadOpenCode([root])).sort((a, b) => a.model.localeCompare(b.model));
    assert.equal(records.length, 2);
    assert.deepEqual(records.map(({ model, sessionId, input, output, cacheRead, cacheWrite, costUSD }) => ({
      model, sessionId, input, output, cacheRead, cacheWrite, costUSD,
    })), [
      { model: "gpt-5", sessionId: "session-json", input: 7, output: 5, cacheRead: 0, cacheWrite: 0, costUSD: undefined },
      { model: "gpt-5-codex", sessionId: "session-db", input: 20, output: 5, cacheRead: 3, cacheWrite: 2, costUSD: 0.25 },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenCode raises a notice instead of silently understating unreadable databases", async () => {
  const root = fixtureDir("opencode-notice");
  clearUsageNotices();
  try {
    // Unreadable on every runtime: either no driver at all, or a driver that
    // rejects the file. Both must surface rather than count as zero.
    writeFileSync(join(root, "opencode.db"), "not a sqlite database");
    assert.deepEqual(await loadOpenCode([root]), []);
    const notices = usageNotices();
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /OpenCode totals may be understated/);
  } finally {
    clearUsageNotices();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Gemini reader follows message updates, token semantics, and rewinds", () => {
  const root = fixtureDir("gemini");
  try {
    const chats = join(root, "project-hash", "chats");
    mkdirSync(chats, { recursive: true });
    const message = {
      id: "gemini-message-1",
      timestamp: "2026-07-03T12:00:00.000Z",
      type: "gemini",
      model: "gemini-2.5-pro",
      content: "private response content",
      tokens: {
        input: 100,
        output: 20,
        cached: 40,
        thoughts: 10,
        tool: 5,
        total: 135,
      },
    };
    writeFileSync(join(chats, "session-2026-07-03T12-00-gemini.jsonl"), [
      JSON.stringify({
        sessionId: "gemini-session",
        projectHash: "project-hash",
        startTime: "2026-07-03T12:00:00.000Z",
        lastUpdated: "2026-07-03T12:01:00.000Z",
      }),
      JSON.stringify({ ...message, tokens: null }),
      JSON.stringify(message),
      JSON.stringify({
        id: "gemini-message-rewound",
        timestamp: "2026-07-03T12:01:00.000Z",
        type: "gemini",
        model: "gemini-2.5-flash",
        tokens: { input: 5, output: 2, cached: 0, total: 7 },
      }),
      JSON.stringify({ $rewindTo: "gemini-message-rewound" }),
      "not-json",
    ].join("\n") + "\n");

    assert.deepEqual(loadGemini([root]), [
      {
        ts: "2026-07-03T12:00:00.000Z",
        day: "2026-07-03",
        tool: "gemini",
        provider: "google",
        model: "gemini-2.5-pro",
        sessionId: "gemini-session",
        input: 65,
        output: 30,
        cacheWrite: 0,
        cacheRead: 40,
        webSearch: 0,
        webFetch: 0,
      },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Gemini reader restores checkpoint message sets", () => {
  const root = fixtureDir("gemini-checkpoint");
  try {
    const chats = join(root, "project-hash", "chats");
    mkdirSync(chats, { recursive: true });
    writeFileSync(join(chats, "session-checkpoint.jsonl"), [
      JSON.stringify({ sessionId: "original-session" }),
      JSON.stringify({
        id: "discarded-message",
        timestamp: "2026-07-04T11:59:00.000Z",
        type: "gemini",
        model: "gemini-2.5-flash",
        tokens: { input: 2, output: 1, total: 3 },
      }),
      JSON.stringify({
        $set: {
          sessionId: "restored-session",
          messages: [{
            id: "restored-message",
            timestamp: "2026-07-04T12:00:00.000Z",
            type: "gemini",
            model: "gemini-2.5-flash",
            tokens: { input: 30, output: 8, cached: 10, total: 38 },
          }],
        },
      }),
    ].join("\n") + "\n");

    assert.deepEqual(loadGemini([root]), [{
      ts: "2026-07-04T12:00:00.000Z",
      day: "2026-07-04",
      tool: "gemini",
      provider: "google",
      model: "gemini-2.5-flash",
      sessionId: "restored-session",
      input: 20,
      output: 8,
      cacheWrite: 0,
      cacheRead: 10,
      webSearch: 0,
      webFetch: 0,
    }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
