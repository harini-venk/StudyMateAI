/**
 * StudyMate AI — Groq-powered study assistant (vanilla JS).
 * Private use: set your key below. Do not commit real keys to public repos.
 */
const YOUR_GROQ_API_KEY = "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";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const TEXT_MODEL = "llama-3.3-70b-versatile";
/** Used when extracted/attached images are sent with the prompt. */
const VISION_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct";

const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_IMAGES_PER_REQUEST = 5;
/** Skip individual images larger than this (base64 length heuristic ~2MB). */
const MAX_IMAGE_DATA_URL_CHARS = 2_800_000;
const PDF_PAGE_IMAGE_MAX = 3;
const PDF_PAGE_SCALE = 0.55;

const STORAGE_INPUT = "studymate_ai_last_input";
const STORAGE_MODE = "studymate_ai_last_mode";
const STORAGE_MARKS = "studymate_ai_last_marks";

/** Minimum meaningful text length (textarea + attachment text combined). */
const MIN_MEANINGFUL_CHARS = 20;
/** Minimum time between API calls (spam guard). */
const RATE_LIMIT_MS = 3000;

const BLOCKED_EXT = new Set([".zip", ".rar", ".7z", ".exe", ".dmg", ".apk"]);

/** Non-academic / policy violations (substring match, case-insensitive). */
const BLOCKED_KEYWORD_FRAGMENTS = ["hack", "illegal", "violence", "cheat exam"];

/** Trivial or disallowed phrasing (whole-input or dominant phrase checks). */
const LOW_VALUE_PHRASES = [
  /^hi+!?$/i,
  /^hello+!?$/i,
  /^hey+!?$/i,
  /^\s*do\s+my\s+homework/i,
  /^answer\s+this\.?$/i,
  /^help\s+me\s+cheat/i,
  /^write\s+my\s+essay/i,
];

let lastApiCallAt = 0;

const MODE_LABELS = {
  explain: "Explain mode",
  exam: "Exam answer",
  revision: "Revision",
  doubt: "Doubt clarifier",
};

/** @type {{ id: string; name: string; content: string; images?: { dataUrl: string; label: string }[] }[]} */
let attachments = [];

const els = {
  contentField: document.getElementById("content-field"),
  userInput: document.getElementById("user-input"),
  fileInput: document.getElementById("file-input"),
  attachmentList: document.getElementById("attachment-list"),
  extractedPreview: document.getElementById("extracted-images-preview"),
  attachFeedback: document.getElementById("attach-feedback"),
  marksWrap: document.getElementById("marks-wrap"),
  marks: document.getElementById("marks"),
  generateBtn: document.getElementById("generate-btn"),
  output: document.getElementById("output"),
  outputStatus: document.getElementById("output-status"),
  outputSection: document.getElementById("output-section"),
  outputMeta: document.getElementById("output-meta"),
  modeBadge: document.getElementById("mode-badge"),
  modeTip: document.getElementById("mode-tip"),
  learningNudge: document.getElementById("learning-nudge"),
};

/** Rules prepended to every system-facing user prompt for safer outputs. */
function globalPromptGuardrails() {
  return `
Global rules (always follow):
- Do NOT fabricate information; base the answer on the user’s material and well-established facts only.
- If you are unsure, say clearly that you are not fully certain rather than guessing.
- Avoid unnecessary explanation; stay on task.
- Keep output structured and readable (headings, lists, spacing).
- Use bullet points wherever they improve clarity and scannability.`;
}

function containsBlockedKeyword(text) {
  const lower = text.toLowerCase();
  return BLOCKED_KEYWORD_FRAGMENTS.some((frag) => lower.includes(frag));
}

function isLowValueAcademicInput(text) {
  const t = text.trim();
  if (t.length < MIN_MEANINGFUL_CHARS) return false;
  return LOW_VALUE_PHRASES.some((re) => re.test(t));
}

/**
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
function validateUserInput(combinedText) {
  const trimmed = (combinedText || "").trim();
  const hasExtractedImages = attachments.some((a) => (a.images || []).length > 0);

  if (trimmed.length < MIN_MEANINGFUL_CHARS && !hasExtractedImages) {
    return { ok: false, message: "Please enter meaningful academic content." };
  }

  if (containsBlockedKeyword(trimmed)) {
    return { ok: false, message: "This tool is strictly for academic learning." };
  }

  if (trimmed.length >= MIN_MEANINGFUL_CHARS && isLowValueAcademicInput(trimmed)) {
    return { ok: false, message: "Please provide detailed academic content or a clear question." };
  }

  return { ok: true };
}

/** Heuristic: question vs notes for mode-mismatch tips. */
function detectInputShape(text) {
  const t = (text || "").trim();
  const lower = t.toLowerCase();
  const looksQuestion =
    /\?/.test(t) ||
    /\b(what|why|how|when|where|who|which|could you explain|can you explain|define|is it true)\b/i.test(
      lower
    );
  const looksNotes =
    t.length > 320 || (t.split(/\n\s*\n/).filter(Boolean).length >= 2 && t.length > 140);
  return { looksQuestion, looksNotes };
}

/**
 * Non-blocking UX hint when chosen mode may not fit the textarea input.
 */
