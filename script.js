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
    const bytes = await result.save();
    if (current !== session) return;
    download(bytes);
    statusLine.textContent = "Download started. Your merged PDF contains " + result.getPageCount() + " pages.";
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
