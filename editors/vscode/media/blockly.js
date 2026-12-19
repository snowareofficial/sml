import * as core from "../src/blockly-core.mjs";
import {
  computeLayout, buildColumns, labelOf, contentBBox, exportGeometry, wrapExportSvg, MAX_EXPORT_DIM,
} from "./blockly-layout.mjs";

const api = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
const SVG_NS = "http://www.w3.org/2000/svg";

const stage = document.getElementById("stage");
const svg = document.getElementById("tree");
const tabs = document.getElementById("tabs");
const emptyHint = document.getElementById("empty-hint");
const errorHint = document.getElementById("error-hint");
const errorTemplate = errorHint.textContent;
const modeButton = document.getElementById("btn-mode");
const forkButton = document.getElementById("btn-fork");
const clearButton = document.getElementById("btn-clear");
const exportSvgButton = document.getElementById("btn-export-svg");
const exportPngButton = document.getElementById("btn-export-png");
const tabTemplate = document.getElementById("tab-template");

let panelState = core.deserialize(api && typeof api.getState === "function" ? api.getState() : null);
let value = null;
let locations = new Map();
let currentError = null;
let lastLayout = null;
let lastMode = "LrScroll";
let hasTree = false;
let seq = 0;

function setExportEnabled(on) {
  exportSvgButton.disabled = !on;
  exportPngButton.disabled = !on;
}

function persist() {
  if (api && typeof api.setState === "function") api.setState(core.serialize(panelState));
}

function post(type, extra) {
  if (api && typeof api.postMessage === "function") api.postMessage({ type, ...extra });
}

function activeView() {
  return panelState.views.find((v) => v.id === panelState.activeId) || null;
}

function replaceView(view) {
  panelState = { ...panelState, views: panelState.views.map((v) => (v.id === view.id ? view : v)) };
}

function afterStateChange() {
  persist();
  post("state", { state: core.serialize(panelState) });
  render();
}

function nextId() {
  seq += 1;
  return `view-${Date.now().toString(36)}-${seq}`;
}

function samePath(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function truncate(label, width) {
  const text = String(label);
  const max = Math.max(1, Math.floor(width / 8));
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function svgEl(name, attrs) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, String(v));
  return el;
}

function renderToolbar() {
  const v = activeView();
  if (v) {
    for (const span of modeButton.querySelectorAll("[data-mode]")) {
      span.hidden = span.dataset.mode !== v.mode;
    }
  }
  tabs.replaceChildren();
  panelState.views.forEach((view, i) => {
    const node = tabTemplate.content.firstElementChild.cloneNode(true);
    node.dataset.id = view.id;
    node.classList.toggle("active", view.id === panelState.activeId);
    node.querySelector(".tab-index").textContent = String(i + 1);
    node.addEventListener("click", () => {
      panelState = core.setActive(panelState, view.id);
      afterStateChange();
    });
    node.querySelector(".tab-close").addEventListener("click", (event) => {
      event.stopPropagation();
      panelState = core.closeView(panelState, view.id);
      afterStateChange();
    });
    tabs.append(node);
  });
}

function render() {
  if (panelState.views.length === 0) {
    const id = nextId();
    panelState = { ...panelState, views: [core.createView({ id })], activeId: id };
    persist();
  }
  renderToolbar();
  svg.replaceChildren();

  const v = activeView();
  const columns = v && value ? buildColumns(value, v) : [];
  errorHint.hidden = !currentError;
  if (currentError) {
    errorHint.textContent = errorTemplate
      .replace("{0}", String(currentError.kind || "error"))
      .replace("{1}", String(currentError.pos ?? 0));
  }
  emptyHint.hidden = !!currentError || (!!v && columns.length !== 0);
  hasTree = false;
  setExportEnabled(false);
  if (!v || columns.length === 0) return;

  const pw = Math.max(1, stage.clientWidth || 0);
  const ph = Math.max(1, stage.clientHeight || 0);
  const layout = computeLayout(columns.map((c) => c.items.length), pw, ph, v.mode);
  lastLayout = layout;
  lastMode = v.mode;
  hasTree = true;
  setExportEnabled(true);
  const svgWidth = v.mode === "LrScroll" ? Math.max(layout.totalWidth, pw) : pw;
  svg.setAttribute("width", String(svgWidth));
  svg.setAttribute("height", String(ph));
  svg.setAttribute("viewBox", `0 0 ${svgWidth} ${ph}`);

  const defs = svgEl("defs");
  const tree = svgEl("g", { transform: `scale(${layout.k})` });
  svg.append(defs, tree);

  layout.columns.forEach((col, c) => {
    col.blocks.forEach((rect, i) => {
      const item = columns[c].items[i];
      const clipId = `clip-${c}-${i}`;
      const clip = svgEl("clipPath", { id: clipId });
      clip.append(svgEl("rect", { x: rect.x, y: rect.y, width: rect.width, height: rect.height }));
      defs.append(clip);

      const g = svgEl("g", {
        class: "block",
        "data-path": JSON.stringify(item.path),
        "data-depth": String(item.depth),
      });
      if (samePath(col.selectedPath, item.path)) g.classList.add("selected");
      else if (core.isDimmed(v, item.path)) g.classList.add("dimmed");
      g.append(svgEl("rect", { x: rect.x, y: rect.y, width: rect.width, height: rect.height }));

      const text = svgEl("text", {
        x: rect.x + 6,
        y: rect.y + rect.height / 2,
        "clip-path": `url(#${clipId})`,
        "dominant-baseline": "middle",
      });
      text.textContent = truncate(labelOf(item.value), Math.max(0, rect.width - 12));
      const title = svgEl("title");
      const loc = locations.get(JSON.stringify(item.path));
      title.textContent = loc ? `${text.textContent} @${loc.valuePos}` : text.textContent;
      g.append(text, title);

      g.addEventListener("click", () => onSelect(item.path));
      g.addEventListener("dblclick", () => onJump(item.path));
      tree.append(g);
    });
  });
}