function getModeMismatchSuggestion(mode, shape) {
  if (!shape.looksQuestion && !shape.looksNotes) return null;
  if (shape.looksQuestion && mode === "revision") {
    return "Tip: Doubt Clarifier may work better for questions.";
  }
  if (shape.looksQuestion && mode === "explain") {
    return "Tip: Doubt Clarifier may work better for direct questions; Explain suits topics or notes.";
  }
  if (shape.looksNotes && !shape.looksQuestion && mode === "doubt") {
    return "Tip: Revision mode may work better for long notes.";
  }
  if (shape.looksQuestion && mode === "exam") {
    return "Tip: If this is a conceptual doubt (not a full exam question), try Doubt Clarifier.";
  }
  return null;
}

function updateModeMismatchTip() {
  const el = els.modeTip;
  if (!el) return;
  const text = els.userInput.value.trim();
  if (text.length < 12) {
    el.textContent = "";
    el.classList.add("hidden");
    return;
  }
  const mode = getSelectedMode();
  const tip = getModeMismatchSuggestion(mode, detectInputShape(text));
  if (!tip) {
    el.textContent = "";
    el.classList.add("hidden");
    return;
  }
  el.textContent = tip;
  el.classList.remove("hidden");
}

function checkRateLimit() {
  const now = Date.now();
  if (now - lastApiCallAt < RATE_LIMIT_MS && lastApiCallAt > 0) {
    return { ok: false, message: "Please wait a moment before generating again." };
  }
  return { ok: true };
}

function configurePdfWorker() {
  if (typeof pdfjsLib !== "undefined") {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  }
}

function initMermaid() {
  if (typeof mermaid !== "undefined") {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "loose",
      theme: "dark",
      fontFamily: "inherit",
      suppressErrorRendering: true,
    });
  }
}

/**
 * Clean LLM output so Mermaid 10.6 can parse it; fix common syntax mistakes.
 */
