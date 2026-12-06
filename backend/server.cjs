#!/usr/bin/env node
"use strict";

// Tauri sidecar entry point.
//
// The original Electron main process used to own these IPC handlers. Tauri owns the
// window + native dialogs now, and this process keeps the existing RAG engine
// (llama.cpp, ONNX embeddings, sql.js, scrapers) as a normal Node child.
//
// Protocol: newline-delimited JSON on stdin/stdout.
//   request : {"id":1,"method":"rag:get-status","params":{}}
//   response: {"__expozi":1,"id":1,"result":...}
//   event   : {"__expozi":1,"event":"token","data":{...}}
// Console output goes to stderr so it can never corrupt the protocol.

const path = require("path");
const readline = require("readline");
const rag = require("./rag/index.cjs");
const { ragDirsFromBase } = require("./rag/paths.cjs");
const readers = require("./rag/readers.cjs");
const { setKey, deleteKey } = require("./rag/keys.cjs");
const { exportReportToPath } = require("./export.cjs");

const RAG_BASE =
  process.env.EXPOZI_RAG_DIR ||
  path.join(process.env.EXPOZI_DATA_DIR || path.join(process.cwd(), ".expozi"), "rag");

const log = (...args) => process.stderr.write("[backend] " + args.join(" ") + "\n");
console.log = console.info = console.debug = console.warn = log;

const writeLine = (obj) => {
  try {
    process.stdout.write(JSON.stringify({ __expozi: 1, ...obj }) + "\n");
  } catch (e) {
    log("protocol write failed:", (e && e.message) || e);
  }
};

const EVENT_BY_CHANNEL = {
  "rag:status": "status",
  "rag:download-progress": "download-progress",
  "rag:token": "token",
  "rag:progress": "progress",
  "rag:tool": "tool",
  "rag:done": "done",
  "rag:report-step-data": "report-step-data",
};

function send(channel, data) {
  writeLine({ event: EVENT_BY_CHANNEL[channel] || channel, data });
}

let seq = 0;
const newId = () => `r${Date.now().toString(36)}${(seq++).toString(36)}`;

// The async wrappers below mirror the handlers the Electron main process
// used to expose. The renderer expects {id} back immediately plus
// token/progress/done events keyed by id.
async function startPrompt(p) {
  const id = p.id || newId();
  rag
    .runPrompt({
      messages: p.messages,
      maxTokens: p.maxTokens,
      send,
      onToken: (token) => send("rag:token", { id, token }),
    })
    .then((text) => send("rag:done", { id, text }))
    .catch((err) => send("rag:done", { id, error: String((err && err.message) || err) }));
  return { id };
}

async function startResearch(p) {
  const id = p.id || newId();
  const trace = { n: 0 };
  rag
    .runResearch({
      query: p.query,
      mode: p.mode,
      maxTokens: p.maxTokens,
      template: p.template,
      depth: p.depth,
      criteria: p.criteria,
      send,
      onStage: (stage, message) => send("rag:progress", { id, stage, message, seq: trace.n++ }),
      onToken: (token) => send("rag:token", { id, token }),
      onTool: (event) => send("rag:tool", { id, event: { ...event, seq: trace.n++ } }),
    })
    .then((result) =>
      send("rag:done", {
        id,
        text: result.answer,
        sources: result.sources,
        sessionId: result.sessionId || null,
        stepData: result.stepData || null,
      }),
    )
    .catch((err) => send("rag:done", { id, error: String((err && err.message) || err) }));
  return { id };
}

async function startFollowUp(p) {
  const id = p.id || newId();
  const trace = { n: 1 };
  rag
    .runAgentFollowUp({
      sessionId: p.sessionId,
      query: p.query,
      maxTokens: p.maxTokens,
      send,
      onToken: (token) => send("rag:token", { id, token }),
      onTool: (event) => send("rag:tool", { id, event: { ...event, seq: trace.n++ } }),
    })
    .then((result) =>
      send("rag:done", {
        id,
        text: result.answer,
        sources: result.sources || [],
        sessionId: result.sessionId,
      }),
    )
    .catch((err) => send("rag:done", { id, error: String((err && err.message) || err) }));
  return { id };
}