function inlineExportStyles(root) {
  for (const g of root.querySelectorAll("g.block")) {
    const selected = g.classList.contains("selected");
    const dimmed = g.classList.contains("dimmed");
    const rect = g.querySelector("rect");
    if (rect) {
      rect.setAttribute("fill", selected ? "#094771" : "#252526");
      rect.setAttribute("stroke", selected ? "#ffffff" : "#454545");
      rect.setAttribute("stroke-width", "1");
    }
    if (dimmed) g.setAttribute("opacity", "0.3");
    const text = g.querySelector("text");
    if (text) {
      text.setAttribute("fill", selected ? "#ffffff" : "#cccccc");
      text.setAttribute("font-size", "12");
      text.setAttribute("font-family", "sans-serif, system-ui, Segoe UI, sans-serif");
    }
  }
  return root;
}

function buildExportSvg() {
  if (!hasTree || !lastLayout) return null;
  const geometry = exportGeometry(contentBBox(lastLayout, lastMode));
  if (!geometry) return null;
  if (geometry.width > MAX_EXPORT_DIM || geometry.height > MAX_EXPORT_DIM) {
    post("exportError", { reason: "too-large" });
    return null;
  }
  const out = document.createElementNS(SVG_NS, "svg");
  for (const child of svg.children) {
    if (child.tagName === "defs" || (child.tagName === "g" && child.getAttribute("transform"))) {
      out.append(child.cloneNode(true));
    }
  }
  inlineExportStyles(out);
  const serializer = new XMLSerializer();
  const inner = [...out.childNodes].map((node) => serializer.serializeToString(node)).join("");
  return wrapExportSvg(inner, geometry);
}

function onExportSvg() {
  const text = buildExportSvg();
  if (text) post("exportSvg", { data: text });
}

async function onExportPng() {
  const text = buildExportSvg();
  if (!text) return;
  const geometry = exportGeometry(contentBBox(lastLayout, lastMode));
  if (!geometry) return;
  let url = null;
  try {
    const blob = new Blob([text], { type: "image/svg+xml;charset=utf-8" });
    url = URL.createObjectURL(blob);
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error("load-failed"));
      image.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = geometry.width;
    canvas.height = geometry.height;
    if (canvas.width > MAX_EXPORT_DIM || canvas.height > MAX_EXPORT_DIM) throw new Error("too-large");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("encode-failed");
    ctx.drawImage(image, 0, 0, geometry.width, geometry.height);
    const dataUrl = canvas.toDataURL("image/png");
    const prefix = "data:image/png;base64,";
    if (!dataUrl || !dataUrl.startsWith(prefix)) throw new Error("encode-failed");
    post("exportPng", { data: dataUrl.slice(prefix.length) });
  } catch (error) {
    const reason = error && error.message === "load-failed" ? "load-failed"
      : error && error.message === "too-large" ? "too-large" : "encode-failed";
    post("exportError", { reason });
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
}

function onSelect(path) {
  const v = activeView();
  if (!v) return;
  replaceView(core.select(v, path));
  afterStateChange();
}

function onJump(path) {
  post("jump", { path });
}

function onMode() {
  const v = activeView();
  if (!v) return;
  replaceView(core.setMode(v, v.mode === "LrScroll" ? "FullScreen" : "LrScroll"));
  afterStateChange();
}

function onFork() {
  if (!activeView()) return;
  panelState = core.fork(panelState, nextId());
  afterStateChange();
}

modeButton.addEventListener("click", onMode);
forkButton.addEventListener("click", onFork);
clearButton.addEventListener("click", () => onSelect([]));
exportSvgButton.addEventListener("click", onExportSvg);
exportPngButton.addEventListener("click", onExportPng);

stage.addEventListener("scroll", () => {
  const v = activeView();
  if (!v || v.mode !== "LrScroll") return;
  const next = core.setScrollX(v, stage.scrollLeft);
  if (next !== v) {
    replaceView(next);
    persist();
  }
});

window.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "render") {
    value = msg.value === undefined ? null : msg.value;
    locations = new Map(Array.isArray(msg.locations) ? msg.locations : []);
    currentError = msg.error || null;
    if (msg.state !== undefined) panelState = core.deserialize(msg.state);
    render();
  } else if (msg.type === "state") {
    panelState = core.deserialize(msg.state);
    render();
  }
});

render();
post("ready");