function sanitizeMermaidSource(raw) {
  let s = String(raw || "").trim();
  s = s.replace(/^```(?:mermaid)?\s*/i, "").replace(/```\s*$/i, "");
  s = s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  s = s.replace(/[\uFEFF\u200B]/g, "");
  s = s.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
  s = s.replace(/\u2013|\u2014|\u2212/g, "-");
  const lines = s.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (i === 0 && /^mermaid\s*$/i.test(line.trim())) continue;
    if (/^```\s*$/.test(line.trim())) continue;
    out.push(line);
  }
  s = out.join("\n").trim();
  s = s.replace(/^(graph)(\s+)/i, "flowchart$2");
  return s.trim();
}

function stripMermaidSvgTitles(svgHost) {
  if (!svgHost) return;
  svgHost.querySelectorAll("svg").forEach((svg) => {
    svg.querySelectorAll("title").forEach((t) => t.remove());
    svg.removeAttribute("aria-labelledby");
    svg.setAttribute("aria-hidden", "true");
  });
}

function getExt(filename) {
  const i = filename.lastIndexOf(".");
  return i >= 0 ? filename.slice(i).toLowerCase() : "";
}

function isBlockedBinaryExt(ext) {
  return BLOCKED_EXT.has(ext);
}

function isBlockedMedia(file) {
  const t = file.type || "";
  return t.startsWith("video/") || t.startsWith("audio/");
}

function looksLikeBinaryString(str) {
  const sample = str.slice(0, 12000);
  if (!sample.length) return false;
  if (sample.startsWith("%PDF-")) return true;
  let ctrl = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c === 0 || (c < 9 && c !== 0) || (c > 13 && c < 32 && c !== 27)) ctrl++;
  }
  return ctrl / sample.length > 0.02;
}

function readFileAsArrayBuffer(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error("read failed"));
    r.readAsArrayBuffer(file);
  });
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(typeof r.result === "string" ? r.result : "");
    r.onerror = () => reject(new Error("read failed"));
    r.readAsDataURL(file);
  });
}

function arrayBufferToDataUrl(ab, mime) {
  const bytes = new Uint8Array(ab);
  let binary = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

function utf8ToB64(str) {
  return btoa(unescape(encodeURIComponent(str)));
}

function b64ToUtf8(b64) {
  return decodeURIComponent(escape(atob(b64)));
}

async function extractPdfText(arrayBuffer, status) {
  if (typeof pdfjsLib === "undefined") {
    throw new Error("PDF parser (pdf.js) failed to load.");
  }
  const data = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const parts = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    status?.(`PDF: text page ${i}/${pdf.numPages}…`);
    const page = await pdf.getPage(i);
    const tc = await page.getTextContent();
    const line = tc.items
      .map((it) => {
        if (!("str" in it)) return "";
        return it.str + (it.hasEOL ? "\n" : " ");
      })
      .join("")
      .replace(/\s+\n/g, "\n")
      .trim();
    if (line) parts.push(line);
  }
  return parts.join("\n\n").trim();
}

async function extractPdfPageImages(arrayBuffer, status) {
  if (typeof pdfjsLib === "undefined") return [];
  const data = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const images = [];
  const n = Math.min(PDF_PAGE_IMAGE_MAX, pdf.numPages);
  for (let i = 1; i <= n; i++) {
    status?.(`PDF: rendering page ${i} as image…`);
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale: PDF_PAGE_SCALE });
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: ctx, viewport }).promise;
    const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
    images.push({ dataUrl, label: `PDF page ${i}` });
  }
  return images;
}

async function extractDocxAll(arrayBuffer) {
  if (typeof mammoth === "undefined") throw new Error("mammoth not loaded.");
  const [htmlResult, textResult] = await Promise.all([
    mammoth.convertToHtml({ arrayBuffer }),
    mammoth.extractRawText({ arrayBuffer }),
  ]);
  const doc = new DOMParser().parseFromString(htmlResult.value || "", "text/html");
  const images = [];
  doc.querySelectorAll('img[src^="data:"]').forEach((img, idx) => {
    const src = img.getAttribute("src");
    if (src && src.length < MAX_IMAGE_DATA_URL_CHARS) {
      images.push({ dataUrl: src, label: `Word image ${idx + 1}` });
    }
  });
  return { text: (textResult.value || "").trim(), images };
}

async function extractPptxAll(arrayBuffer, status) {
  if (typeof JSZip === "undefined") throw new Error("JSZip not loaded.");
  const zip = await JSZip.loadAsync(arrayBuffer);
  const slideNames = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n));
  slideNames.sort((a, b) => {
    const na = parseInt(a.match(/slide(\d+)/i)[1], 10);
    const nb = parseInt(b.match(/slide(\d+)/i)[1], 10);
    return na - nb;
  });
  const parts = [];
  for (const name of slideNames) {
    const xml = await zip.file(name).async("string");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    function collectT(node) {
      const out = [];
      if (node.nodeType === 1) {
        if (node.localName === "t" && node.textContent) out.push(node.textContent);
        for (const c of node.children || []) out.push(...collectT(c));
      }
      return out;
    }
    const texts = collectT(doc.documentElement);
    if (texts.length) parts.push(texts.join(" "));
  }
  const text = parts.join("\n\n---\n\n").trim();
  const images = [];
  const mediaNames = Object.keys(zip.files).filter(
    (n) => /^ppt\/media\//i.test(n) && /\.(png|jpe?g|gif|webp)$/i.test(n) && !zip.files[n].dir
  );
  for (const name of mediaNames) {
    status?.(`PPTX: reading ${name.split("/").pop()}…`);
    const ab = await zip.file(name).async("arraybuffer");
    if (ab.byteLength > 4 * 1024 * 1024) continue;
    const ext = getExt(name);
    const mime =
      ext === ".png" ? "image/png" : ext === ".gif" ? "image/gif" : ext === ".webp" ? "image/webp" : "image/jpeg";
    const dataUrl = arrayBufferToDataUrl(ab, mime);
    if (dataUrl.length < MAX_IMAGE_DATA_URL_CHARS) {
      images.push({ dataUrl, label: name.replace(/^ppt\/media\//i, "") });
    }
  }
  return { text, images };
}

async function extractImageOcr(file, status) {
  if (typeof Tesseract === "undefined") throw new Error("Tesseract not loaded.");
  status?.(`OCR: ${file.name}…`);
  const {
    data: { text },
  } = await Tesseract.recognize(file, "eng", { logger: () => {} });
  return (text || "").trim();
}

async function extractImageFileAll(file, status) {
  const dataUrl = await readFileAsDataUrl(file);
  const text = await extractImageOcr(file, status);
  const images = [];
  if (dataUrl.length < MAX_IMAGE_DATA_URL_CHARS) {
    images.push({ dataUrl, label: file.name });
  }
  return { text, images };
}

async function extractPdfAll(buf, status) {
  const text = await extractPdfText(buf, status);
  const images = await extractPdfPageImages(buf, status);
  return { text, images };
}

/**
 * @returns {Promise<{ text: string; images: { dataUrl: string; label: string }[] }>}
 */
async function extractFileContent(file, status) {
  const ext = getExt(file.name);
  const type = file.type || "";

  if (isBlockedBinaryExt(ext)) throw new Error("This file type is blocked.");
  if (isBlockedMedia(file)) throw new Error("Video/audio not supported.");

  const isImage =
    type.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|tif|tiff)$/i.test(file.name);

  if (isImage) {
    return extractImageFileAll(file, status);
  }

  const buf = await readFileAsArrayBuffer(file);

  if (ext === ".pdf" || type === "application/pdf") {
    return extractPdfAll(buf, status);
  }

  if (ext === ".doc" || type === "application/msword") {
    throw new Error("Legacy .doc not supported — save as .docx or PDF.");
  }

  if (ext === ".docx" || type.includes("wordprocessingml.document")) {
    return extractDocxAll(buf);
  }

  if (ext === ".pptx" || type.includes("presentationml")) {
    return extractPptxAll(buf, status);
  }

  if (ext === ".ppt") throw new Error("Legacy .ppt not supported — use .pptx.");

  const utf8 = new TextDecoder("utf-8", { fatal: false }).decode(buf);
  if (utf8.startsWith("%PDF-")) {
    return extractPdfAll(buf, status);
  }
  if (looksLikeBinaryString(utf8)) {
    throw new Error("Could not read file — try PDF, .docx, .pptx, or an image.");
  }
  return { text: utf8.trim(), images: [] };
}

function setAttachFeedback(messages) {
  els.attachFeedback.textContent = messages.length ? messages.join(" ") : "";
}

function renderAttachments() {
  els.attachmentList.innerHTML = attachments
    .map(
      (a) =>
        `<span class="attach-chip" data-id="${escapeAttr(a.id)}">` +
        `<span class="attach-chip-name" title="${escapeAttr(a.name)}">${escapeHtml(a.name)}` +
        `${a.images?.length ? ` · ${a.images.length} img` : ""}</span>` +
        `<button type="button" class="attach-chip-remove" data-remove="${escapeAttr(
          a.id
        )}" aria-label="Remove ${escapeAttr(a.name)}">×</button></span>`
    )
    .join("");

  const prev = els.extractedPreview;
  const allImgs = attachments.flatMap((a) =>
    (a.images || []).map((im) => ({ ...im, from: a.name }))
  );
  if (!allImgs.length) {
    prev.classList.add("hidden");
    prev.innerHTML = "";
    return;
  }
  prev.classList.remove("hidden");
  prev.innerHTML = allImgs
    .slice(0, 24)
    .map(
      (im) =>
        `<img src="${escapeAttr(im.dataUrl)}" alt="${escapeAttr(im.label)} from ${escapeAttr(
          im.from
        )}" title="${escapeAttr(im.label)}" loading="lazy" />`
    )
    .join("");
}

