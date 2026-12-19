// 激活冒烟测试：在 node 里用**最小 mock** 真跑一遍 `activate()`。
//
// 为什么必须有这一步：`_verify_ext.mjs` 只加载桥接层（sml-parse.mjs），**从不加载
// extension.js**。于是「顶层读了宿主里已不存在的 API」这类错误它完全看不见 ——
// 而那类错误的后果是**整个扩展模块加载失败、activate 从不执行**（provider / 命令 /
// 输出面板全都没注册），界面上表现为「悬停 / 右键菜单全都没反应」，报错只在扩展主机日志里。
// 本仓库真栽过：VS Code 1.138 的宿主里没有 `vscode.InsertTextFormat`（HANDOFF §22.12）。
//
// 纪律：**mock 的 API 面必须对齐目标宿主，而不是对齐 @types/vscode**。所以这里故意
// **不提供** `InsertTextFormat` —— 目标宿主没有的东西，mock 也不该有。
//
// 用法：node scripts/_verify_activate.mjs   （失败即退出码 1）
import Module from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let failed = 0;
const check = (ok, label, extra = "") => {
  if (!ok) failed++;
  console.log(`  ${ok ? "✓" : "✗ 失败"} ${label}${extra ? "  " + extra : ""}`);
};

// ---------------- 最小 vscode mock（对齐 VS Code 1.138 的可用 API） ----------------
const Disposable = () => ({ dispose() {} });
class Position { constructor(line, character) { this.line = line; this.character = character; }
  translate(a, b) { return a && typeof a === "object"
    ? new Position(this.line + (a.lineDelta || 0), this.character + (a.characterDelta || 0))
    : new Position(this.line + (a || 0), this.character + (b || 0)); } }
class Range { constructor(a, b, c, d) { if (a instanceof Position) { this.start = a; this.end = b; } else { this.start = new Position(a, b); this.end = new Position(c, d); } } }
class Selection { constructor(a, b) { this.anchor = a; this.active = b; } }
class Uri { constructor(p) { this.fsPath = p; this.scheme = "file"; } static file(p) { return new Uri(p); } static parse(p) { const u = new Uri(p); u.parsed = true; return u; } toString() { return "file:///" + String(this.fsPath).replace(/\\/g, "/"); } }
class MarkdownString { constructor(v) { this.value = v; } }