async function startReportQA(p) {
  const id = p.id || newId();
  rag
    .runReportQA({
      sessionId: p.sessionId,
      query: p.query,
      followUpQuery: p.followUpQuery,
      extractionMatrix: p.extractionMatrix,
      reportText: p.reportText,
      onToken: (token) => send("rag:token", { id, token }),
    })
    .then((answer) => send("rag:done", { id, text: answer }))
    .catch((err) => send("rag:done", { id, error: String((err && err.message) || err) }));
  return { id };
}

const methods = {
  "rag:get-status": () => rag.getStatus(),
  "rag:get-paths": () => ragDirsFromBase(RAG_BASE),
  "rag:download-model": (p) => {
    rag.startDownload(send, p.which || "chat").catch((e) => log("download failed:", e));
    return { started: true };
  },
  "rag:cancel-download": () => {
    rag.cancelDl();
    return { stopped: true };
  },
  "rag:import-model": async (p) => {
    if (!p.path) return { imported: false };
    const file = await rag.importModelFile(null, p.path);
    return { imported: true, file };
  },
  "rag:load-model": async () => ({ ok: await rag.ensureLlm(send) }),
  "rag:prompt": startPrompt,
  "rag:stop-prompt": () => {
    rag.stopPrompt();
    return { stopped: true };
  },
  "rag:research": startResearch,
  "rag:stop-research": () => {
    rag.stopResearch();
    return { stopped: true };
  },
  "rag:session-memory-check": (p) => rag.checkPastSession(p.query),
  "rag:follow-up": startFollowUp,
  "rag:report-qa": startReportQA,
  "rag:report-versions": (p) => rag.getReportVersions(p.sessionId),
  "rag:report-extractions": (p) => rag.getReportExtractions(p.sessionId),
  "rag:screening-set": (p) => rag.setScreening(p),
  "rag:screening-list": (p) => rag.listScreening(p.sessionId),
  "rag:session-load": (p) => rag.loadSession(p.sessionId),
  "rag:sessions-list": (p) => rag.listSessions(p.limit),
  "rag:library-list": () => rag.libraryList(),
  "rag:library-add": (p) => rag.libraryAdd(p),
  "rag:library-remove": (p) => rag.libraryRemove(p.url),
  "rag:set-key": (p) => {
    setKey(p.provider, p.key || "");
    return { saved: true };
  },
  "rag:get-keys": () => rag.listKeys(),
  "rag:delete-key": (p) => {
    deleteKey(p.provider);
    return { deleted: true };
  },
  "rag:test-key": (p) => rag.testKeyP(p.provider, p),
  "rag:get-backend": () => rag.getBackend(),
  "rag:set-backend": (p) => rag.setBackend(p),
  "expozi:reader-status": () => readers.readerAvailability(),
  "expozi:export-report": (p) => exportReportToPath(p),
};

function respond(id, result) {
  writeLine({ id, result });
}

function respondError(id, err) {
  writeLine({ id, error: String((err && err.message) || err) });
}

async function handleLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    log("ignoring non-JSON line");
    return;
  }
  if (!msg || typeof msg.method !== "string") return;
  const id = msg.id;
  const fn = methods[msg.method];
  if (!fn) {
    if (id !== undefined) respondError(id, new Error(`unknown method: ${msg.method}`));
    return;
  }
  try {
    const result = await fn(msg.params || {});
    if (id !== undefined) respond(id, result === undefined ? null : result);
  } catch (err) {
    log(`method ${msg.method} failed:`, (err && err.message) || err);
    if (id !== undefined) respondError(id, err);
  }
}

async function main() {
  try {
    await rag.initRag(RAG_BASE);
  } catch (err) {
    writeLine({ event: "fatal", data: String((err && err.message) || err) });
    return;
  }
  writeLine({ event: "ready", data: rag.getStatus() });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (line.trim()) handleLine(line);
  });
  // If the Tauri process dies (crash, SIGKILL, dev restart), stdin closes.
  // Exit too instead of leaving an orphaned backend burning CPU.
  rl.on("close", () => {
    log("stdin closed, exiting");
    process.exit(0);
  });

  process.on("uncaughtException", (err) => log("uncaught:", (err && err.stack) || err));
  process.on("unhandledRejection", (err) => log("unhandled rejection:", (err && err.stack) || err));
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
}

main();