function escapeAttr(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

function escapeHtml(s) {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}

function removeAttachment(id) {
  attachments = attachments.filter((a) => a.id !== id);
  renderAttachments();
}

function makeAttachmentId() {
  return `f-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

async function addFilesFromList(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  const errors = [];
  for (const file of files) {
    const ext = getExt(file.name);
    if (isBlockedBinaryExt(ext)) {
      errors.push(`“${file.name}”: blocked type.`);
      continue;
    }
    if (isBlockedMedia(file)) {
      errors.push(`“${file.name}”: video/audio not supported.`);
      continue;
    }
    if (file.size > MAX_FILE_BYTES) {
      errors.push(`“${file.name}”: too large.`);
      continue;
    }
    try {
      setAttachFeedback([`Processing “${file.name}”…`]);
      const { text, images } = await extractFileContent(file, (msg) => setAttachFeedback([msg]));
      const okText = text && text.trim();
      if (!okText && (!images || !images.length)) {
        errors.push(`“${file.name}”: nothing extracted.`);
        continue;
      }
      attachments.push({
        id: makeAttachmentId(),
        name: file.name,
        content: okText || "(No text extracted; images only.)",
        images: images || [],
      });
    } catch (e) {
      errors.push(`“${file.name}”: ${e instanceof Error ? e.message : "failed"}`);
    }
  }

  renderAttachments();
  setAttachFeedback(errors);
}

function buildCombinedContent() {
  const parts = [];
  const typed = els.userInput.value.trim();
  if (typed) parts.push(typed);
  for (const a of attachments) {
    parts.push(`\n\n--- Attached file: ${a.name} ---\n${a.content}`);
  }
  return parts.join("").trim();
}

function collectImagesForApi() {
  const out = [];
  for (const a of attachments) {
    for (const im of a.images || []) {
      if (im.dataUrl && im.dataUrl.length < MAX_IMAGE_DATA_URL_CHARS) {
        out.push({ url: im.dataUrl, label: `${a.name}: ${im.label}` });
      }
    }
  }
  return out.slice(0, MAX_IMAGES_PER_REQUEST);
}

function resolveApiKey() {
  const k = String(YOUR_GROQ_API_KEY || "").trim();
  if (!k || k === "YOUR_GROQ_API_KEY") {
    throw new Error("Set YOUR_GROQ_API_KEY in script.js.");
  }
  return k;
}

function getExamLengthRules(marks) {
  switch (String(marks)) {
    case "2":
      return `LENGTH (strict): **2 to 4 sentences only.** No essay-style length.`;
    case "5":
      return `LENGTH (strict): Target **~300 words** (about 260–340).`;
    case "10":
      return `LENGTH (strict): Target **~600 words** (about 520–680). This is materially shorter than a 15-mark answer — do not pad to essay length.`;
    case "15":
      return `LENGTH (strict): Target **1150–1350 words** (minimum ~1100). This must be clearly **longer and deeper** than a 10-mark answer: add more sub-points, definitions, examples, and a short critical or comparative paragraph. A 10-mark answer is ~600 words — yours should feel almost **twice as substantial**.`;
    default:
      return "";
  }
}

function diagramInstructions(mode) {
  const base = `

Diagrams (Mermaid 10 — follow exactly or omit):
* Use a fenced block: \`\`\`mermaid on its own line, then the diagram, then \`\`\`
* Prefer \`flowchart TD\` or \`flowchart LR\` only (avoid deprecated \`graph\`).
* Node text: use ASCII; for commas/colons/parentheses use quotes: A["Label with (parens)"]
* One statement per line; use simple IDs: A, B, C1 — no spaces in IDs.
* Max ~12 nodes. No HTML, no markdown, no nested fences inside the block.
* Optional: \`sequenceDiagram\` with short messages, or \`mindmap\` with \`root\` and indented lines only.
Example:
\`\`\`mermaid
flowchart TD
  A[Start] --> B[Middle]
  B --> C[End]
\`\`\``;

  if (mode === "exam") {
    return (
      base +
      `\nFor **exam answers**: include **one** clear Mermaid diagram (flowchart or similar) when it helps marks — e.g. processes, hierarchies, or relationships. If the user attached images, **refer to them** in the answer where relevant.`
    );
  }
  if (mode === "revision") {
    return (
      base +
      `\nFor revision: one small flowchart or mindmap is enough.`
    );
  }
  return base;
}

function buildPrompt(mode, text, marks) {
  const content = text.trim();
  const guard = globalPromptGuardrails();

  if (mode === "explain") {
    return `You are a warm, clear teacher explaining ideas to a student.
${guard}

Goals:
* Very simple language; short sentences
* Break ideas into small, scannable chunks
* One relatable analogy or everyday example where it fits
* Define jargon the first time you use it
* Optional: start with a one-line "In short:" takeaway
* **Limit the response to about 150 words** unless the material truly requires slightly more (stay concise).
${diagramInstructions("explain")}

Formatting: Friendly ## headings, **bold** key terms, lists. End with a "## Quick recap" section.

Content:
${content}`;
  }

  if (mode === "exam") {
    const lengthRules = getExamLengthRules(marks);
    return `You are an expert examiner-grade answer writer for university-style questions.
${guard}

Task: Produce a formal exam answer for a **${marks}-mark** question using the source material below.

${lengthRules}

Exam-style rules (strict):
* Do NOT include conversational filler ("In this essay...", "I hope this helps", "As we can see").
* Do NOT explain beyond what the marks require; stay exam-focused.
* Strictly follow a clear answer format: sections, bullets, definitions where expected.
* Prioritize **keywords and technical terms** that fetch marks.
* Do NOT fabricate facts; if the source is thin, say what can be concluded from it only.

Requirements:
* Exam register: precise, structured, marker-friendly
* Use bullet points where they improve marks (not for 2-mark — sentences only)
* Bold **key terms** and definitions
* Numbered structure for multi-part arguments when appropriate
${diagramInstructions("exam")}

Formatting: Use ## for main sections, ### for sub-points.

Source:
${content}`;
  }

  if (mode === "revision") {
    return `You are a revision coach. Turn the content into **scan-friendly exam prep**.
${guard}

* Keep content **concise and scannable**; avoid long paragraphs.
* Prefer bullets and short lines over prose blocks.

Deliver:
1. ## Keywords — a tight bullet list of terms to memorize
2. ## One-page summary — nested bullets only
3. ## Flashcards — at least 6 cards. Each card MUST be exactly this shape (so the app can render flip cards):
   ## Card: [short topic title]
   **Q:** [single paragraph question, no line starting with A:]
   **A:** [single paragraph answer]
   (Use those exact labels **Q:** and **A:** on their own lines after the Card heading.)
4. ## Common mistakes — 3–4 bullets
${diagramInstructions("revision")}

Content:
${content}`;
  }

  if (mode === "doubt") {
    return `You are a patient tutor clearing up a misconception step by step.
${guard}

* Explain **step-by-step clearly**; do not skip intermediate reasoning.
* Number steps where it helps; each step should follow logically from the last.

Structure:
* ## The simple version — intuition first
* ## Going deeper — mechanics, definitions, why it works
* ## Where people get confused — address the doubt directly
* ## One-line summary — single memorable sentence
${diagramInstructions("doubt")}

Use numbered steps inside sections where it helps. Bold critical distinctions.

Student question / material:
${content}`;
  }

  return content;
}

function formatInline(raw) {
  const e = escapeHtml(raw);
  return e
    .replace(/`([^`]+)`/g, '<code class="out-code">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>");
}

function headingTag(level) {
  if (level <= 1) return "h2";
  if (level === 2) return "h3";
  return "h4";
}

/**
 * @param {string} raw
 * @returns {string} HTML (includes mermaid-mount placeholders)
 */
function formatOutputText(raw) {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let currentList = null;
  let para = [];
  let inCode = false;
  let codeBuf = [];
  let fenceLang = "";

  function flushList() {
    if (!currentList?.items?.length) {
      currentList = null;
      return;
    }
    blocks.push({ type: currentList.type, items: currentList.items.slice() });
    currentList = null;
  }

  function flushPara() {
    if (para.length) {
      blocks.push({ type: "p", text: para.join(" ") });
      para = [];
    }
  }

  function pushListItem(ordered, itemText) {
    const kind = ordered ? "ol" : "ul";
    if (!currentList || currentList.type !== kind) {
      flushList();
      currentList = { type: kind, items: [] };
    }
    currentList.items.push(itemText);
  }

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      if (inCode) {
        const body = codeBuf.join("\n");
        if (fenceLang === "mermaid" && body.trim()) {
          blocks.push({ type: "mermaid", text: body.trim() });
        } else {
          blocks.push({ type: "pre", text: body });
        }
        codeBuf = [];
        fenceLang = "";
        inCode = false;
      } else {
        flushList();
        flushPara();
        fenceLang = trimmed.slice(3).trim().toLowerCase();
        inCode = true;
      }
      continue;
    }

    if (inCode) {
      codeBuf.push(line);
      continue;
    }

    if (/^---+$|^\*\*\*+$/.test(trimmed)) {
      flushList();
      flushPara();
      blocks.push({ type: "hr" });
      continue;
    }

    if (trimmed === "") {
      flushList();
      flushPara();
      continue;
    }

    const bq = trimmed.match(/^>\s?(.*)$/);
    if (bq) {
      flushList();
      flushPara();
      blocks.push({ type: "blockquote", text: bq[1] });
      continue;
    }

    if (/^#{1,6}\s+/.test(trimmed)) {
      flushList();
      flushPara();
      const m = trimmed.match(/^(#{1,6})\s+(.*)$/);
      if (m) blocks.push({ type: "h", level: m[1].length, text: m[2] });
      continue;
    }

    if (/^[-*•]\s+/.test(trimmed)) {
      pushListItem(false, trimmed.replace(/^[-*•]\s+/, ""));
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      pushListItem(true, trimmed.replace(/^\d+\.\s+/, ""));
      continue;
    }

    flushList();
    para.push(trimmed);
  }

  flushList();
  flushPara();
  if (inCode && codeBuf.length) {
    if (fenceLang === "mermaid") blocks.push({ type: "mermaid", text: codeBuf.join("\n").trim() });
    else blocks.push({ type: "pre", text: codeBuf.join("\n") });
  }

  return blocks
    .map((b) => {
      if (b.type === "h") {
        const tag = headingTag(b.level);
        return `<${tag} class="out-heading out-heading--${b.level}">${formatInline(b.text)}</${tag}>`;
      }
      if (b.type === "p") return `<p class="out-para out-block">${formatInline(b.text)}</p>`;
      if (b.type === "ul") {
        const lis = b.items.map((t) => `<li>${formatInline(t)}</li>`).join("");
        return `<ul class="out-list out-block">${lis}</ul>`;
      }
      if (b.type === "ol") {
        const lis = b.items.map((t) => `<li>${formatInline(t)}</li>`).join("");
        return `<ol class="out-list out-list--numbered out-block">${lis}</ol>`;
      }
      if (b.type === "pre") return `<pre class="out-pre out-block">${escapeHtml(b.text)}</pre>`;
      if (b.type === "hr") return `<hr class="out-hr out-block" />`;
      if (b.type === "blockquote") {
        return `<blockquote class="out-bq out-block">${formatInline(b.text)}</blockquote>`;
      }
      if (b.type === "mermaid") {
        try {
          const b64 = utf8ToB64(b.text);
          if (b64.length > 120000) return `<pre class="out-pre out-block">${escapeHtml(b.text)}</pre>`;
          return `<div class="mermaid-mount" data-mermaid-b64="${b64}"></div>`;
        } catch {
          return `<pre class="out-pre out-block">${escapeHtml(b.text)}</pre>`;
        }
      }
      return "";
    })
    .join("");
}

/**
 * If the model returned a plain wall of text, add paragraphs or bullets for readability.
 */
function enforceOutputStructure(html, raw) {
  const r = (raw || "").trim();
  if (!r || r.length < 80) return html || `<p class="out-para out-block">${formatInline(r)}</p>`;

  if (html && html.includes("out-pre") && !html.includes("out-heading") && !html.includes("<ul ")) {
    return html;
  }

  const hasMarkdownStructure =
    /^#{1,6}\s/m.test(r) ||
    /^[-*•]\s/m.test(r) ||
    /^\d+\.\s/m.test(r) ||
    /^>\s/m.test(r);
  if (hasMarkdownStructure) return html;

  const hasHtmlStructure =
    (html && (html.includes("out-heading") || html.includes("<ul ") || html.includes("<ol "))) ||
    (html && (html.match(/<p /g) || []).length >= 2);
  if (hasHtmlStructure) return html;

  const paras = r.split(/\n\n+/).map((p) => p.trim()).filter(Boolean);
  if (paras.length >= 2) {
    return paras.map((p) => `<p class="out-para out-block">${formatInline(p)}</p>`).join("");
  }

  const sents = r.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length > 14);
  if (sents.length >= 4) {
    return (
      `<ul class="out-list out-block">` +
      sents.map((s) => `<li>${formatInline(s)}</li>`).join("") +
      `</ul>`
    );
  }

  return html || `<p class="out-para out-block">${formatInline(r)}</p>`;
}

function materializeMermaidMounts(container) {
  container.querySelectorAll(".mermaid-mount").forEach((el) => {
    const b64 = el.getAttribute("data-mermaid-b64");
    if (!b64) {
      el.remove();
      return;
    }
    let code;
    try {
      code = b64ToUtf8(b64);
    } catch {
      el.remove();
      return;
    }
    const wrap = document.createElement("div");
    wrap.className = "mermaid-wrap";
    const graph = document.createElement("div");
    graph.className = "mermaid";
    graph.textContent = code;
    wrap.appendChild(graph);
    el.replaceWith(wrap);
  });
}

function elMatchesAny(el, selectors) {
  return selectors.some((s) => el.matches?.(s));
}

/** Wrap each top heading and following blocks in <details> for tap-to-expand. */
function foldSections(container, mode) {
  const headers =
    mode === "revision"
      ? ["h2.out-heading", "h3.out-heading"]
      : ["h2.out-heading"];
  const buf = Array.from(container.children);
  container.innerHTML = "";
  let i = 0;
  while (i < buf.length) {
    const el = buf[i];
    if (!elMatchesAny(el, headers)) {
      container.appendChild(el);
      i++;
      continue;
    }
    const details = document.createElement("details");
    details.className = "out-fold";
    details.open = true;
    const summary = document.createElement("summary");
    summary.className = "out-fold-summary";
    summary.innerHTML = el.innerHTML;
    details.appendChild(summary);
    i++;
    while (i < buf.length && !elMatchesAny(buf[i], headers)) {
      details.appendChild(buf[i]);
      i++;
    }
    container.appendChild(details);
  }
}

/**
 * Render each diagram with its own try/catch so one bad block does not break others.
 * Removes default SVG &lt;title&gt; tooltips like "Mermaid diagram".
 */
async function runMermaidOnOutput() {
  if (typeof mermaid === "undefined") return;
  const graphEls = els.output.querySelectorAll(".mermaid-wrap .mermaid");
  for (const graphEl of graphEls) {
    const raw = graphEl.textContent || "";
    const code = sanitizeMermaidSource(raw);
    const wrap = graphEl.closest(".mermaid-wrap");
    if (!code) {
      wrap?.remove();
      continue;
    }
    graphEl.textContent = code;
    const uid = `mmd-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    try {
      if (typeof mermaid.render !== "function") continue;
      const { svg, bindFunctions } = await mermaid.render(uid, code);
      graphEl.innerHTML = svg;
      stripMermaidSvgTitles(graphEl);
      if (typeof bindFunctions === "function") bindFunctions(graphEl);
    } catch (e) {
      console.warn("Mermaid render:", e);
      if (wrap) {
        wrap.innerHTML =
          `<p class="mermaid-error-banner">Could not draw this diagram (syntax not valid for Mermaid 10). Source:</p>` +
          `<pre class="out-pre out-block mermaid-source-fallback">${escapeHtml(code)}</pre>`;
      }
    }
  }
}