const registered = {
  providers: 0, commands: [], commandFns: {}, serializers: {}, webviewPanels: [], infoMessages: [],
  errorMessages: [], writes: [], saveDialogOptions: [],
  completion: null, completions: [], smliteCompletion: null,
};
let lastShownEditor = null;
let openTextDocText = "a: 1";
let saveDialogResult = null;
const collections = new Map();       // 按 name 取 diagnostic collection（sml / smlite 必须隔离）
const listeners = { open: [], change: [], save: [], close: [] };
const configValues = new Map();      // 手动开关 smlite.diagnostics.enabled
const updates = [];   // 记录对设置的写入（用来断言「图标主题不会被切成仅 .sml 那个」）
const context = {
  subscriptions: { push: (...x) => x.length },
  extensionPath: ROOT,
  extension: { packageJSON: { version: "test" } },
  // ⚠️ 必须给 globalState/workspaceState：真实宿主一定提供，早先这份 mock 没给，
  // 而进程又恰好在异步提示跑起来之前就 exit 了 ⇒ 洞里藏了个假绿灯（这次补上等待才暴露）。
  globalState: {
    _m: new Map(),
    get(k) { return this._m.get(k); },
    update(k, v) { this._m.set(k, v); return Promise.resolve(); },
  },
  workspaceState: {
    _m: new Map(),
    get(k) { return this._m.get(k); },
    update(k, v) { this._m.set(k, v); return Promise.resolve(); },
  },
};
const vscode = {
  Position, Range, Uri, MarkdownString, Selection,
  ViewColumn: { Active: -1, One: 1, Two: 2 },
  TextEditorRevealType: { InCenter: 1 },
  Hover: class { constructor(c, r) { this.contents = c; this.range = r; } },
  Location: class { constructor(u, r) { this.uri = u; this.range = r; } },
  Diagnostic: class { constructor(r, m, s) { this.range = r; this.message = m; this.severity = s; } },
  CompletionItem: class { constructor(l) { this.label = l; } },
  SnippetString: class { constructor(v) { this.value = v; } },
  ThemeColor: class { constructor(id) { this.id = id; } },
  TextEdit: { replace: (r, t) => ({ range: r, newText: t }) },
  // 枚举：按 1.138 的实际可用面给（⚠️ 故意不给 InsertTextFormat）
  CompletionItemKind: new Proxy({}, { get: (t, k) => String(k) }),
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  OverviewRulerLane: { Left: 1, Center: 2, Right: 4, Full: 7 },
  DecorationRangeBehavior: { ClosedClosed: 1 },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  EndOfLine: { LF: 1, CRLF: 2 },
  workspace: {
    workspaceFolders: [{ uri: Uri.file(ROOT), name: "ws", index: 0 }],
    textDocuments: [],
    // 记录 update 调用：图标主题那条断言全靠它（见下）
    getConfiguration: (section) => ({
      get: (k, d) => {
        const full = `${section}.${k}`;
        if (configValues.has(full)) return configValues.get(full);
        return section === "workbench" && k === "iconTheme" ? "" : d;
      },
      update: async (k, v) => { updates.push([`${section}.${k}`, v]); },
    }),
    onDidOpenTextDocument: (fn) => { listeners.open.push(fn); return Disposable(); },
    onDidChangeTextDocument: (fn) => { listeners.change.push(fn); return Disposable(); },
    onDidSaveTextDocument: (fn) => { listeners.save.push(fn); return Disposable(); },
    onDidCloseTextDocument: (fn) => { listeners.close.push(fn); return Disposable(); },
    onDidChangeConfiguration: Disposable, onDidChangeWorkspaceFolders: Disposable,
    findFiles: async () => [],
    openTextDocument: async (uri) => {
      const lines = openTextDocText.split("\n");
      return {
        uri, fileName: uri && uri.fsPath ? uri.fsPath : String(uri), languageId: "smlite",
        lineCount: lines.length, getText: () => openTextDocText,
        lineAt: (p) => ({ text: lines[p] ?? "" }),
      };
    },
    fs: {
      readFile: async () => Buffer.from(""),
      writeFile: async (uri, bytes) => { registered.writes.push({ uri, bytes: Buffer.from(bytes) }); },
    },
    asRelativePath: (u) => (u && u.fsPath) || String(u),
  },
  window: {
    activeTextEditor: null,
    visibleTextEditors: [],
    createTextEditorDecorationType: () => Disposable(),
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, hide() {}, clear() {}, dispose() {} }),
    onDidChangeActiveTextEditor: Disposable,
    onDidChangeVisibleTextEditors: Disposable,
    // 图标主题提示会问「是否启用」——这里回「启用」，好把它的**实际动作**断言出来
    showInformationMessage: async (msg) => { registered.infoMessages.push(msg); return "启用"; },
    showWarningMessage: async () => undefined,
    showErrorMessage: async (msg) => { registered.errorMessages.push(msg); },
    showQuickPick: async () => undefined,
    showInputBox: async () => undefined,
    withProgress: async (o, fn) => fn({ report() {} }),
    showSaveDialog: async (opts) => {
      registered.saveDialogOptions.push(opts);
      return saveDialogResult;
    },
    showTextDocument: async (doc) => {
      lastShownEditor = {
        document: doc, selection: null, revealed: null,
        revealRange(range, type) { this.revealed = { range, type }; },
      };
      return lastShownEditor;
    },
    createWebviewPanel: (viewType, title, showOptions, options) => {
      const messages = [];
      const stateMap = new Map();
      const listeners = { msg: [], dispose: [], viewState: [] };
      const webview = {
        cspSource: "vscode-resource:", html: "",
        asWebviewUri: (u) => ({ toString: () => "vscode-resource://" + String(u.fsPath || u) }),
        postMessage: async (m) => { messages.push(m); },
        onDidReceiveMessage: (fn) => { listeners.msg.push(fn); return Disposable(); },
        getState: () => stateMap.get("state"),
        setState: (s) => { stateMap.set("state", s); },
      };
      const panel = {
        viewType, title, showOptions, options, visible: true, webview, messages, stateMap, listeners,
        revealed: 0,
        reveal() { this.revealed++; },
        dispose() { for (const fn of listeners.dispose) fn(); },
        onDidDispose: (fn) => { listeners.dispose.push(fn); return Disposable(); },
        onDidChangeViewState: (fn) => { listeners.viewState.push(fn); return Disposable(); },
      };
      registered.webviewPanels.push(panel);
      return panel;
    },
    registerWebviewPanelSerializer: (viewType, serializer) => {
      registered.serializers[viewType] = serializer;
      return Disposable();
    },
  },
  languages: {
    createDiagnosticCollection: (name) => {
      const c = {
        name,
        data: new Map(),
        set(u, ds) { this.data.set(String(u), ds); },
        delete(u) { this.data.delete(String(u)); },
        clear() { this.data.clear(); },
        dispose() {},
      };
      collections.set(name, c);
      return c;
    },
    registerCompletionItemProvider: (sel, provider) => {
      registered.providers++;
      registered.completions.push([sel, provider]);
      if (sel.language === "sml") registered.completion = provider;
      if (sel.language === "smlite") registered.smliteCompletion = provider;
      return Disposable();
    },
    registerHoverProvider: () => { registered.providers++; return Disposable(); },
    registerDefinitionProvider: () => { registered.providers++; return Disposable(); },
    registerDocumentFormattingEditProvider: () => { registered.providers++; return Disposable(); },
    getLanguages: async () => ["sml", "plaintext"],
    setTextDocumentLanguage: async (d, l) => { d.languageId = l; return d; },
  },
  commands: {
    registerCommand: (id, cb) => {
      registered.commands.push(id);
      registered.commandFns[id] = cb;
      return Disposable();
    },
    executeCommand: async () => undefined,
    getCommands: async () => registered.commands,
  },
  version: "1.138.0",
};

