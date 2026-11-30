// Report export — Markdown, Word, CSV, text and PDF.
//
// The PDF is printed by headless Chromium when one is available (the same
// styled HTML the Electron build used). When no browser is installed, a
// dependency-light PDFKit renderer produces a clean A4 document instead, so
// export never fails just because Chrome/Edge is missing. The save location
// always comes from the native save dialog — nothing is written without the
// user picking a path.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inlineMd(s) {
  let t = escapeHtml(s);
  t = t.replace(/`([^`]+)`/g, "<code>$1</code>");
  t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  t = t.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');
  return t;
}

const PAGE_CSS = `
  @page { size: A4; margin: 20mm 18mm; }
  * { box-sizing: border-box; }
  body { font: 11.5pt/1.65 "Segoe UI", -apple-system, Roboto, Helvetica, Arial, sans-serif; color: #1f2937; margin: 0; }
  .meta { font-size: 8.5pt; letter-spacing: .08em; text-transform: uppercase; color: #6b7280; margin-bottom: 10pt; }
  h1 { font-size: 21pt; line-height: 1.25; margin: 0 0 6pt; color: #0f172a; }
  .sub { font-size: 9.5pt; color: #6b7280; margin-bottom: 20pt; border-bottom: 1px solid #e5e7eb; padding-bottom: 10pt; }
  h2 { font-size: 13.5pt; margin: 19pt 0 6pt; color: #0f172a; border-bottom: 1px solid #e5e7eb; padding-bottom: 3pt; }
  h3 { font-size: 11.5pt; margin: 13pt 0 4pt; color: #111827; }
  h4 { font-size: 11pt; margin: 11pt 0 4pt; color: #111827; }
  p { margin: 0 0 8pt; }
  ul, ol { margin: 0 0 10pt; padding-left: 18pt; }
  li { margin: 0 0 4pt; }
  code { font-family: Consolas, ui-monospace, monospace; font-size: 10pt; background: #f3f4f6; padding: 1pt 3pt; border-radius: 3px; }
  a { color: #0f766e; text-decoration: none; }
  hr { border: 0; border-top: 1px solid #e5e7eb; margin: 14pt 0; }
`;

// Minimal, dependency-free markdown -> HTML for report documents.
// Placeholder headings ("# Title") that small models emit are skipped — the
// document heading uses the report's real title (or the query) instead.
const GENERIC_HEADING = /^(title|report|report title|untitled|research report)$/i;

function mdToHtml(markdown, title, meta) {
  const lines = String(markdown || "").split(/\r?\n/);
  const out = [];
  let list = null;
  const closeList = () => {
    if (list) {
      out.push(`</${list}>`);
      list = null;
    }
  };
  let firstH1 = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      closeList();
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      closeList();
      const lvl = Math.min(h[1].length, 4);
      if (lvl === 1) {
        const txt = h[2].trim();
        if (GENERIC_HEADING.test(txt)) continue; // placeholder — replaced by the document heading
        // The first real H1 becomes the document heading (not repeated in the body).
        if (!firstH1) {
          firstH1 = txt;
          continue;
        }
      }
      out.push(`<h${lvl}>${inlineMd(h[2])}</h${lvl}>`);
      continue;
    }
    if (/^(---+|\*\*\*+)$/.test(line)) {
      closeList();
      out.push("<hr/>");
      continue;
    }
    const ul = line.match(/^[-*•]\s+(.*)$/);
    if (ul) {
      if (list !== "ul") {
        closeList();
        out.push("<ul>");
        list = "ul";
      }
      out.push(`<li>${inlineMd(ul[1])}</li>`);
      continue;
    }
    const ol = line.match(/^(\d+)[.)]\s+(.*)$/);
    if (ol) {
      if (list !== "ol") {
        closeList();
        out.push("<ol>");
        list = "ol";
      }
      out.push(`<li>${inlineMd(ol[2])}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${inlineMd(line)}</p>`);
  }
  closeList();

  const heading = firstH1 || title || "Research report";
  const date = new Date().toLocaleDateString(undefined, {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(heading)}</title><style>${PAGE_CSS}</style></head>
<body>
<div class="meta">${escapeHtml(meta || "Expozi · Research report")}</div>
<h1>${inlineMd(heading)}</h1>
<div class="sub">Generated ${escapeHtml(date)}</div>
${out.join("\n")}
</body></html>`;
}

function chromiumCandidates() {
  if (process.platform === "win32") {
    const roots = [
      process.env.ProgramFiles || "C:\\Program Files",
      process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
      process.env.LOCALAPPDATA || "",
    ];
    return [
      ...roots.map((r) => path.join(r, "Google\\Chrome\\Application\\chrome.exe")),
      ...roots.map((r) => path.join(r, "Microsoft\\Edge\\Application\\msedge.exe")),
    ].filter((p) => p && fs.existsSync(p));
  }
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ].filter((p) => fs.existsSync(p));
  }
  return ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge"];
}

function runProcess(cmd, args, timeout = 60000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch (e) {
      resolve({ code: -1, error: String((e && e.message) || e) });
      return;
    }
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* noop */
      }
    }, timeout);
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, error: String((e && e.message) || e) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, error: stderr });
    });
  });
}