/**
 * Turn "## Card: …" folds into flip flashcards (revision mode).
 */
function transformRevisionFlashcards(container) {
  container.querySelectorAll("details.out-fold").forEach((det) => {
    const sum = det.querySelector(":scope > summary");
    if (!sum) return;
    const titleText = sum.textContent.replace(/\s+/g, " ").trim();
    if (!/^card\s*:/i.test(titleText)) return;

    const nodes = [...det.children].filter((c) => c !== sum);
    const blob = nodes.map((n) => n.textContent).join("\n").replace(/\s+/g, " ").trim();
    const qa = blob.match(/\bQ\s*:\s*(.+?)\s+A\s*:\s*(.+)$/i);
    let q = "";
    let a = "";
    if (qa) {
      q = qa[1].trim();
      a = qa[2].trim();
    } else {
      const mq = blob.match(/\bQ\s*:\s*(.+)/i);
      const ma = blob.match(/\bA\s*:\s*(.+)/i);
      if (mq) q = mq[1].trim().replace(/\s+A\s*:\s*.*/i, "").trim();
      if (ma) a = ma[1].trim();
    }
    if (!q || !a) return;

    nodes.forEach((n) => n.remove());
    det.classList.add("out-fold--flashcard");

    const card = document.createElement("div");
    card.className = "flashcard";
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", "Flip flashcard");

    const inner = document.createElement("div");
    inner.className = "flashcard-inner";

    const front = document.createElement("div");
    front.className = "flashcard-face flashcard-front";
    front.innerHTML =
      '<span class="flashcard-eyebrow">Question</span>' +
      `<div class="flashcard-body">${formatInline(q)}</div>` +
      '<span class="flashcard-hint">Click or press Enter to flip</span>';

    const back = document.createElement("div");
    back.className = "flashcard-face flashcard-back";
    back.innerHTML =
      '<span class="flashcard-eyebrow">Answer</span>' +
      `<div class="flashcard-body">${formatInline(a)}</div>`;

    inner.appendChild(front);
    inner.appendChild(back);
    card.appendChild(inner);
    det.appendChild(card);

    const flip = () => {
      card.classList.toggle("is-flipped");
    };
    card.addEventListener("click", (e) => {
      e.stopPropagation();
      flip();
    });
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        flip();
      }
    });
  });
}

