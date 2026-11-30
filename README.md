<div align="center">
  <h1>OpenElicit</h1>
  <p>Open-source AI research assistant for students and researchers — runs locally on your machine.</p>

  ![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri)
  ![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript)
  ![Rust](https://img.shields.io/badge/Rust-stable-000000?logo=rust)
  ![License](https://img.shields.io/badge/license-MIT-green)
</div>

<img width="1898" height="985" alt="Expozi research workspace" src="https://github.com/user-attachments/assets/71de8035-b11b-4edd-a8f0-eecbcf49d053" />
<img width="1900" height="977" alt="Expozi report view" src="https://github.com/user-attachments/assets/461094d7-4d29-44ec-8911-a5131f8b1a47" />

---

## What is OpenElicit?

OpenElicit is a desktop research assistant inspired by [Elicit](https://elicit.com). It takes a research question and returns a synthesized, cited answer drawn from real academic sources — entirely on your machine, no subscriptions, no data sent to the cloud.

This repository is the **Tauri v2 port** of the original Electron desktop app. The React UI and the Node research engine are reused; Tauri now owns the window, native dialogs, file opener and application lifecycle.

## Architecture

```
React renderer (Vite)
        │  window.expozi bridge (src/tauri-bridge.ts)
        ▼
Rust shell (src-tauri)
        │  Tauri commands + events
        ▼
Node sidecar (backend/server.cjs)
        │  newline-delimited JSON over stdio
        ▼
RAG engine (llama.cpp, Transformers.js/ONNX, sql.js, scrapers)
```

- **Rust** — window lifecycle, sidecar process, native save/open dialogs, single-instance handling and the file opener.
- **Node sidecar** — the unchanged RAG engine and export writers. It talks to Rust with one JSON request per line on stdin and replies/events on stdout; logs go to stderr.
- **Renderer** — the existing React app. `src/tauri-bridge.ts` implements the same `window.expozi` API that the Electron preload script exposed, so no component needs to know which shell it runs under.
- **Data** — the Electron data directory name (`expozi`) is reused, so existing models, sessions and API keys are picked up automatically:
  - `%APPDATA%\expozi` on Windows
  - `~/Library/Application Support/expozi` on macOS
  - `~/.config/expozi` on Linux

## How it works

Your question
↓
Query Expansion — LLM generates 4 sub-queries
↓
Multi-Source Search — Semantic Scholar · arXiv · PubMed · OpenAlex (parallel)
↓
Content Fetch — Jina Reader · curl-impersonate
↓
Chunk + Embed — multilingual embedding model via Transformers.js
↓
Hybrid Search — BM25 + vector search fused with RRF
↓
Rerank — LLM scores top passages
↓
Synthesize — Streamed answer with [1][2] citations

## Modes

| Mode | Output |
|------|--------|
| **Research Agent** | Streamed answer with citations |
| **Report** | Full structured document (Abstract · Findings · Conclusion · References) |
| **Systematic Review** | Sortable paper table with Include/Exclude screening |

## Features

- Fully local — LLM and embeddings run on your machine
- PDF reading and drag-and-drop upload
- Structured extraction (methodology, sample size, findings, limitations)
- Session history and projects
- Library to save papers permanently
- Export to PDF, Word, CSV, Markdown and plain text

## Requirements

- Node.js 20+ and npm
- Rust stable (`rustup`) and the [Tauri v2 system dependencies](https://v2.tauri.app/start/prerequisites/)
  - Linux: `webkit2gtk-4.1`, `libappindicator`, `librsvg`, plus GStreamer base/good/bad
  - Windows: WebView2 (installed by the installer) and the MSVC build tools
  - macOS: Xcode Command Line Tools
- A GGUF chat model (the app can also download one from the UI)
- Chrome/Edge is optional; PDF export falls back to a built-in renderer when no browser is available

## Getting Started

```bash
npm install
npm run tauri dev
```

The first run downloads a pinned Node 22 runtime into `src-tauri/binaries/` (and the build-time runtime is staged in `.tauri-runtime/`). Neither directory is committed.

### Production build

```bash
npm run build:tauri
```

This runs `scripts/prepare-tauri.mjs`, which installs production-only Node dependencies, prunes binaries for the target platform, downloads the matching Node runtime, and stages `backend/` + `node_modules/` as Tauri resources. The resulting installers are under `src-tauri/target/release/bundle/`.

Useful variants:

```bash
# Linux
npm run build:tauri -- --bundles deb,appimage

# Windows (run on Windows / CI with MSVC)
npm run build:tauri -- --bundles nsis

# Explicit target for a cross build (Rust target must be installed)
npm run build:tauri -- --target x86_64-pc-windows-msvc
```

The portable alternative to the old electron-builder portable target is the self-contained executable plus its resources directory; zip the contents of `src-tauri/target/release/` after a build (WebView2 must be present on the machine, as with any Tauri Windows app).

### Models

GGUF models live in the app data directory under `rag/models/` and are auto-detected. The Settings screen can download or import a model. Embeddings download automatically on first use (~274 MB) into `rag/models/onnx/`.

Recommended chat models:

| Model | Size | Speed |
|-------|------|-------|
| `llama-3.2-3b.Q4_K_M.gguf` | ~2 GB | CPU: acceptable |
| `qwen2.5-7b.Q4_K_M.gguf` | ~4 GB | GPU: fast |

## PDF export

The preferred path is headless Chrome/Chromium/Edge, which reproduces the styled HTML report. If no browser is installed, `backend/export.cjs` renders an A4 PDF with PDFKit and the bundled Noto Sans fonts, so export still works offline. Set `EXPOZI_CHROMIUM=/path/to/chrome` to pin a specific browser.

## Academic Sources

| Source | Coverage |
|--------|----------|
| Semantic Scholar | 200M+ papers |
| arXiv | Preprints |
| PubMed | Medicine & biology |
| OpenAlex | 320M+ works |

## Stack

Tauri v2 · Rust · TypeScript · React · Vite · node-llama-cpp · Transformers.js · sql.js · PDFKit

## License

MIT
