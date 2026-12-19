// Rust ↔ JS 对拍：读取 rust/smlite/tests/fixtures/smlite-cases.json，
// 逐例比对值（含 i64 精确文本与 f64 位型）、错误 kind、UTF-8 字节 pos 与行列换算。
// 夹具与 rust/smlite/tests/fixtures.rs 是同一份文件，任何一侧漂移都会红。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  parseSmlite, parseSmliteSafe, valueShape, byteOffsetToPosition,
  MAX_VALUE_DEPTH, SMLITE_ERROR_KINDS,
} from "../src/smlite-parse.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "..", "..", "..", "rust", "smlite", "tests", "fixtures", "smlite-cases.json");
const fixture = JSON.parse(readFileSync(FIXTURE, "utf-8"));
const cases = fixture.cases;

let failed = 0;
const check = (ok, label, extra = "") => {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${label}${extra ? "  " + extra : ""}`);
};

check(fixture.version === 1, "夹具版本 = 1");
check(cases.length === 41, "夹具用例数 = 41", `实际 ${cases.length}`);
check(MAX_VALUE_DEPTH === 128, "MAX_VALUE_DEPTH = 128");

let okCount = 0;
let errCount = 0;
for (const c of cases) {
  const r = parseSmliteSafe(c.input);
  if (c.ok) {
    const pass = r.ok && JSON.stringify(valueShape(r.value)) === JSON.stringify(c.value);
    check(pass, `值  ${c.name}`, pass ? "" : JSON.stringify(r.ok ? valueShape(r.value) : r.error));
    okCount++;
  } else {
    const got = r.ok ? null : r.error;
    const kindOk = !!got && got.kind === c.error.kind;
    const posOk = !!got && got.pos === c.error.pos;
    const lc = got ? byteOffsetToPosition(c.input, got.pos) : null;
    const lcOk = !!lc && JSON.stringify(lc) === JSON.stringify(c.lc);
    check(kindOk && posOk && lcOk, `错误 ${c.name}`,
      got ? `kind=${got.kind} pos=${got.pos} lc=${JSON.stringify(lc)}` : "意外解析成功");
    errCount++;
  }
}
check(okCount + errCount === cases.length, "逐例执行完毕");

// 抛异常入口与安全入口必须同一套 kind / pos。
{
  let threw = null;
  try { parseSmlite("a: 1 b 2"); } catch (e) { threw = e; }
  check(!!threw && threw.kind === "expected-colon" && threw.pos === 7,
    "parseSmlite 抛错带 kind/pos", threw ? `${threw.kind}@${threw.pos}` : "未抛错");
}

// 错误分类齐全：invalid-number / invalid-utf8 在 parse 路径上不可达
// （classify 不报错；JS 输入本身已是合法 Unicode），但标签必须留在端口里。
const src = readFileSync(join(HERE, "..", "src", "smlite-parse.mjs"), "utf-8");
for (const kind of [
  "unexpected-eof", "invalid-syntax", "expected-colon", "invalid-escape",
  "invalid-unicode", "invalid-number", "invalid-utf8", "depth-limit", "trailing-data",
]) {
  check(SMLITE_ERROR_KINDS.includes(kind), `ErrorKind 标签存在：${kind}`);
}
for (const banned of ["sml-parse.mjs", "js/sml.mjs", "@contract", "@is", "@feature", "&frag", "__type", "@include"]) {
  check(!src.includes(banned), `解析器不含 SML 文档特性：${banned}`);
}

console.log(failed === 0 ? "\nSMLITE PORT ALL PASS" : `\n${failed} 项失败`);
process.exit(failed ? 1 : 0);