function stripInlineMd(s) {
  return String(s || "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1 ($2)")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/(^|\s)_([^_]+)_/g, "$1$2");
}

// Fallback PDF renderer. Uses PDFKit and the bundled Noto Sans fonts so the
// exported document supports Latin, Greek, Cyrillic and Arabic text without
// depending on a browser being installed.
function writePdfWithPdfkit({ markdown, title, outPath, meta }) {
  const PDFDocument = require("pdfkit");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      bufferPages: true,
      margins: { top: 56, bottom: 56, left: 56, right: 56 },
      info: {
        Title: title || "Research report",
        Author: "Expozi",
        Creator: "Expozi",
      },
    });
    const stream = fs.createWriteStream(outPath);
    stream.on("finish", () => resolve(outPath));
    stream.on("error", reject);
    doc.on("error", reject);
    doc.pipe(stream);

    const regular = path.join(__dirname, "fonts", "NotoSans-Regular.ttf");
    const bold = path.join(__dirname, "fonts", "NotoSans-Bold.ttf");
    const hasFonts = fs.existsSync(regular) && fs.existsSync(bold);
    if (hasFonts) {
      doc.registerFont("body", regular);
      doc.registerFont("bold", bold);
    }
    const face = (weight) => (hasFonts ? weight : weight === "bold" ? "Helvetica-Bold" : "Helvetica");
    const style = (weight, size, color) =>
      doc.font(face(weight)).fontSize(size).fillColor(color || "#1f2937");
    const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const text = (value, options = {}) => {
      doc.text(stripInlineMd(value), { width, lineGap: 2, ...options });
    };

    const date = new Date().toLocaleDateString(undefined, {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
    style("body", 8.5, "#6b7280")
      .text(String(meta || "Expozi · Research report").toUpperCase(), { width, characterSpacing: 0.8 });
    doc.moveDown(0.7);
    style("bold", 21, "#0f172a").text(stripInlineMd(title || "Research report"), { width, lineGap: 1 });
    doc.moveDown(0.25);
    style("body", 9.5, "#6b7280").text(`Generated ${date}`, { width });
    doc.moveDown(0.8);
    doc.strokeColor("#e5e7eb").lineWidth(0.8).moveTo(56, doc.y).lineTo(56 + width, doc.y).stroke();
    doc.moveDown(0.8);

    let inCode = false;
    let firstH1 = null;
    for (const raw of String(markdown || "").split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("```")) {
        inCode = !inCode;
        doc.moveDown(0.25);
        continue;
      }
      if (!line) {
        if (!inCode) doc.moveDown(0.35);
        continue;
      }
      if (inCode) {
        style("body", 9, "#374151").text(raw, { width, lineGap: 1 });
        continue;
      }
      const h = line.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        const level = h[1].length;
        const value = h[2].trim();
        if (level === 1) {
          if (GENERIC_HEADING.test(value)) continue;
          if (!firstH1) {
            firstH1 = value;
            continue;
          }
        }
        const sizes = { 1: 16, 2: 13.5, 3: 11.5 };
        doc.moveDown(level === 1 ? 0.6 : 0.45);
        style("bold", sizes[level] || 11, level <= 2 ? "#0f172a" : "#111827");
        text(value);
        if (level <= 2) {
          doc.moveDown(0.2);
          doc.strokeColor("#e5e7eb").lineWidth(0.6).moveTo(56, doc.y).lineTo(56 + width, doc.y).stroke();
        }
        doc.moveDown(0.25);
        continue;
      }
      if (/^(---+|\*\*\*+)$/.test(line)) {
        doc.moveDown(0.4);
        doc.strokeColor("#e5e7eb").lineWidth(0.6).moveTo(56, doc.y).lineTo(56 + width, doc.y).stroke();
        doc.moveDown(0.5);
        continue;
      }
      const ul = line.match(/^[-*•]\s+(.*)$/);
      if (ul) {
        style("body", 10.5);
        doc.text("•  " + stripInlineMd(ul[1]), { width: width - 12, indent: 12, lineGap: 2 });
        doc.moveDown(0.15);
        continue;
      }
      const ol = line.match(/^(\d+)[.)]\s+(.*)$/);
      if (ol) {
        style("body", 10.5);
        doc.text(`${ol[1]}.  ${stripInlineMd(ol[2])}`, { width: width - 16, indent: 16, lineGap: 2 });
        doc.moveDown(0.15);
        continue;
      }
      if (/^\|.*\|$/.test(line)) {
        const cells = line.split("|").slice(1, -1).map((c) => c.trim());
        if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
        style("body", 8.5, "#374151").text(cells.map(stripInlineMd).join("   ·   "), { width, lineGap: 1 });
        continue;
      }
      if (line.startsWith(">")) {
        style("body", 10, "#4b5563").text(stripInlineMd(line.replace(/^>\s?/, "")), {
          width,
          indent: 12,
          lineGap: 2,
        });
        doc.moveDown(0.2);
        continue;
      }
      style("body", 10.5);
      text(line);
      doc.moveDown(0.25);
    }

    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      style("body", 8, "#9ca3af").text(
        `Expozi · page ${i - range.start + 1} of ${range.count}`,
        56,
        doc.page.height - 40,
        { width, align: "center", lineBreak: false },
      );
      doc.page.margins.bottom = bottom;
    }
    doc.end();
  });
}

