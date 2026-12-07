"use strict";

const byId = id => document.getElementById(id);
const queue = [];
const downloads = new Set();
const drop = byId("drop");
const input = byId("files");
const list = byId("queue");
const merge = byId("merge");
const statusLine = byId("status");
const errorLine = byId("error");
let busy = false;
let session = 0;
let dragDepth = 0;
let engineRequest;
//dsads
function loadEngine() {
  if (window.PDFLib) return Promise.resolve(window.PDFLib);
  if (!engineRequest) {
    engineRequest = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "./vendor/pdf-lib.min.js";
      script.onload = () => resolve(window.PDFLib);
      script.onerror = () => {
        engineRequest = undefined;
        reject(new Error("The PDF engine could not load. Reload the page and try again."));
      };
      document.head.append(script);
    });
  }
  return engineRequest;
}

const capEnabled = byId("capEnabled");
const capMB = byId("capMB");

capEnabled.addEventListener("change", () => {
  byId("capOptions").hidden = !capEnabled.checked;
  errorLine.textContent = "";
  if (capEnabled.checked) capMB.focus();
});

async function loadRenderer() {
  if (!window.pdfjsLib) {
    await new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "./vendor/pdfjs/pdf.min.js";
      script.onload = resolve;
      script.onerror = () => reject(new Error("Could not load the PDF size optimizer. Please retry."));
      document.head.append(script);
    });
  }
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = "./vendor/pdfjs/pdf.worker.min.js";
  return window.pdfjsLib;
}

// Profiles are ordered from highest to lowest fidelity. Measure the actual PDF
// for each candidate because JPEG byte sizes depend on page content.
const qualityProfiles = [
  [240, .95], [210, .92], [180, .89], [160, .85], [144, .80],
  [128, .75], [110, .70], [96, .65], [84, .60], [72, .55],
  [60, .48], [48, .40], [36, .32]
];

async function renderCandidate(source, dpi, quality, limit, current) {
  const output = await window.PDFLib.PDFDocument.create();
  let imageBytes = 0;
  for (let i = 1; i <= source.numPages; i++) {
    if (session !== current) throw new Error("Merge cancelled.");
    const page = await source.getPage(i);
    const canvas = document.createElement("canvas");
    try {
      const box = page.getViewport({ scale: 1 });
      // Bound the per-page pixel buffer on small devices and oversized pages.
      const scale = Math.min(dpi / 72, Math.sqrt(8000000 / (box.width * box.height)),
        4096 / Math.max(box.width, box.height));
      const view = page.getViewport({ scale });
      canvas.width = Math.ceil(view.width);
      canvas.height = Math.ceil(view.height);
      await page.render({
        canvasContext: canvas.getContext("2d", { alpha: false }),
        viewport: view, background: "white"
      }).promise;
      const jpeg = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
      if (!jpeg || jpeg.type !== "image/jpeg") throw new Error("This browser could not encode the PDF pages.");
      imageBytes += jpeg.size;
      if (imageBytes > limit) return null;
      const image = await output.embedJpg(await jpeg.arrayBuffer());
      output.addPage([box.width, box.height]).drawImage(image, { width: box.width, height: box.height });
    } finally {
      canvas.width = canvas.height = 0;
      page.cleanup();
    }
  }
  const bytes = await output.save();
  return bytes.length <= limit ? bytes : null;
}

async function fitToLimit(bytes, limit, current) {
  const renderer = await loadRenderer();
  const task = renderer.getDocument({ data: bytes, isEvalSupported: false, stopAtErrors: true });
  try {
    const source = await task.promise;
    for (const [dpi, quality] of qualityProfiles) {
      if (session !== current) throw new Error("Merge cancelled.");
      statusLine.textContent = "Checking compressed size at " + dpi + " dpi…";
      const candidate = await renderCandidate(source, dpi, quality, limit, current);
      if (candidate) return candidate;
    }
    throw new Error("These pages could not fit within the chosen size. Increase the limit and try again.");
  } finally {
    await task.destroy();
  }
}

function formatSize(bytes) {
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(Math.floor(Math.log10(Math.max(bytes, 1)) / 3), units.length - 1);
  return Number((bytes / 1000 ** index).toFixed(1)) + " " + units[index];
}

function queueButton(label, symbol, file, disabled, activate) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = symbol;
  button.title = label;
  button.setAttribute("aria-label", label + " — " + file.name);
  button.disabled = busy || disabled;
  button.addEventListener("click", activate);
  return button;
}

function editQueue(index, delta) {
  if (busy) return;
  const [file] = queue.splice(index, 1);
  if (delta) queue.splice(index + delta, 0, file);
  errorLine.textContent = "";
  render();
  const nextRow = list.children[Math.min(index + delta, queue.length - 1)];
  const sameAction = nextRow?.querySelectorAll("button")[delta < 0 ? 0 : delta > 0 ? 1 : 2];
  const focusTarget = sameAction && !sameAction.disabled ? sameAction : nextRow?.querySelector("button:enabled");
  (focusTarget || input).focus();
  statusLine.textContent = delta
    ? file.name + " moved to position " + (index + delta + 1) + " of " + queue.length + "."
    : file.name + " removed. " + queue.length + " documents remaining.";
}