// ---------------- 用 mock 载入并 activate ----------------
const origLoad = Module._load;
Module._load = function (request) {
  if (request === "vscode") return vscode;
  return origLoad.apply(this, arguments);
};

console.log("=== 激活冒烟（mock 对齐 VS Code 1.138：**不提供** InsertTextFormat）===");
let err = null;
try {
  const ext = (await import(pathToFileURL(path.join(ROOT, "src", "extension.js")).href)).default;
  ext.activate(context);
} catch (e) {
  err = e;
}
check(err === null, "activate() 不抛异常", err ? String(err && err.message) : "");
check(registered.providers === 5, "注册了 5 个 provider（4 个 SML + 1 个 smlite 补全）", `实际 ${registered.providers}`);
check(registered.completions.some(([s]) => s.language === "sml" && s.scheme === "file"),
  "SML 补全 provider 选择器未变");
check(registered.completions.some(([s]) => s.language === "smlite" && s.scheme === "file"),
  "smlite 补全 provider 独立注册");
for (const id of ["sml.selfCheck", "sml.specialHighlight", "sml.applySpecialColor"]) {
  check(registered.commands.includes(id), `注册了命令 ${id}`);
}
check(!("InsertTextFormat" in vscode), "mock 确实没有 InsertTextFormat（对齐 1.138）");

// —— 图标主题：提示语与行为必须一致 ——
// 真踩过：提示写「继承现有图标集，只影响 .sml」，代码却设了 `sml-icons`（**仅 .sml**）
// ⇒ 用户一按「启用」，整个工作区的文件图标全没了。文案是对的、代码是错的，极难发现。
await new Promise((r) => setTimeout(r, 60));   // 让 activate 里那个异步提示跑完
const themeUpdates = updates.filter(([k]) => k === "workbench.iconTheme");
check(
  themeUpdates.length === 1 && themeUpdates[0][1] === "sml-icons-seti",
  "「启用」后切到「SML Icons + Seti」（合并主题）",
  JSON.stringify(themeUpdates)
);
check(!updates.some(([, v]) => v === "sml-icons"),
  "绝不自动切到「仅 .sml」（那会让其他文件没有图标）");
check(registered.commands.includes("sml.selectIconTheme"), "注册了「文件图标主题」命令（可切回）");

