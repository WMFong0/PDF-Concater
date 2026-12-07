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
  errorLine.textContent = "";
  if (capEnabled.checked) capMB.focus();
});

// Keep glyph IDs stable. PDF character maps, widths and ToUnicode references
// can then continue to address the same glyphs in the smaller TrueType file.
function subsetTrueType(bytes, used) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x10000) return;
  const tables = new Map();
  for (let i = 0; i < view.getUint16(4); i++) {
    const entry = 12 + i * 16;
    const name = String.fromCharCode(...bytes.slice(entry, entry + 4));
    const offset = view.getUint32(entry + 8);
    const length = view.getUint32(entry + 12);
    if (offset + length > bytes.length) return;
    tables.set(name, { entry, offset, data: bytes.subarray(offset, offset + length) });
  }
  if (["CFF ", "fvar", "COLR", "SVG ", "sbix", "CBDT"].some(key => tables.has(key))) return;
  const head = tables.get("head"), loca = tables.get("loca"), glyf = tables.get("glyf");
  if (!head || !loca || !glyf || !tables.has("maxp")) return;
  const os2 = tables.get("OS/2");
  if (os2 && (view.getUint16(os2.offset + 8) & 0x0100)) return;
  const count = view.getUint16(tables.get("maxp").offset + 4);
  const long = view.getInt16(head.offset + 50) === 1;
  const stride = long ? 4 : 2;
  if (loca.data.length < (count + 1) * stride) return;
  const offsets = Array.from({ length: count + 1 }, (_, i) => long
    ? view.getUint32(loca.offset + i * stride) : 2 * view.getUint16(loca.offset + i * stride));
  if (offsets.some((n, i) => n > glyf.data.length || (i && n < offsets[i - 1]))) return;
  const keep = new Set([0, ...used]);
  for (const id of keep) {
    if (id >= count) return;
    const start = glyf.offset + offsets[id], end = glyf.offset + offsets[id + 1];
    if (start === end || view.getInt16(start) >= 0) continue;
    // Composite glyphs (e.g. accented letters) refer to other outlines.
    let at = start + 10, flags;
    do {
      if (at + 4 > end) return;
      flags = view.getUint16(at);
      keep.add(view.getUint16(at + 2));
      at += 4 + ((flags & 1) ? 4 : 2) + ((flags & 8) ? 2 : (flags & 64) ? 4 : (flags & 128) ? 8 : 0);
    } while (flags & 32);
  }
  let size = 0;
  const newLoca = new Uint8Array((count + 1) * stride);
  const locations = new DataView(newLoca.buffer);
  const chunks = [];
  for (let i = 0; i <= count; i++) {
    if (long) locations.setUint32(i * stride, size);
    else locations.setUint16(i * stride, size / 2);
    if (i < count && keep.has(i)) {
      const chunk = glyf.data.subarray(offsets[i], offsets[i + 1]);
      chunks.push(chunk);
      size += chunk.length;
    }
  }
  if (size >= glyf.data.length) return;
  glyf.data = new Uint8Array(size);
  let cursor = 0;
  for (const chunk of chunks) { glyf.data.set(chunk, cursor); cursor += chunk.length; }
  loca.data = newLoca;
  // A signature for the whole original font cannot describe a subset.
  if (tables.has("DSIG")) tables.get("DSIG").data = Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 0);
  head.data = head.data.slice();
  head.data.fill(0, 8, 12);
  const headerSize = 12 + tables.size * 16;
  const total = [...tables.values()].reduce((n, t) => n + Math.ceil(t.data.length / 4) * 4, headerSize);
  const result = new Uint8Array(total);
  result.set(bytes.subarray(0, headerSize));
  const resultView = new DataView(result.buffer);
  function checksum(start, end) {
    let sum = 0;
    for (let i = start; i < end; i += 4) sum = (sum + resultView.getUint32(i)) >>> 0;
    return sum;
  }
  cursor = headerSize;
  for (const table of tables.values()) {
    table.offset = cursor;
    result.set(table.data, cursor);
    const end = cursor + Math.ceil(table.data.length / 4) * 4;
    resultView.setUint32(table.entry + 4, checksum(cursor, end));
    resultView.setUint32(table.entry + 8, cursor);
    resultView.setUint32(table.entry + 12, table.data.length);
    cursor = end;
  }
  resultView.setUint32(head.offset + 8, (0xb1b0afba - checksum(0, total)) >>> 0);
  return result;
}