function render() {
  const rows = queue.map((file, index) => {
    const item = document.createElement("li");
    const row = document.createElement("div");
    const details = document.createElement("div");
    const size = document.createElement("small");
    const controls = document.createElement("div");
    row.className = "row";
    details.className = "details";
    controls.className = "controls";
    size.textContent = formatSize(file.size);
    details.append(file.name, size);
    controls.append(
      queueButton("Move up", "↑", file, index === 0, () => editQueue(index, -1)),
      queueButton("Move down", "↓", file, index === queue.length - 1, () => editQueue(index, 1)),
      queueButton("Remove", "Remove", file, false, () => editQueue(index, 0))
    );
    row.append(details, controls);
    item.append(row);
    return item;
  });
  list.replaceChildren(...rows);
  byId("empty").hidden = queue.length > 0;
  byId("count").textContent = byId("total").textContent = queue.length;
  byId("size").textContent = formatSize(queue.reduce((total, file) => total + file.size, 0));
  input.disabled = byId("filename").disabled = busy;
  capEnabled.disabled = capMB.disabled = busy;
  merge.disabled = busy || queue.length < 2;
  byId("actionText").textContent = busy ? "Merging…" : "Merge PDFs";
  byId("actionIcon").textContent = busy ? "" : "↓";
  byId("actionIcon").classList.toggle("spinner", busy);
}

function addFiles(files) {
  if (busy || !files.length) return;
  const accepted = files.filter(file => /\.pdf$/i.test(file.name) || file.type === "application/pdf");
  queue.push(...accepted);
  const skipped = files.length - accepted.length;
  errorLine.textContent = skipped ? "Skipped " + skipped + " non-PDF file(s)." : "";
  render();
  statusLine.textContent = queue.length < 2
    ? "Choose " + (queue.length ? "one more PDF." : "at least two PDFs to merge.")
    : queue.length + " documents ready to merge in the order shown.";
}

input.addEventListener("change", () => {
  addFiles(Array.from(input.files));
  input.value = "";
});

function isFileDrag(event) {
  return Array.from(event.dataTransfer.types).includes("Files");
}

for (const type of ["dragover", "drop"]) {
  window.addEventListener(type, event => {
    if (isFileDrag(event)) event.preventDefault();
  });
}

drop.addEventListener("dragenter", event => {
  if (!busy && isFileDrag(event)) {
    event.preventDefault();
    dragDepth++;
    drop.classList.add("over");
  }
});
drop.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) drop.classList.remove("over");
});
drop.addEventListener("drop", event => {
  event.preventDefault();
  dragDepth = 0;
  drop.classList.remove("over");
  addFiles(Array.from(event.dataTransfer.files));
});

function revoke(url) {
  if (downloads.delete(url)) URL.revokeObjectURL(url);
}

function download(bytes) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
  downloads.add(url);
  const link = document.createElement("a");
  const name = byId("filename").value.trim().replace(/\.pdf$/i, "").replace(/[\\/:*?"<>|]/g, "-");
  link.download = (name || "merged-document") + ".pdf";
  link.href = url;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => revoke(url), 60000);
}

merge.addEventListener("click", async () => {
  if (busy || queue.length < 2) return;
  const limit = capEnabled.checked ? Math.floor(capMB.valueAsNumber * 1000000) : Infinity;
  if (capEnabled.checked && (!Number.isSafeInteger(limit) || limit < 1)) {
    errorLine.textContent = "Enter a positive maximum size in MB (at least one byte).";
    capMB.focus();
    return;
  }
  const current = session;
  busy = true;
  errorLine.textContent = "";
  statusLine.textContent = "Preparing your documents…";
  render();
  try {
    const { PDFDocument } = await loadEngine();
    const result = await PDFDocument.create();
    for (const [index, file] of queue.entries()) {
      if (current !== session) return;
      statusLine.textContent = "Merging document " + (index + 1) + " of " + queue.length + "…";
      try {
        const source = await PDFDocument.load(await file.arrayBuffer());
        if (!source.getPageCount()) throw new Error("Empty document");
        const pages = await result.copyPages(source, source.getPageIndices());
        pages.forEach(page => result.addPage(page));
      } catch (error) {
        const reason = /encrypt|password/i.test(error.message)
          ? " is password-protected. Replace it with an unlocked copy."
          : " could not be read. Remove it or replace it with a valid PDF.";
        throw new Error("“" + file.name + "”" + reason);
      }
    }
    let bytes = await result.save();
    if (current !== session) return;
    if (bytes.length > limit) bytes = await fitToLimit(bytes, limit, current);
    if (current !== session) return;
    download(bytes);
    statusLine.textContent = "Download started. Your merged PDF contains " + result.getPageCount() + " pages (" + formatSize(bytes.length) + ").";
  } catch (error) {
    if (current === session) {
      statusLine.textContent = "Merge stopped. Your file order has been kept.";
      errorLine.textContent = error.message || "Unable to merge these documents.";
    }
  } finally {
    if (current === session) {
      busy = false;
      render();
      if (document.activeElement === document.body) merge.focus();
    }
  }
});

window.addEventListener("pagehide", () => {
  session++;
  capEnabled.checked = false;
  capMB.value = "5";
  byId("capOptions").hidden = true;
  queue.length = 0;
  downloads.forEach(revoke);
  busy = false;
  dragDepth = 0;
  drop.classList.remove("over");
  input.value = "";
  byId("filename").value = "merged-document";
  errorLine.textContent = "";
  statusLine.textContent = "Choose at least two PDFs to merge.";
  render();
});

// GitHub Pages exposes the owner and project name in its default site URL.
if (location.hostname.endsWith(".github.io")) {
  const owner = location.hostname.slice(0, -".github.io".length);
  const path = location.pathname.split("/").filter(Boolean);
  const project = path[0] && path[0] !== "index.html" ? path[0] : location.hostname;
  byId("repo").href = "https://github.com/" + owner + "/" + project;
  byId("repo").textContent = "Project repository ↗";
}