// —— 真调补全：候选清单必须真的交到编辑器手里，而不是只「注册了 provider」 ——
{
  const src = [
    '@version 50 "camelia" dev',
    "@feature enable type.",
    "@contract wea {",
    "    !critical",
    "}",
    "@weakbind wea",
    "@weakdata ui { color: blue }",
    "@weakdoc api-docs",
    "wea !",
  ].join("\n");
  const lines = src.split("\n");
  const mockDoc = (name) => ({
    fileName: path.join(ROOT, name),
    languageId: "sml",
    getText: () => src,
    lineAt: (p) => ({ text: lines[p.line] ?? "" }),
    offsetAt: (p) => lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character,
  });
  const p = registered.completion;
  check(!!p && typeof p.provideCompletionItems === "function", "补全 provider 已注册");
  if (p && p.provideCompletionItems) {
    const labels = async (line, character, file = "doc.sml") => {
      try {
        const items = await p.provideCompletionItems(mockDoc(file), new Position(line, character));
        return (items || []).map((x) => x.label);
      } catch (e) {
        check(false, "补全调用不抛异常", String(e && e.message));
        return [];
      }
    };
    const feat = await labels(1, lines[1].length);
    check(feat.includes("type.featag") && feat.includes("type.weak"),
      "@feature 补出带域特性名", feat.join(","));
    const eds = await labels(0, "@version ".length);
    check(eds.includes("@version 50") && eds.includes("@version v4"),
      "@version 补出版本集", eds.join(","));
    const dirs = await labels(2, 1);
    check(["@weakbind", "@weakdata", "@weakdoc"].every((d) => dirs.includes(d)),
      "行首 @ 补出 weak* 指令", dirs.filter((l) => l.startsWith("@")).join(","));
    const tags = await labels(8, lines[8].length);
    check(tags.includes("critical"), "! 补出契约声明的 featag", tags.join(","));
    const fields = await labels(0, 0, "api-docs.smlex");
    check(fields.includes("name") && fields.includes("hints"),
      ".smlex 补出 profile 顶层字段", fields.join(","));
  }
}

// —— 真调补全（二）：**类型位 vs 值位**必须分开 ——
// 数据块 `k: ` 以前会列出契约名（写下来只是裸词字符串，等于教人写错），
// 而真正需要组合的契约体 `z: ` 反而一个契约名都没有。
{
  const src = [
    "@contract A { x: int }",
    "@contract B { y: int }",
    "s {",
    "  k: ",
    "}",
    "@contract C {",
    "  z: ",
    "}",
  ].join("\n");
  const lines = src.split("\n");
  const doc = {
    fileName: path.join(ROOT, "pos.sml"),
    languageId: "sml",
    getText: () => src,
    lineAt: (p) => ({ text: lines[p.line] ?? "" }),
    offsetAt: (p) => lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character,
  };
  const p = registered.completion;
  if (p && p.provideCompletionItems) {
    const at = async (line) =>
      (await p.provideCompletionItems(doc, new Position(line, lines[line].length))).map((x) => x.label);
    const data = await at(3);
    check(!data.includes("A") && !data.includes("B"),
      "数据块值位不补契约名（值位写契约名只是裸词字符串）", data.join(","));
    check(data.includes("true") && data.includes("null"), "数据块值位仍补字面量", data.join(","));
    const decl = await at(6);
    check(decl.includes("A") && decl.includes("B"),
      "契约体类型位补出组合契约名", decl.join(","));
  }
}

// —— 真调补全（三）：块头契约词序列（`A ` / `A B `）仍补契约名 ——
// 旧的行首正则 `^\s*[ID]*$` 不接受尾随空格：输入 `A` 能补，一加空格变 `A ` 就
// 全分支失配 ⇒ 0 项。块头本就是「契约词… 块名 {」多词结构，必须容忍空格。
{
  const src = [
    "@contract A { x: int }",
    "@contract B { y: int }",
    "A ",
    "A B ",
  ].join("\n");
  const lines = src.split("\n");
  const doc = {
    fileName: path.join(ROOT, "head.sml"),
    languageId: "sml",
    getText: () => src,
    lineAt: (p) => ({ text: lines[p.line] ?? "" }),
    offsetAt: (p) => lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character,
  };
  const p = registered.completion;
  if (p && p.provideCompletionItems) {
    const at = async (line) =>
      (await p.provideCompletionItems(doc, new Position(line, lines[line].length))).map((x) => x.label);
    const one = await at(2);
    check(one.includes("A") && one.includes("B"),
      "块头 `A ` 后仍补契约名", one.join(","));
    const two = await at(3);
    check(two.includes("A") && two.includes("B"),
      "块头 `A B ` 后仍补契约名", two.join(","));
  }
}

