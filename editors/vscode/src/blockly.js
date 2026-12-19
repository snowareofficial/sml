// smlite 只读方块树 Webview：panel 管理、消息路由、文档绑定与持久化。
// 仅绑定 smlite 文档；SML 的诊断 / 命令 / provider 一律不碰。

const vscode = require("vscode");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const VIEW_TYPE = "smlite.blockly";
const COMMAND = "smlite.openBlockly";
const DEBOUNCE_MS = 180;

let parser = null;
let core = null;
let idSeq = 0;

async function ensureParser() {
  if (!parser) parser = await import("./smlite-parse.mjs");
  return parser;
}

async function ensureCore() {
  if (!core) core = await import("./blockly-core.mjs");
  return core;
}

const panels = new Map(); // documentUri -> entry
const timers = new Map(); // documentUri -> timeout

function nextId() {
  idSeq += 1;
  return `view-${Date.now().toString(36)}-${idSeq}`;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function fill(html, map) {
  for (const [key, value] of Object.entries(map)) html = html.split(key).join(value);
  return html;
}

function buildHtml(panel, context, L, nonce) {
  const template = fs.readFileSync(path.join(context.extensionPath, "media", "blockly.html"), "utf-8");
  const scriptUri = panel.webview.asWebviewUri(
    vscode.Uri.file(path.join(context.extensionPath, "media", "blockly.js"))
  ).toString();
  return fill(template, {
    "{{CSP_SOURCE}}": escapeHtml(panel.webview.cspSource),
    "{{NONCE}}": escapeHtml(nonce),
    "{{SCRIPT_URI}}": escapeHtml(scriptUri),
    "{{MODE_LR}}": escapeHtml(L("左右滑动")),
    "{{MODE_FULL}}": escapeHtml(L("全屏缩放")),
    "{{FORK_LABEL}}": escapeHtml(L("分支视图")),
    "{{CLEAR_LABEL}}": escapeHtml(L("清空选择")),
    "{{EMPTY_HINT}}": escapeHtml(L("当前文档没有可显示的节点")),
    "{{TAB_LABEL}}": escapeHtml(L("视图")),
    "{{ERROR_HINT}}": escapeHtml(L("解析失败：{0}（字节 {1}）")),
    "{{EXPORT_SVG_LABEL}}": escapeHtml(L("导出 SVG")),
    "{{EXPORT_PNG_LABEL}}": escapeHtml(L("导出 PNG")),
  });
}

function newNonce() {
  return crypto.randomBytes(16).toString("base64");
}

async function render(entry) {
  const coreMod = await ensureCore();
  if (!entry.document) {
    // serializer 恢复时文档不可用：在视图内报错，不调用 getText。
    entry.value = null;
    entry.locations = new Map();
    await entry.panel.webview.postMessage({
      type: "render", value: null, locations: [],
      error: entry.error || { kind: "document-unavailable", pos: 0 },
      state: coreMod.serialize(entry.state),
    });
    return;
  }
  const parserMod = await ensureParser();
  const text = entry.document.getText();
  const safe = parserMod.parseSmliteSafe(text);
  if (safe.ok) {
    const doc = parserMod.parseSmliteDocument(text);
    entry.value = doc.value;
    entry.locations = doc.locations;
    entry.error = null;
  } else {
    // 解析失败：清空树，不保留上一次成功结果，也不关闭 panel。
    entry.value = null;
    entry.locations = new Map();
    entry.error = safe.error;
  }
  await entry.panel.webview.postMessage({
    type: "render",
    value: entry.value,
    locations: [...entry.locations.entries()],
    error: entry.error,
    state: coreMod.serialize(entry.state),
  });
}

async function jump(entry, path) {
  if (!Array.isArray(path)) return;
  const loc = entry.locations.get(JSON.stringify(path));
  if (!loc) return;
  const byte = loc.keyPos ?? loc.valuePos;
  const parserMod = await ensureParser();
  const { line, col } = parserMod.byteOffsetToPosition(entry.document.getText(), byte);
  const editor = await vscode.window.showTextDocument(entry.document, { preview: false });
  const pos = new vscode.Position(line, col);
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
}

async function saveExport(entry, kind, data, L) {
  if (!entry.document || typeof data !== "string" || data.length === 0) {
    vscode.window.showErrorMessage(L("导出失败：当前没有可导出的内容"));
    return;
  }
  const isSvg = kind === "svg";
  const raw = entry.document.uri && entry.document.uri.fsPath ? entry.document.uri.fsPath : String(entry.document.uri);
  const base = path.basename(raw, path.extname(raw));
  const defaultName = `${base}.blockly.${isSvg ? "svg" : "png"}`;
  const target = await vscode.window.showSaveDialog({
    title: L("保存方块树视图"),
    defaultUri: vscode.Uri.file(path.join(path.dirname(raw), defaultName)),
    filters: isSvg ? { [L("SVG 图片")]: ["svg"] } : { [L("PNG 图片")]: ["png"] },
  });
  if (!target) return; // 取消：静默返回
  try {
    const bytes = isSvg ? Buffer.from(data, "utf8") : Buffer.from(data, "base64");
    await vscode.workspace.fs.writeFile(target, new Uint8Array(bytes));
  } catch (error) {
    vscode.window.showErrorMessage(L("导出失败：{0}", error && error.message ? error.message : String(error)));
  }
}

function wire(entry, L) {
  const uriKey = entry.documentUri;
  entry.panel.onDidDispose(() => {
    panels.delete(uriKey);
    const timer = timers.get(uriKey);
    if (timer) clearTimeout(timer);
    timers.delete(uriKey);
  });
  entry.panel.onDidChangeViewState(() => {
    if (entry.panel.visible && entry.ready) render(entry);
  });

  entry.panel.webview.onDidReceiveMessage(async (msg) => {
    if (!msg || typeof msg !== "object") return;
    const coreMod = await ensureCore();
    if (msg.type === "ready") {
      entry.ready = true;
      await entry.panel.webview.postMessage({ type: "state", state: coreMod.serialize(entry.state) });
      await render(entry);
    } else if (msg.type === "state") {
      entry.state = coreMod.deserialize(msg.state);
    } else if (msg.type === "jump") {
      await jump(entry, msg.path);
    } else if (msg.type === "exportSvg") {
      await saveExport(entry, "svg", msg.data, L);
    } else if (msg.type === "exportPng") {
      await saveExport(entry, "png", msg.data, L);
    } else if (msg.type === "exportError") {
      const reasons = {
        "load-failed": L("SVG 图片加载失败"),
        "too-large": L("导出内容过大"),
        "encode-failed": L("PNG 编码失败"),
      };
      vscode.window.showErrorMessage(reasons[msg.reason] || L("导出失败：未知原因"));
    }
  });
}

async function makeEntry(panel, document, documentUri, state, context, L) {
  const coreMod = await ensureCore();
  const entry = {
    panel,
    document,
    documentUri,
    state,
    value: null,
    locations: new Map(),
    error: null,
    ready: false,
    wasVisible: true,
    nonce: newNonce(),
  };
  panel.webview.html = buildHtml(panel, context, L, entry.nonce);
  wire(entry, L);
  return entry;
}

function activateBlockly(context, deps) {
  const L = deps.L;

  context.subscriptions.push(
    vscode.commands.registerCommand("smlite.openBlockly", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || !editor.document || editor.document.languageId !== "smlite") {
        vscode.window.showInformationMessage(L("请先打开一个 .smlite 文档"));
        return;
      }
      const document = editor.document;
      const uriKey = document.uri.toString();
      const existing = panels.get(uriKey);
      if (existing) {
        existing.panel.reveal(vscode.ViewColumn.Active);
        await render(existing); // 隐藏期间内容可能被销毁，reveal 时重发
        return;
      }

      const coreMod = await ensureCore();
      const state = coreMod.createPanelState();
      state.documentUri = uriKey;
      const id = nextId();
      state.views = [coreMod.createView({ id })];
      state.activeId = id;

      const panel = vscode.window.createWebviewPanel(VIEW_TYPE, L("SMLite 方块树"), vscode.ViewColumn.Active, {
        enableScripts: true,
        localResourceRoots: [
          vscode.Uri.file(path.join(context.extensionPath, "media")),
          vscode.Uri.file(path.join(context.extensionPath, "src")),
        ],
      });
      const entry = await makeEntry(panel, document, uriKey, state, context, L);
      panels.set(uriKey, entry);
    }),

    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
      async deserializeWebviewPanel(panel, rawState) {
        const coreMod = await ensureCore();
        const state = coreMod.deserialize(rawState);
        const uriKey = typeof state.documentUri === "string" ? state.documentUri : null;
        let document = null;
        if (uriKey) {
          try {
            document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uriKey));
          } catch {
            document = null; // 文件已删：在视图内显示错误，不让恢复流程崩掉
          }
        }
        const entry = await makeEntry(panel, document, uriKey || "unbound", state, context, L);
        if (!document) {
          entry.error = { kind: "document-unavailable", pos: 0 };
        }
        if (uriKey && document) panels.set(uriKey, entry);
      },
    }),

    vscode.workspace.onDidChangeTextDocument((event) => {
      const doc = event.document;
      if (!doc || doc.languageId !== "smlite") return;
      const uriKey = doc.uri.toString();
      const entry = panels.get(uriKey);
      if (!entry || entry.document !== doc) return;
      if (timers.has(uriKey)) clearTimeout(timers.get(uriKey));
      timers.set(uriKey, setTimeout(() => {
        timers.delete(uriKey);
        render(entry);
      }, DEBOUNCE_MS));
    })
  );
}

module.exports = { activateBlockly, VIEW_TYPE, COMMAND };