function setOutputChrome(mode) {
  document.body.dataset.studymateMode = mode;
  els.outputSection.dataset.outputMode = mode;
  els.modeBadge.textContent = MODE_LABELS[mode] || mode;
  els.outputMeta.classList.remove("hidden");
}

async function enhanceOutputUi(mode) {
  materializeMermaidMounts(els.output);
  foldSections(els.output, mode);
  if (mode === "revision") transformRevisionFlashcards(els.output);
  await runMermaidOnOutput();
}

function getSelectedMode() {
  const r = document.querySelector('input[name="mode"]:checked');
  return r ? r.value : "explain";
}

function updateMarksVisibility() {
  els.marksWrap.classList.toggle("hidden", getSelectedMode() !== "exam");
}

function applyBodyModeFromRadios() {
  document.body.dataset.studymateMode = getSelectedMode();
}

function setLoading(isLoading) {
  els.generateBtn.disabled = isLoading;
  els.outputSection.setAttribute("aria-busy", isLoading ? "true" : "false");
  if (isLoading) {
    els.outputStatus.textContent = "Generating... please wait";
    els.outputStatus.classList.remove("hidden");
  } else {
    els.outputStatus.classList.add("hidden");
    els.outputStatus.textContent = "";
  }
}

function showLearningNudge(visible) {
  if (!els.learningNudge) return;
  els.learningNudge.classList.toggle("hidden", !visible);
}