// —— smlite：独立 collection / 诊断开关 / 补全候选，且不影响 .sml ——
{
  const smliteDoc = (src, name) => {
    const fp = path.join(ROOT, name || "doc.smlite");
    const lines = src.split("\n");
    return {
      fileName: fp, uri: Uri.file(fp), languageId: "smlite", lineCount: lines.length,
      getText: () => src,
      lineAt: (p) => ({ text: lines[p] ?? "" }),
      offsetAt: (p) => lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character,
    };
  };
  const c = collections.get("smlite");
  const smlCol = collections.get("sml");
  check(!!c && !!smlCol && c !== smlCol, "smlite 与 SML 使用不同诊断集合");

  const errDoc = smliteDoc('中文: 1\nx: "\\q"', "err.smlite");
  await listeners.open.at(-1)(errDoc);
  const ds = c.data.get(errDoc.uri.toString());
  check(!!ds && ds.length === 1 && ds[0].severity === 0 && ds[0].source === "smlite",
    "非法 smlite 文档生成 1 条 Error 诊断", ds ? JSON.stringify(ds[0].message) : "无");
  check(!!ds && ds[0].message.includes("invalid-escape") && ds[0].message.includes("byte "),
    "诊断消息含稳定 kind 与字节位置", ds ? ds[0].message : "");
  check(!!ds && ds[0].range.start.line === 1 && ds[0].range.start.character === 6,
    "中文前缀后诊断行列按 UTF-16 换算", ds ? JSON.stringify(ds[0].range.start) : "");
  check(smlCol.data.size === 0, "smlite 诊断不进入 SML collection");

  const goodDoc = smliteDoc("a: 1 b: [x y]", "good.smlite");
  await listeners.open.at(-1)(goodDoc);
  check((c.data.get(goodDoc.uri.toString()) || []).length === 0, "合法 smlite 文档清空诊断");

  configValues.set("smlite.diagnostics.enabled", false);
  const offDoc = smliteDoc('a: "\\q"', "off.smlite");
  await listeners.open.at(-1)(offDoc);
  check(!c.data.has(offDoc.uri.toString()), "关闭诊断后新文档不生成诊断");
  const before = c.data.get(errDoc.uri.toString());
  // 变更监听器顺序：0=SML schedule，1=自定义高亮，2=特别高亮，3=语义高亮，4=smlite update，5=blockly。
  await listeners.change[4]({ document: errDoc });
  check(c.data.get(errDoc.uri.toString()) === before, "关闭诊断后不清算旧错");
  configValues.set("smlite.diagnostics.enabled", true);
  await listeners.change[4]({ document: errDoc });
  check(c.data.get(errDoc.uri.toString()) !== before, "重新开启后恢复诊断");

  await listeners.close.at(-1)(errDoc);
  check(!c.data.has(errDoc.uri.toString()), "关闭文档时清理 smlite 诊断");

  const smlDoc = {
    fileName: path.join(ROOT, "plain.sml"), uri: Uri.file(path.join(ROOT, "plain.sml")),
    languageId: "sml", lineCount: 1, getText: () => "a: 1", lineAt: () => ({ text: "a: 1" }),
  };
  await listeners.open.at(-1)(smlDoc);
  check(!c.data.has(smlDoc.uri.toString()), ".sml 文档不进入 smlite collection");

  const p = registered.smliteCompletion;
  check(!!p && typeof p.provideCompletionItems === "function", "smlite 补全 provider 已注册");
  if (p) {
    const items = await p.provideCompletionItems(
      smliteDoc('名称: 1 group { x: 2 }', "complete.smlite")
    );
    const labels = (items || []).map((x) => x.label);
    check(["true", "false", "null", "名称", "group"].every((l) => labels.includes(l)),
      "补全含字面量与本文档键名（含中文 / key {）", labels.join(","));
    check(!labels.some((l) => l.startsWith("@") || ["include", "&frag"].includes(l)),
      "补全不含 SML 指令 / 片段候选", labels.join(","));
    const wrong = await p.provideCompletionItems(smlDoc);
    check((wrong || []).length === 0, "smlite provider 不响应 .sml 文档");
  }
}

