// Tauri replacement for the original Electron preload bridge.
//
// Keeps the exact `window.expozi` surface the renderer already uses, so the
// React app does not need to know which desktop shell it is running under.
// The Node RAG engine lives in a sidecar; Rust exposes one command per IPC
// channel and re-emits sidecar events on "expozi-backend-event".

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { downloadDir, join } from "@tauri-apps/api/path";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";

type Handler = (data: any) => void;

const handlers = new Map<string, Set<Handler>>();
let eventBridgeStarted = false;
const unlisteners: UnlistenFn[] = [];

function ensureEventBridge() {
  if (eventBridgeStarted) return;
  eventBridgeStarted = true;
  listen<{ event: string; data: unknown }>("expozi-backend-event", (event) => {
    const { event: name, data } = event.payload;
    handlers.get(name)?.forEach((fn) => fn(data));
  })
    .then((unlisten) => unlisteners.push(unlisten))
    .catch(() => {
      eventBridgeStarted = false;
    });
}

function on(name: string, cb: Handler) {
  ensureEventBridge();
  let set = handlers.get(name);
  if (!set) {
    set = new Set();
    handlers.set(name, set);
  }
  set.add(cb);
  return () => {
    set!.delete(cb);
  };
}

// "rag:get-status" -> "rag_get_status" (matches the generated Rust command).
function call<T = any>(method: string, payload?: unknown): Promise<T> {
  const command = method.replace(/[^a-zA-Z0-9]+/g, "_").toLowerCase();
  return invoke<T>(command, { payload: payload ?? null });
}

function formatExt(format?: string) {
  if (format === "pdf") return "pdf";
  if (format === "docx") return "docx";
  if (format === "txt") return "txt";
  if (format === "csv") return "csv";
  return "md";
}

function slugify(value?: string) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

async function exportReport(payload: any) {
  const ext = formatExt(payload?.format);
  const name = (payload?.suggestedName || `expozi-${slugify(payload?.title) || "report"}`) + "." + ext;
  let defaultPath = name;
  try {
    defaultPath = await join(await downloadDir(), name);
  } catch {
    /* path API unavailable: fall back to a bare filename */
  }
  const outPath = await saveDialog({
    title: "Export",
    defaultPath,
    filters: [
      { name: "PDF document", extensions: ["pdf"] },
      { name: "Word document (.docx)", extensions: ["docx"] },
      { name: "Text document (.txt)", extensions: ["txt"] },
      { name: "Markdown document (.md)", extensions: ["md"] },
      { name: "CSV spreadsheet (.csv)", extensions: ["csv"] },
    ],
  });
  if (!outPath) return { saved: false };
  return call("expozi:export-report", { ...payload, outPath });
}

async function importModel() {
  const file = await openDialog({
    title: "Choose a GGUF model file",
    multiple: false,
    directory: false,
    filters: [{ name: "GGUF models", extensions: ["gguf"] }],
  });
  if (!file || Array.isArray(file)) return { imported: false };
  return call("rag:import-model", { path: file });
}

async function openModelsFolder() {
  const paths = await call<{ models: string }>("rag:get-paths");
  await openPath(paths.models);
  return { opened: true };
}

function detectPlatform() {
  const ua = navigator.userAgent;
  if (ua.includes("Windows")) return "win32";
  if (ua.includes("Mac OS")) return "darwin";
  return "linux";
}

const rag = {
  getStatus: () => call("rag:get-status"),
  downloadModel: (which?: string) => call("rag:download-model", { which: which || "chat" }),
  cancelDownload: () => call("rag:cancel-download"),
  openModelsFolder,
  importModel,
  loadModel: () => call("rag:load-model"),
  prompt: (messages: unknown[], maxTokens: number) => call("rag:prompt", { messages, maxTokens }),
  stopPrompt: () => call("rag:stop-prompt"),
  research: (query: string, mode: string, maxTokens: number, opts?: Record<string, unknown>) =>
    call("rag:research", { query, mode, maxTokens, ...(opts || {}) }),
  stopResearch: () => call("rag:stop-research"),
  checkPastSession: (query: string) => call("rag:session-memory-check", { query }),
  followUp: (sessionId: string, query: string, maxTokens: number) =>
    call("rag:follow-up", { sessionId, query, maxTokens }),
  reportQA: (
    sessionId: string,
    query: string,
    followUpQuery: string,
    extractionMatrix?: unknown,
    reportText?: string,
  ) => call("rag:report-qa", { sessionId, query, followUpQuery, extractionMatrix, reportText }),
  getReportVersions: (sessionId: string) => call("rag:report-versions", { sessionId }),
  getReportExtractions: (sessionId: string) => call("rag:report-extractions", { sessionId }),
  setScreening: (sessionId: string, url: string, decision: string | null, note: string | null) =>
    call("rag:screening-set", { sessionId, url, decision, note }),
  listScreening: (sessionId: string) => call("rag:screening-list", { sessionId }),
  loadSession: (sessionId: string) => call("rag:session-load", { sessionId }),
  listSessions: (limit?: number) => call("rag:sessions-list", { limit }),
  libraryList: () => call("rag:library-list"),
  libraryAdd: (paper: unknown) => call("rag:library-add", paper),
  libraryRemove: (url: string) => call("rag:library-remove", { url }),
  onToken: (cb: Handler) => on("token", cb),
  onDone: (cb: Handler) => on("done", cb),
  onStatus: (cb: Handler) => on("status", cb),
  onProgress: (cb: Handler) => on("progress", cb),
  onDownloadProgress: (cb: Handler) => on("download-progress", cb),
  onTool: (cb: Handler) => on("tool", cb),
  onReportStepData: (cb: Handler) => on("report-step-data", cb),
  setKey: (provider: string, key: string) => call("rag:set-key", { provider, key }),
  getKeys: () => call("rag:get-keys"),
  deleteKey: (provider: string) => call("rag:delete-key", { provider }),
  testKey: (provider: string, opts?: Record<string, unknown>) =>
    call("rag:test-key", { provider, ...(opts || {}) }),
  getBackend: () => call("rag:get-backend"),
  setBackend: (cfg: Record<string, unknown>) => call("rag:set-backend", cfg),
};

if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
  window.expozi = {
    platform: detectPlatform(),
    version: "0.1.0",
    openDevTools: () => {
      invoke("expozi_open_devtools").catch(() => {});
    },
    exportReport,
    readerStatus: () => call("expozi:reader-status"),
    rag,
  } as NonNullable<Window["expozi"]>;
}

export {};