function inspectPageResources(doc, lib) {
  const { PDFName, PDFArray, PDFNumber, PDFHexString, PDFString } = lib;
  const name = PDFName.of;
  const fonts = new Map(), images = new Map();
  // Operands can contain nested strings, escapes and arrays. Use the same
  // PDF object parser as the merger rather than searching content as text.
  const visitedForms = new Set();
  function inspect(contents, resources, unit, initialMatrix, initialFont) {
    if (!contents) return;
    const streams = contents instanceof PDFArray ? contents.asArray() : [contents];
    const stack = [];
    let font = initialFont, matrix = initialMatrix, args = [];
    for (const stream of streams) {
      const bytes = lib.decodePDFRawStream(doc.context.lookup(stream)).decode();
      const parser = lib.PDFObjectParser.forBytes(bytes, doc.context);
      const reader = parser.bytes;
      while (!reader.done()) {
        parser.skipWhitespaceAndComments();
        if (reader.done()) break;
        if (!/[A-Za-z'"]/.test(String.fromCharCode(reader.peek()))) {
          args.push(parser.parseObject());
          continue;
        }
        let op = "";
        while (!reader.done() && /[A-Za-z0-9*'"]/.test(String.fromCharCode(reader.peek()))) {
          op += String.fromCharCode(reader.next());
        }
        if (op === "BI") throw Error("Inline image"); // Its binary data is not a token stream.
        if (op === "q") stack.push([font, matrix]);
        if (op === "Q") [font, matrix] = stack.pop();
        if (op === "Tf") font = resources.lookup(name("Font")).lookup(args[0]);
        if (op === "gs") {
          const stateFont = resources.lookup(name("ExtGState")).lookup(args[0]).lookup(name("Font"));
          if (stateFont) font = stateFont.lookup(0);
        }
        if (["Tj", "TJ", "'", '"'].includes(op)) {
          const string = args.at(-1);
          const parts = string instanceof PDFArray ? string.asArray() : [string];
          if (font?.lookup(name("Encoding"))?.toString().match(/^\/Identity-[HV]$/)) {
            if (!fonts.has(font)) fonts.set(font, new Set());
            for (const part of parts) {
              if (part instanceof PDFNumber) continue;
              const codes = part instanceof PDFHexString
                ? lib.PDFHexString.of(part.asString().replace(/\s/g, "")).asBytes()
                : part instanceof PDFString ? part.asBytes() : null;
              if (!codes || codes.length % 2) throw Error("Unsupported character encoding");
              for (let i = 0; i < codes.length; i += 2) fonts.get(font).add(256 * codes[i] + codes[i + 1]);
            }
          }
        }
        if (op === "cm") {
          matrix = multiply(matrix, args.map(n => n.asNumber()));
        }
        if (op === "Do") {
          const ref = resources.lookup(name("XObject")).get(args[0]);
          const stream = doc.context.lookup(ref);
          if (stream.dict.get(name("Subtype"))?.toString() === "/Form") {
            if (visitedForms.has(ref) || visitedForms.size > 32) throw Error("Recursive form");
            const transform = stream.dict.lookup(name("Matrix"))?.asArray().map(n => n.asNumber()) || [1,0,0,1];
            visitedForms.add(ref);
            inspect(stream, stream.dict.lookup(name("Resources")) || resources, unit,
              multiply(matrix, transform), font);
            visitedForms.delete(ref);
          }
          if (stream.dict.get(name("Subtype"))?.toString() === "/Image") {
            const size = images.get(ref) || [0, 0];
            size[0] = Math.max(size[0], unit * Math.hypot(matrix[0], matrix[1]));
            size[1] = Math.max(size[1], unit * Math.hypot(matrix[2], matrix[3]));
            images.set(ref, size);
          }
        }
        args = [];
      }
    }
  }
  function multiply([x,y,z,w], [a,b,c,d]) {
    return [x*a+z*b, y*a+w*b, x*c+z*d, y*c+w*d];
  }
  for (const page of doc.getPages()) {
    const unit = page.node.lookup(name("UserUnit"))?.asNumber() || 1;
    inspect(page.node.Contents(), page.node.Resources(), unit, [1,0,0,1]);
  }
  return { fonts, images };
}

function subsetFonts(doc, lib, usage) {
  const name = lib.PDFName.of;
  const programs = new Map();
  for (const [font, codes] of usage) {
    const descendant = font.lookup(name("DescendantFonts"))?.lookup(0);
    if (descendant?.get(name("Subtype"))?.toString() !== "/CIDFontType2") continue;
    const descriptor = descendant.lookup(name("FontDescriptor"));
    const ref = descriptor?.get(name("FontFile2"));
    if (!ref) continue;
    const mapping = descendant.lookup(name("CIDToGIDMap"));
    if (mapping && mapping.toString() !== "/Identity" && !(mapping instanceof lib.PDFRawStream)) continue;
    const gids = new Set();
    const map = mapping instanceof lib.PDFRawStream ? lib.decodePDFRawStream(mapping).decode() : null;
    for (const code of codes) {
      gids.add(map ? (map[2*code] || 0) * 256 + (map[2*code+1] || 0) : code);
    }
    programs.set(ref, { gids, descriptor, descendant, font });
  }
  // Another font can address the same program using a different encoding.
  // Leave shared programs intact unless the mapping is unambiguous.
  const dicts = doc.context.enumerateIndirectObjects().map(([, obj]) => obj).filter(obj => obj instanceof lib.PDFDict);
  for (const [ref, { gids, descriptor, descendant, font }] of programs) {
    if (dicts.filter(d => d.get(name("FontFile2")) === ref).length !== 1 ||
        dicts.filter(d => d.lookup(name("FontDescriptor")) === descriptor).length !== 1 ||
        dicts.some(d => d !== font && d.lookup(name("DescendantFonts"))?.lookup(0) === descendant)) continue;
    try {
      const original = doc.context.lookup(ref);
      const reduced = subsetTrueType(lib.decodePDFRawStream(original).decode(), gids);
      if (!reduced) continue;
      const replacement = doc.context.flateStream(reduced, { Length1: reduced.length });
      if (replacement.contents.length < original.contents.length) doc.context.assign(ref, replacement);
    } catch { /* Leave unsupported TrueType programs intact. */ }
  }
}

function removeMetadata(doc, lib) {
  const context = doc.context;
  delete context.trailerInfo.Info;
  const visited = new Set(), reachable = new Set();
  function visit(obj) {
    if (!obj || visited.has(obj)) return;
    visited.add(obj);
    if (obj instanceof lib.PDFRef) {
      reachable.add(obj);
      visit(context.lookup(obj));
    } else if (obj instanceof lib.PDFRawStream) visit(obj.dict);
    else if (obj instanceof lib.PDFArray) obj.asArray().forEach(visit);
    else if (obj instanceof lib.PDFDict) {
      // Only remove these keys on their owning object, never from a resource
      // name dictionary (a font or image may itself be named /Metadata).
      if (obj === doc.catalog || obj.has(lib.PDFName.of("Type")) || obj.has(lib.PDFName.of("Subtype"))) {
        const metadata = obj.lookup(lib.PDFName.of("Metadata"));
        if (metadata instanceof lib.PDFRawStream && metadata.dict.get(lib.PDFName.of("Type"))?.toString() === "/Metadata")
          obj.delete(lib.PDFName.of("Metadata"));
      }
      if (obj.get(lib.PDFName.of("Type"))?.toString() === "/Page") obj.delete(lib.PDFName.of("Thumb"));
      for (const [, value] of obj.entries()) visit(value);
    }
  }
  visit(context.trailerInfo.Root);
  for (const [ref] of context.enumerateIndirectObjects()) if (!reachable.has(ref)) context.delete(ref);
}

function compressStreams(doc, lib) {
  const name = lib.PDFName.of;
  for (const [ref, stream] of doc.context.enumerateIndirectObjects()) {
    if (!(stream instanceof lib.PDFRawStream) || stream.dict.has(name("Filter")) ||
        stream.dict.has(name("F")) || stream.contents.length < 64) continue;
    const compressed = doc.context.flateStream(stream.contents);
    if (compressed.contents.length + 20 >= stream.contents.length) continue;
    const dict = stream.dict.clone();
    dict.set(name("Filter"), name("FlateDecode"));
    doc.context.assign(ref, lib.PDFRawStream.of(dict, compressed.contents));
  }
}

async function downsampleImage(doc, lib, ref, points, original, dpi, quality) {
  const name = lib.PDFName.of, dict = original.dict;
  const field = key => dict.lookup(name(key));
  const color = field("ColorSpace")?.toString();
  if (["SMask","Mask","ImageMask","Decode","DecodeParms","SMaskInData","Alternates","F"].some(k => dict.has(name(k))) ||
      !["/DeviceRGB","/DeviceGray"].includes(color) || field("BitsPerComponent")?.asNumber() !== 8) return;
  const width = field("Width").asNumber(), height = field("Height").asNumber();
  const scale = Math.min(1, Math.max(points[0]*dpi/(72*width), points[1]*dpi/(72*height)));
  if (!(scale > 0 && scale < 1) || width*height > 32000000) return;
  const filter = field("Filter")?.toString();
  const canvas = document.createElement("canvas");
  let source;
  try {
    if (filter === "/DCTDecode") {
      source = await createImageBitmap(new Blob([original.contents], { type: "image/jpeg" }), { imageOrientation: "none" });
      if (source.width !== width || source.height !== height) return;
    } else if (!filter || filter === "/FlateDecode") {
      const components = color === "/DeviceRGB" ? 3 : 1;
      const pixels = lib.decodePDFRawStream(original).decode();
      if (pixels.length !== width*height*components) return;
      source = document.createElement("canvas");
      source.width = width; source.height = height;
      const ctx = source.getContext("2d");
      const image = ctx.createImageData(width, height);
      for (let i = 0, j = 0; i < pixels.length; i += components, j += 4) {
        image.data[j] = pixels[i];
        image.data[j+1] = pixels[i + (components === 3 ? 1 : 0)];
        image.data[j+2] = pixels[i + (components === 3 ? 2 : 0)];
        image.data[j+3] = 255;
      }
      ctx.putImageData(image, 0, 0);
    } else return;
    canvas.width = Math.ceil(width*scale); canvas.height = Math.ceil(height*scale);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const jpeg = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
    if (!jpeg || jpeg.type !== "image/jpeg" || jpeg.size >= original.contents.length) return;
    const updated = dict.clone();
    updated.set(name("ColorSpace"), name("DeviceRGB"));
    updated.set(name("Filter"), name("DCTDecode"));
    updated.set(name("Width"), lib.PDFNumber.of(canvas.width));
    updated.set(name("Height"), lib.PDFNumber.of(canvas.height));
    doc.context.assign(ref, lib.PDFRawStream.of(updated, new Uint8Array(await jpeg.arrayBuffer())));
  } finally {
    canvas.width = canvas.height = 0;
    if (source?.close) source.close();
    else if (source) source.width = source.height = 0;
  }
}

async function fitToLimit(bytes, limit, current) {
  const lib = window.PDFLib;
  const doc = await lib.PDFDocument.load(bytes, { updateMetadata: false });
  let smallest = bytes.length;
  function progress(message) {
    if (session !== current) throw new Error("Merge cancelled.");
    statusLine.textContent = message;
  }
  async function check() {
    const candidate = await doc.save({ useObjectStreams: true });
    smallest = Math.min(smallest, candidate.length);
    return candidate.length <= limit ? candidate : null;
  }
  progress("Level 1 of 4 · Subsetting embedded fonts…");
  let usage = { fonts: new Map(), images: new Map() };
  const objects = doc.context.enumerateIndirectObjects();
  // Patterns and alternate appearances may use a font or image at a size
  // not visible from the page operators. Protect those shared resources.
  const nested = objects.some(([, obj]) => {
    const dict = obj.dict instanceof lib.PDFDict ? obj.dict : obj;
    if (!(dict instanceof lib.PDFDict)) return false;
    return dict.get(lib.PDFName.of("Subtype"))?.toString() === "/Type3" ||
      ["PatternType","AP","CharProcs","AcroForm","G"].some(key => dict.has(lib.PDFName.of(key)));
  });
  if (!nested) {
    try { usage = inspectPageResources(doc, lib); subsetFonts(doc, lib, usage.fonts); }
    catch { /* Unsupported content can still use the following lossless levels. */ }
  }
  let candidate = await check();
  if (candidate) return candidate;
  progress("Level 2 of 4 · Removing redundant metadata and thumbnails…");
  removeMetadata(doc, lib);
  candidate = await check();
  if (candidate) return candidate;
  progress("Level 3 of 4 · Compressing PDF objects and streams…");
  compressStreams(doc, lib);
  candidate = await check();
  if (candidate) return candidate;
  const originals = [...usage.images].map(([ref, size]) => [ref, size, doc.context.lookup(ref)]);
  for (const [dpi, quality] of [[300,.95], [240,.94], [200,.92], [180,.91], [150,.90]]) {
    progress("Level 4 of 4 · Downsampling embedded images to " + dpi + " dpi…");
    for (const [ref, size, original] of originals) {
      if (session !== current) throw new Error("Merge cancelled.");
      try { await downsampleImage(doc, lib, ref, size, original, dpi, quality); }
      catch { /* Unsupported image encodings keep their existing stream. */ }
    }
    if (!originals.length) break;
    candidate = await check();
    if (candidate) return candidate;
  }
  throw new Error("The smallest result was " + smallest.toLocaleString() +
    " bytes. Increase the cap to keep text, vector graphics and image detail.");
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
