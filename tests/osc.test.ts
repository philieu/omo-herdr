import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@code-yeongyu/senpi";
import omoHerdr from "../src/index.ts";
import { OscReporter, statusSequence, terminalWriter } from "../src/osc.ts";

type Handler = (event: any, context: ExtensionContext) => unknown;

function fields(sequence: string): Record<string, string> {
  assert.ok(sequence.startsWith("\x1b]7501;") && sequence.endsWith("\x1b\\"), JSON.stringify(sequence));
  return Object.fromEntries(sequence.slice(7, -2).split(":").map(field => [field.slice(0, field.indexOf("=")), field.slice(field.indexOf("=") + 1)]));
}

const decode = (value: string | undefined) => value === undefined ? undefined : Buffer.from(value, "base64").toString();

test("records name omo and carry the session title and prompt or activity as base64", () => {
  const working = fields(statusSequence({ state: "working", metadata: { title: "Fix: login ✓", activity: "Running bash" } }));
  assert.equal(working.state, "working");
  assert.equal(working.app, "omo");
  assert.equal(decode(working.title), "Fix: login ✓");
  assert.equal(decode(working.msg), "Running bash");
  const blocked = fields(statusSequence({ state: "blocked", message: "Waiting for user input", metadata: { activity: "Running bash" } }));
  assert.equal(decode(blocked.msg), "Waiting for user input");
  assert.deepEqual(fields(statusSequence({ state: "idle" })), { state: "idle", app: "omo" });
});

test("writes only changed records, clears once on close and stays closed", async () => {
  const written: string[] = [];
  const reporter = new OscReporter(data => { written.push(data); });
  reporter.report({ state: "working" });
  reporter.report({ state: "working" });
  reporter.report({ state: "idle" });
  await Promise.all([reporter.close(), reporter.close()]);
  reporter.report({ state: "working" });
  assert.deepEqual(written.map(sequence => fields(sequence).state), ["working", "idle", "clear"]);
  assert.equal(reporter.diagnostics().release.succeeded, true);
});

test("failed or impossible writes show in diagnostics and the next report retries", async () => {
  let fail = true;
  const written: string[] = [];
  const reporter = new OscReporter(data => { if (fail) throw new Error("terminal gone"); written.push(data); });
  reporter.report({ state: "working" });
  assert.equal(reporter.diagnostics().state.succeeded, false);
  fail = false;
  reporter.report({ state: "working" });
  assert.equal(written.length, 1);
  assert.equal(reporter.diagnostics().state.failures, 0);

  const detached = new OscReporter(undefined);
  detached.report({ state: "idle" });
  assert.equal(detached.diagnostics().state.failures, 1);
  await detached.close();
  assert.equal(detached.diagnostics().release.lastAttemptAt, undefined);
});

test("borrows the live TUI terminal through a removed widget", () => {
  const writes: string[] = [];
  let renderer = "main";
  const tui = { get terminal() { const current = renderer; return { write: (data: string) => { writes.push(`${current}:${data}`); } }; } };
  const calls: Array<{ key: string; set: boolean }> = [];
  const ui = { setWidget: (key: string, content: unknown) => {
    calls.push({ key, set: content !== undefined });
    if (typeof content === "function") assert.deepEqual(content(tui).render(80), []);
  } } as unknown as ExtensionUIContext;
  const write = terminalWriter(ui);
  assert.ok(write);
  renderer = "alt";
  write("x");
  assert.deepEqual(writes, ["alt:x"]);
  assert.deepEqual(calls.map(call => call.set), [true, false]);
  assert.equal(new Set(calls.map(call => call.key)).size, 1);
  assert.equal(terminalWriter({ setWidget: () => {} } as unknown as ExtensionUIContext), undefined);
});

test("extension reports the lifecycle to a Herdr app terminal without TUI-only features", async () => {
  const original = { ...process.env };
  Object.assign(process.env, { HC_TERMINAL_ID: "t3", TERM_PROGRAM: "ghostty" });
  delete process.env.OMO_HERDR_METADATA;
  delete process.env.OMO_HERDR_OWNER_PID;
  const written: string[] = [];
  const tools: string[] = [];
  const subscriptions: string[] = [];
  const handlers = new Map<string, Handler>();
  const tui = { terminal: { write: (data: string) => { written.push(data); } } };
  const ctx = {
    mode: "tui", hasUI: true, isIdle: () => true, hasPendingMessages: () => false, getContextUsage: () => undefined,
    ui: { setWidget: (_key: string, content: unknown) => { if (typeof content === "function") content(tui); } },
    sessionManager: { getSessionId: () => "app", getSessionFile: () => undefined, getSessionName: () => "Ship it" },
  } as unknown as ExtensionContext;
  const emit = async (name: string, event: object = {}) => { await handlers.get(name)?.(event, ctx); };
  try {
    omoHerdr({
      registerCommand: () => {}, registerTool: (tool: { name: string }) => { tools.push(tool.name); },
      events: { on: (name: string) => { subscriptions.push(name); return () => {}; } },
      on: (name: string, handler: Handler) => handlers.set(name, handler),
    } as unknown as ExtensionAPI);
    await emit("session_start");
    await emit("agent_start");
    await emit("tool_execution_start", { toolCallId: "1", toolName: "bash" });
    await emit("ui_prompt_start", { kind: "confirm", title: "secret must not leak" });
    await emit("ui_prompt_end", { kind: "confirm", title: "secret must not leak" });
    await emit("tool_execution_end", { toolCallId: "1" });
    await emit("agent_settled");
    await emit("session_shutdown", { reason: "quit" });
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  }
  const records = written.map(fields);
  assert.deepEqual(records.map(record => record.state), ["idle", "working", "working", "blocked", "working", "working", "idle", "clear"]);
  assert.deepEqual(records.map(record => decode(record.msg)),
    [undefined, undefined, "Running bash", "Waiting for user input", "Running bash", undefined, undefined, undefined]);
  assert.ok(records.slice(0, -1).every(record => record.app === "omo" && decode(record.title) === "Ship it"));
  assert.ok(!written.join("").includes(Buffer.from("secret must not leak").toString("base64")));
  assert.deepEqual(tools, []);
  assert.deepEqual(subscriptions, []);
});
