// 发布前硬门槛：逐功能真实验证，全绿才允许打包 vsix。
//
// 背景：曾出现过「正则用 JS RegExp 验证通过，但 VSCode 实际用的 Oniguruma
// 行为不同」的漏网——发布前必须在**真实引擎**上把功能用一遍。
//
// 用法：node scripts/_prepublish.mjs   （任一步失败即退出码 1，禁止打包）

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const path = require("node:path");
const here = path.dirname(require.resolve("../package.json"));

const steps = [
  ["grammar 正则层（JS RegExp）", "scripts/_verify_grammar.mjs"],
  ["tokenize 层（Oniguruma 真实引擎）", "scripts/_verify_tokenize.mjs"],
  ["HL-cfg 自定义高亮", "scripts/_verify_hlcfg.mjs"],
  ["扩展 API 与命令一致性", "scripts/_verify_ext.mjs"],
  // ⚠️ 这一步是 2026-09-19 补的：此前从没有人**真跑过 activate()**，于是「顶层读了宿主里
  // 已不存在的 API ⇒ 整个模块加载失败」这类致命错误一路漏到用户机器上（HANDOFF §22.12）。
  ["扩展激活（mock 对齐 VS Code 1.138）", "scripts/_verify_activate.mjs"],
  // ⚠️ 这一步是 2026-09-19 补的：include / import 的**编辑器导航**（跳转 / 悬停 / 补全）
  // 此前**没有任何测试**——只断言"源码里有这段字符串"拦不住"跳错文件 / 悬停说反了"。
  // 这里真 activate + 真调 provider + 用真文件断言（见该脚本头部说明）。
  ["include/import 导航（真调 provider）", "scripts/_verify_nav.mjs"],
  // `@weakdoc` 找不到 profile 的提示（`W-CLI-001`）：起真的 LSP 进程走 stdio，
  // 断言「缺 ⇒ 发 Information」「有 ⇒ 零提示」「语法错仍是 Error」三件事。
  ["`@weakdoc` 提示（LSP 真进程）", "../lsp/_verify_diagnostics.mjs"],
  ["blockly 方块树视图（数据层 / 状态机 / 集成）", "scripts/_verify_blockly.mjs"],
];

// showcase.sml 必须在扩展诊断所用的 JS 引擎上零错误解析
function checkShowcase() {
  // 语料在 examples/ 下（仓库根那份早已搬走）；两处路径必须同时改，否则
  // 「读文件」与「子进程读文件」会对不上，报错看起来像是解析器有问题。
  const showcase = path.join(here, "..", "..", "examples", "showcase.sml");
  readFileSync(showcase, "utf-8");
  const r = spawnSync(process.execPath, ["-e", `
    import("./js/sml.mjs").then(({ parseSafe }) => {
      const r = parseSafe(require("node:fs").readFileSync(process.argv[1], "utf-8"));
      if (!r.ok) { console.error(r.error); process.exit(1); }
    });
  `, showcase], { cwd: path.join(here, "..", ".."), encoding: "utf-8" });
  return { ok: r.status === 0, out: r.stderr || r.stdout || "" };
}

let failed = 0;
for (const [name, script] of steps) {
  const r = spawnSync(process.execPath, [path.join(here, script)], { encoding: "utf-8" });
  const ok = r.status === 0;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}`);
  if (!ok) {
    const tail = (r.stdout + r.stderr).split(/\r?\n/).filter((l) => l.includes("FAIL")).slice(0, 4);
    for (const l of tail) console.log("      " + l);
  }
}

{
  const { ok, out } = checkShowcase();
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  showcase.sml 在 JS 引擎零错误解析${ok ? "" : "  " + out.slice(0, 160)}`);
}

console.log(failed === 0 ? "\nPREPUBLISH ALL PASS —— 允许打包" : `\n${failed} 项失败 —— 禁止打包`);
process.exit(failed ? 1 : 0);