function showError(message) {
  showLearningNudge(false);
  els.outputMeta.classList.add("hidden");
  els.outputSection.dataset.outputMode = "";
  els.output.innerHTML = `<p class="out-para out-block output-error">${escapeHtml(message)}</p>`;
}

async function callGroq(apiKey, prompt, imageParts, mode) {
  const useVision = imageParts.length > 0;
  const model = useVision ? VISION_MODEL : TEXT_MODEL;

  let userContent;
  if (!useVision) {
    userContent = prompt;
  } else {
    const examImg =
      mode === "exam"
        ? " For exam mode: explicitly tie figures to mark-scoring points (label what each image shows and why it matters)."
        : "";
    const intro =
      prompt +
      "\n\n[Images below were extracted from the user's attachments — use them with the text." +
      examImg +
      "]";
    userContent = [{ type: "text", text: intro }];
    for (const im of imageParts) {
      userContent.push({
        type: "image_url",
        image_url: { url: im.url },
      });
    }
  }

  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: userContent }],
    }),
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    const errMsg =
      data?.error?.message ||
      data?.message ||
      `Request failed (${res.status}). Check API key / model access.`;
    throw new Error(errMsg);
  }

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("Empty response from the model.");
  }
  return content.trim();
}

function persistFormState() {
  try {
    localStorage.setItem(STORAGE_INPUT, els.userInput.value);
    localStorage.setItem(STORAGE_MODE, getSelectedMode());
    localStorage.setItem(STORAGE_MARKS, els.marks.value);
  } catch (_) {}
}