// —— blockly：真调命令、panel options、ready 握手、文档绑定、跳转、复用、serializer ——
console.log("\n=== blockly webview 接入 ===");
const smliteParser = await import(pathToFileURL(path.join(ROOT, "src", "smlite-parse.mjs")).href);
check(registered.commands.includes("smlite.openBlockly"), "注册 smlite.openBlockly");
check(!!registered.serializers["smlite.blockly"], "注册 webview serializer");
check(registered.providers === 5, "blockly 不新增 provider（仍为 5）");

const openBlockly = registered.commandFns["smlite.openBlockly"];
check(typeof openBlockly === "function", "命令回调已保存");
vscode.window.activeTextEditor = null;
await openBlockly();
check(registered.webviewPanels.length === 0, "非 smlite 文档不创建 panel");
check(registered.infoMessages.some((m) => typeof m === "string" && m.includes(".smlite")),
  "非 smlite 给本地化提示");

let liveText = "a: 1 b: [x y]";
const treeUri = Uri.file(path.join(ROOT, "tree.smlite"));
const treeDoc = {
  uri: treeUri, fileName: path.join(ROOT, "tree.smlite"), languageId: "smlite",
  lineCount: 1, getText: () => liveText, lineAt: () => ({ text: liveText }),
};
vscode.window.activeTextEditor = { document: treeDoc, selection: null, revealRange() {} };
await openBlockly();
check(registered.webviewPanels.length === 1, "创建 1 个 panel");
const panel = registered.webviewPanels[0];
check(panel.viewType === "smlite.blockly", "viewType = smlite.blockly");
check(panel.options.enableScripts === true, "enableScripts: true");
const roots = panel.options.localResourceRoots.map((u) => String(u.fsPath));
check(roots.some((p) => p.endsWith("media")) && roots.some((p) => p.endsWith("src")),
  "localResourceRoots 含 media/ 与 src/", JSON.stringify(roots));
check(!("retainContextWhenHidden" in panel.options), "未设置 retainContextWhenHidden");
check(panel.webview.html.includes("'nonce-") && panel.webview.html.includes("vscode-resource:"),
  "CSP nonce + cspSource");
check(!/\{\{[A-Z_]+\}\}/.test(panel.webview.html), "模板占位符全部填充");

const renders = () => panel.messages.filter((m) => m.type === "render");
await panel.listeners.msg[0]({ type: "ready" });
check(renders().length === 1, "ready → 发初始 render");
check(renders()[0].value && renders()[0].locations.length === 5,
  "render 带值与 locations 数组", JSON.stringify(renders()[0].locations));
check(renders()[0].state.documentUri === treeUri.toString(), "state.documentUri 绑定当前文档");

await panel.listeners.msg[0]({ type: "jump", path: ["b"] });
const expected = smliteParser.byteOffsetToPosition(liveText, 5);
check(lastShownEditor && lastShownEditor.selection.active.line === expected.line &&
  lastShownEditor.selection.active.character === expected.col,
  "jump 落在键起点（keyPos 优先）", JSON.stringify(lastShownEditor && lastShownEditor.selection));
check(!!lastShownEditor.revealed, "jump 后 revealRange");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
liveText = "c: 2";
listeners.change.at(-1)({ document: treeDoc });
await wait(240);
check(renders().length === 2, "绑定文档变更后防抖重渲染");

liveText = 'a: "\\q"';
listeners.change.at(-1)({ document: treeDoc });
await wait(240);
check(renders().at(-1).value === null && renders().at(-1).error.kind === "invalid-escape" &&
  renders().at(-1).error.pos === 6, "解析失败清空树并带 kind/pos");
liveText = "a: 1";
listeners.change.at(-1)({ document: treeDoc });
await wait(240);
check(renders().at(-1).value !== null && renders().at(-1).error === null,
  "文档恢复合法后自动重渲染");

const panelCount = registered.webviewPanels.length;
await openBlockly();
check(registered.webviewPanels.length === panelCount && panel.revealed === 1,
  "同文档重复命令复用 panel 并 reveal");
