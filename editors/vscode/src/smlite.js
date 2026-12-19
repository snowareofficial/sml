// smlite 独立诊断与补全：只用 "smlite" collection 与独立 provider，
// 不调用 SML 的 ensureSml / updateDiagnostics / provider。
// L / CK / INSERT_* 由 extension.js 注入，避免在本模块顶层读取宿主已移除的枚举。

const vscode = require("vscode");

const KEY_CHARS = "A-Za-z_\\u4e00-\\u9fa5";
const TAIL_CHARS = "\\w.\\-\\u4e00-\\u9fa5";
const BARE_KEY_RE = new RegExp(`(?:^|[\\s,{[])([${KEY_CHARS}][${TAIL_CHARS}]*)\\s*(?=:|\\{)`, "gm");
const QUOTED_KEY_RE = /(?:^|[\s,{[])"((?:\\.|[^"\\])*)"\s*(?=:)/g;

function unescapeKey(s) {
  return s.replace(/\\(u[0-9A-Fa-f]{4}|.)/g, (_, e) => {
    if (e[0] === "u") return String.fromCharCode(parseInt(e.slice(1), 16));
    return ({ n: "\n", t: "\t", r: "\r", 0: "\0" })[e] ?? e;
  });
}

/// 当前文档出现过的键名（key:、顶层 key {、引号键 / 中文键），按出现顺序去重。
function collectSmliteKeys(text) {
  const out = [];
  const seen = new Set();
  for (const re of [QUOTED_KEY_RE, BARE_KEY_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const key = re === QUOTED_KEY_RE ? unescapeKey(m[1]) : m[1];
      if (!seen.has(key)) { seen.add(key); out.push(key); }
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return out;
}

function activateSmlite(context, deps) {
  const { L, CK, INSERT_SNIPPET, INSERT_PLAIN } = deps;
  const collection = vscode.languages.createDiagnosticCollection("smlite");
  context.subscriptions.push(collection);

  let mod = null;
  let loadError = null;
  async function ensureParser() {
    if (!mod && !loadError) {
      try {
        mod = await import("./smlite-parse.mjs");
      } catch (e) {
        loadError = e;
        console.error("[SMLite] 解析器加载失败，诊断不可用：", e);
      }
    }
    return mod;
  }

  const enabled = (doc) => {
    const cfg = vscode.workspace.getConfiguration("smlite", doc && doc.uri);
    return cfg.get("diagnostics.enabled", true) !== false;
  };

  const update = async (doc) => {
    if (!doc || doc.languageId !== "smlite") return;
    // 关闭时既不生成新诊断，也不清算旧诊断；重新打开 / 改文档保持原样。
    if (!enabled(doc)) return;
    const parser = await ensureParser();
    if (!parser) return;
    const text = doc.getText();
    const result = parser.parseSmliteSafe(text);
    if (result.ok) {
      collection.set(doc.uri, []);
      return;
    }
    const { line, col } = parser.byteOffsetToPosition(text, result.error.pos);
    const lastLine = typeof doc.lineCount === "number" ? Math.max(0, doc.lineCount - 1) : line;
    const ln = Math.min(line, lastLine);
    const lineText = doc.lineAt(ln).text;
    const range = new vscode.Range(ln, col, ln, Math.max(col + 1, lineText.length));
    const d = new vscode.Diagnostic(
      range,
      `smlite parse error at byte ${result.error.pos}: ${result.error.kind}`,
      vscode.DiagnosticSeverity.Error
    );
    d.source = "smlite";
    collection.set(doc.uri, [d]);
  };

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => update(doc)),
    vscode.workspace.onDidChangeTextDocument((e) => update(e.document)),
    vscode.workspace.onDidSaveTextDocument((doc) => update(doc)),
    vscode.workspace.onDidCloseTextDocument((doc) => collection.delete(doc.uri))
  );
  for (const doc of vscode.workspace.textDocuments || []) update(doc);

  const provider = {
    async provideCompletionItems(document) {
      if (!document || document.languageId !== "smlite") return [];
      const items = [];
      for (const lit of ["true", "false", "null"]) {
        const item = new vscode.CompletionItem(lit, CK("Constant", 0));
        item.insertTextFormat = INSERT_PLAIN;
        items.push(item);
      }
      for (const key of collectSmliteKeys(document.getText())) {
        const item = new vscode.CompletionItem(key, CK("Property", 0));
        item.detail = L("本文档中出现过的键");
        item.insertTextFormat = INSERT_PLAIN;
        items.push(item);
      }
      for (const [label, snippet] of [
        ["key:", "${1:key}: $0"],
        ["{ }", "{\n\t$0\n}"],
        ["[ ]", "[ $0 ]"],
      ]) {
        const item = new vscode.CompletionItem(label, CK("Snippet", 0));
        item.insertText = snippet;
        item.insertTextFormat = INSERT_SNIPPET;
        items.push(item);
      }
      return items;
    },
  };
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider({ language: "smlite", scheme: "file" }, provider)
  );

  return { collection, provider, update };
}

module.exports = { activateSmlite, collectSmliteKeys };