// PDF: Chromium/Chrome headless preserves the styled HTML export. In the
// packaged Tauri app the Chromium binary can be bundled and pointed to via
// EXPOZI_CHROMIUM; otherwise the system Chrome/Chromium/Edge is used. If none
// is available, PDFKit renders the report in-process.
async function writePdf({ markdown, title, outPath, meta }) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const candidates = [process.env.EXPOZI_CHROMIUM, ...chromiumCandidates()].filter(Boolean);
  if (candidates.length > 0) {
    const html = mdToHtml(markdown, title, meta);
    const tmp = path.join(os.tmpdir(), `expozi-report-${Date.now()}-${Math.random().toString(36).slice(2)}.html`);
    fs.writeFileSync(tmp, html, "utf8");
    let lastError = "";
    try {
      for (const bin of candidates) {
        if (bin.includes(path.sep) && !fs.existsSync(bin)) continue;
        const r = await runProcess(bin, [
          "--headless=new",
          "--disable-gpu",
          "--no-sandbox",
          `--print-to-pdf=${outPath}`,
          "--no-pdf-header-footer",
          "file://" + tmp.replace(/\\/g, "/"),
        ]);
        if (r.code === 0 && fs.existsSync(outPath)) return outPath;
        lastError = r.error || `exit ${r.code}`;
      }
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* best effort */
      }
    }
    if (lastError) {
      console.warn("[export] Chromium PDF failed, using PDFKit:", lastError.trim().split("\n").pop());
    }
  }
  return writePdfWithPdfkit({ markdown, title, outPath, meta });
}

function slugify(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

async function writeDocx({ markdown, title, outPath }) {
  const { Document, Packer, Paragraph, HeadingLevel } = require("docx");
  const lines = String(markdown || "").split(/\r?\n/);
  const children = [];
  if (title) {
    children.push(
      new Paragraph({
        text: title,
        heading: HeadingLevel.TITLE,
        spacing: { after: 300 },
      }),
    );
  }
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      children.push(new Paragraph({ text: "" }));
      continue;
    }
    if (trimmed.startsWith("# ")) {
      children.push(
        new Paragraph({
          text: trimmed.slice(2),
          heading: HeadingLevel.HEADING_1,
          spacing: { before: 240, after: 120 },
        }),
      );
    } else if (trimmed.startsWith("## ")) {
      children.push(
        new Paragraph({
          text: trimmed.slice(3),
          heading: HeadingLevel.HEADING_2,
          spacing: { before: 200, after: 100 },
        }),
      );
    } else if (trimmed.startsWith("### ")) {
      children.push(
        new Paragraph({
          text: trimmed.slice(4),
          heading: HeadingLevel.HEADING_3,
          spacing: { before: 160, after: 80 },
        }),
      );
    } else if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      children.push(new Paragraph({ text: trimmed.slice(2), bullet: { level: 0 } }));
    } else {
      children.push(new Paragraph({ text: trimmed, spacing: { after: 120 } }));
    }
  }
  const doc = new Document({ sections: [{ properties: {}, children }] });
  const buffer = await Packer.toBuffer(doc);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buffer);
}

// Tauri picks the save path with its native dialog, then calls this. Writes the
// export in the chosen format: .md / .pdf / .docx / .txt for reports, .csv for
// screening sets and extraction tables.
function extForFormat(format) {
  if (format === "pdf") return "pdf";
  if (format === "docx") return "docx";
  if (format === "txt") return "txt";
  if (format === "csv") return "csv";
  return "md";
}

async function exportReportToPath({ format, markdown, csv, title, outPath, meta } = {}) {
  if (!outPath) return { saved: false, error: "outPath required" };
  const ext = extForFormat(format);
  const target = new RegExp(`\\.${ext}$`, "i").test(outPath) ? outPath : `${outPath}.${ext}`;
  if (ext === "pdf") {
    await writePdf({ markdown, title, outPath: target, meta });
  } else if (ext === "docx") {
    await writeDocx({ markdown, title, outPath: target });
  } else if (ext === "csv") {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, String(csv || ""), "utf8");
  } else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, String(markdown || ""), "utf8");
  }
  return { saved: true, path: target };
}

module.exports = {
  exportReportToPath,
  extForFormat,
  mdToHtml,
  writePdf,
  writePdfWithPdfkit,
  writeDocx,
  slugify,
};