const beforeVisible = renders().length;
panel.listeners.viewState[0]();
await wait(0);
check(renders().length === beforeVisible + 1, "变为可见时重发 render");

const serializer = registered.serializers["smlite.blockly"];
const restored = vscode.window.createWebviewPanel("smlite.blockly", "restored", vscode.ViewColumn.Active,
  { enableScripts: true, localResourceRoots: [] });
openTextDocText = "d: 3";
await serializer.deserializeWebviewPanel(restored, {
  version: 1, documentUri: treeUri.toString(),
  views: [{ id: "v1", path: ["a"], mode: "LrScroll", scrollX: 0, selectedPerColumn: [["a"]] }],
  activeId: "v1",
});
check(restored.webview.html.includes("vscode-resource:") && !/\{\{[A-Z_]+\}\}/.test(restored.webview.html),
  "serializer 重填 webview.html");
await restored.listeners.msg[0]({ type: "ready" });
const rr = restored.messages.filter((m) => m.type === "render").pop();
check(rr && rr.state.views.length === 1 && rr.state.views[0].path[0] === "a",
  "serializer 恢复视图状态", JSON.stringify(rr && rr.state.views));

const broken = vscode.window.createWebviewPanel("smlite.blockly", "broken", vscode.ViewColumn.Active,
  { enableScripts: true, localResourceRoots: [] });
await serializer.deserializeWebviewPanel(broken, { version: 1, documentUri: null, views: [], activeId: null });
await broken.listeners.msg[0]({ type: "ready" });
const br = broken.messages.filter((m) => m.type === "render").pop();
check(br && br.value === null && br.error && br.error.kind === "document-unavailable",
  "文档不可用：视图内报错且不崩溃");
check(collections.get("sml").data.size === 0, "blockly 接入后 SML 诊断集合未受影响");

// —— 导出消息路由：真调 SVG / PNG / 取消 / 空内容 / 失败 ——
console.log("\n=== blockly 导出路由 ===");
saveDialogResult = Uri.file(path.join(ROOT, "out.blockly.svg"));
await panel.listeners.msg[0]({ type: "exportSvg", data: "<svg>hello</svg>" });
const svgWrite = registered.writes.at(-1);
check(svgWrite && svgWrite.bytes.toString("utf8") === "<svg>hello</svg>", "SVG 文本原样写盘");
check(path.basename(svgWrite.uri.fsPath) === "out.blockly.svg", "写到对话框指定路径");
let opts = registered.saveDialogOptions.at(-1);
check(opts.defaultUri.fsPath.endsWith("tree.blockly.svg") && !!opts.filters["SVG 图片"],
  "SVG 默认文件名与 filters", JSON.stringify({ default: opts.defaultUri.fsPath, filters: opts.filters }));

const pngBytes = Buffer.from("png-bytes");
saveDialogResult = Uri.file(path.join(ROOT, "out.blockly.png"));
await panel.listeners.msg[0]({ type: "exportPng", data: pngBytes.toString("base64") });
const pngWrite = registered.writes.at(-1);
check(pngWrite && pngWrite.bytes.equals(pngBytes), "PNG base64 正确解码写盘");
opts = registered.saveDialogOptions.at(-1);
check(opts.defaultUri.fsPath.endsWith("tree.blockly.png") && !!opts.filters["PNG 图片"],
  "PNG 默认文件名与 filters");

const writesBefore = registered.writes.length;
saveDialogResult = undefined;
await panel.listeners.msg[0]({ type: "exportSvg", data: "<svg/>" });
check(registered.writes.length === writesBefore, "取消保存静默不写盘");

saveDialogResult = Uri.file(path.join(ROOT, "never.svg"));
const errorsBefore = registered.errorMessages.length;
await panel.listeners.msg[0]({ type: "exportSvg", data: "" });
check(registered.writes.length === writesBefore &&
  registered.errorMessages.length === errorsBefore + 1, "空内容守卫：报错且不写盘");

await panel.listeners.msg[0]({ type: "exportError", reason: "too-large" });
check(String(registered.errorMessages.at(-1)).includes("过大"), "导出失败本地化报错");

console.log(failed === 0 ? "\nACTIVATE SMOKE ALL PASS" : `\n${failed} 项失败`);
process.exit(failed ? 1 : 0);