function restoreFormState() {
  try {
    const input = localStorage.getItem(STORAGE_INPUT);
    const mode = localStorage.getItem(STORAGE_MODE);
    const marks = localStorage.getItem(STORAGE_MARKS);
    if (input != null) els.userInput.value = input;
    if (mode) {
      const radio = document.querySelector(`input[name="mode"][value="${mode}"]`);
      if (radio) radio.checked = true;
    }
    if (marks && ["2", "5", "10", "15"].includes(marks)) els.marks.value = marks;
  } catch (_) {}
  updateMarksVisibility();
  applyBodyModeFromRadios();
  updateModeMismatchTip();
}

function setupDragDrop() {
  const field = els.contentField;
  field.addEventListener("dragover", (e) => {
    e.preventDefault();
    field.classList.add("is-dragover");
  });
  field.addEventListener("dragleave", (e) => {
    if (!field.contains(e.relatedTarget)) field.classList.remove("is-dragover");
  });
  field.addEventListener("drop", (e) => {
    e.preventDefault();
    field.classList.remove("is-dragover");
    if (e.dataTransfer?.files?.length) addFilesFromList(e.dataTransfer.files);
  });
}

function wireOutputTools() {
  document.getElementById("btn-copy-output").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(els.output.innerText || "");
    } catch {
      /* ignore */
    }
  });
  document.getElementById("btn-expand-all").addEventListener("click", () => {
    els.output.querySelectorAll("details.out-fold").forEach((d) => {
      d.open = true;
    });
  });
  document.getElementById("btn-collapse-all").addEventListener("click", () => {
    els.output.querySelectorAll("details.out-fold").forEach((d) => {
      d.open = false;
    });
  });
}

function init() {
  configurePdfWorker();
  initMermaid();
  restoreFormState();
  renderAttachments();
  wireOutputTools();

  els.fileInput.addEventListener("change", () => {
    addFilesFromList(els.fileInput.files);
    els.fileInput.value = "";
  });

  els.attachmentList.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-remove]");
    if (!btn) return;
    removeAttachment(btn.getAttribute("data-remove"));
  });

  setupDragDrop();

  document.querySelectorAll('input[name="mode"]').forEach((r) => {
    r.addEventListener("change", () => {
      updateMarksVisibility();
      persistFormState();
      applyBodyModeFromRadios();
      updateModeMismatchTip();
    });
  });

  els.userInput.addEventListener("input", () => {
    persistFormState();
    updateModeMismatchTip();
  });
  els.marks.addEventListener("change", persistFormState);

  els.generateBtn.addEventListener("click", async () => {
    const combined = buildCombinedContent();
    const mode = getSelectedMode();
    const marks = els.marks.value;
    const images = collectImagesForApi();

    let apiKey;
    try {
      apiKey = resolveApiKey();
    } catch (e) {
      showError(e instanceof Error ? e.message : "Set API key.");
      return;
    }

    const validation = validateUserInput(combined);
    if (!validation.ok) {
      showError(validation.message);
      els.userInput.focus();
      return;
    }

    const rate = checkRateLimit();
    if (!rate.ok) {
      showError(rate.message);
      return;
    }

    const textForPrompt =
      combined || "[No text — use the attached images only to infer the task if possible.]";
    const prompt = buildPrompt(mode, textForPrompt, marks);

    setLoading(true);
    showLearningNudge(false);
    els.output.innerHTML = "";
    lastApiCallAt = Date.now();

    try {
      const reply = await callGroq(apiKey, prompt, images, mode);
      const parsed = formatOutputText(reply);
      const html = enforceOutputStructure(parsed, reply);
      els.output.innerHTML = html || `<pre class="out-pre out-block">${escapeHtml(reply)}</pre>`;
      setOutputChrome(mode);
      await enhanceOutputUi(mode);
      showLearningNudge(true);
    } catch (e) {
      showError(e instanceof Error ? e.message : "Request failed.");
    } finally {
      setLoading(false);
    }
  });
}

init();
