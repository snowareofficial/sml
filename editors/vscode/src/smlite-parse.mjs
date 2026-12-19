// SPDX-License-Identifier: MulanPSL-2.0
// smlite 纯数据子集的独立 JS 端口，逐条对齐 rust/smlite/src/parse.rs。
// 位置一律用 UTF-8 字节偏移（与 ParseError::pos 同口径），不含 SML 的文档特性。
// 值用带标签对象承载类型，避免 JS Number 破坏 i64：
//   null | {$t:"bool"} | {$t:"int"} | {$t:"float"} | {$t:"str"} | {$t:"arr"} | {$t:"obj"(Map)}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export const MAX_VALUE_DEPTH = 128;

/// 与 error.rs::ErrorKind::as_str() 一一对应。invalid-number / invalid-utf8
/// 在 parse 路径上不可达（classify 不报错；JS 入参本身是合法 Unicode），仍保留标签。
export const SMLITE_ERROR_KINDS = Object.freeze([
  "unexpected-eof", "invalid-syntax", "expected-colon", "invalid-escape",
  "invalid-unicode", "invalid-number", "invalid-utf8", "depth-limit", "trailing-data",
]);

const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;

// Rust f64::from_str 的数值部分（inf / nan 被 classify 的 ".eE" 闸门排除）。
const FLOAT_RE = /^[+-]?(?:\d+\.\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|\d+[eE][+-]?\d+)$/;

const B = {
  TAB: 0x09, LF: 0x0a, FF: 0x0c, CR: 0x0d, SPACE: 0x20,
  QUOTE: 0x22, HASH: 0x23, COMMA: 0x2c, COLON: 0x3a,
  LBRACKET: 0x5b, RBRACKET: 0x5d, BACKSLASH: 0x5c,
  LBRACE: 0x7b, RBRACE: 0x7d,
};

const isAsciiWs = (c) =>
  c === B.TAB || c === B.LF || c === B.FF || c === B.CR || c === B.SPACE;

// is_bare_byte(c)：非 ASCII 空白、非定界符。UTF-8 的后续字节同样算裸词字节。
const isBare = (c) =>
  c !== undefined && !isAsciiWs(c) &&
  c !== B.COLON && c !== B.LBRACE && c !== B.RBRACE &&
  c !== B.LBRACKET && c !== B.RBRACKET && c !== B.COMMA &&
  c !== B.HASH && c !== B.QUOTE && c !== B.BACKSLASH;

const boolVal = (b) => ({ $t: "bool", $v: b });
const intVal = (s) => ({ $t: "int", $v: s });
const floatVal = (n) => ({ $t: "float", $v: n });
const strVal = (s) => ({ $t: "str", $v: s });
const arrVal = (a) => ({ $t: "arr", $v: a });
const objVal = (m) => ({ $t: "obj", $v: m });

/// 解析失败，kind 为 error.rs::ErrorKind 的稳定标签，pos 为 UTF-8 字节偏移。
export class SmliteParseError extends Error {
  constructor(kind, pos) {
    super(`parse error at byte ${pos}: ${kind}`);
    this.name = "SmliteParseError";
    this.kind = kind;
    this.pos = pos;
  }
}

class Parser {
  constructor(text, locations = null) {
    this.s = encoder.encode(text);
    this.pos = 0;
    this.depth = 0;
    // Map<pathKey, { keyPos, valuePos }>；null 时只解析值，不记位置。
    this.locations = locations;
  }

  peek() {
    return this.s[this.pos];
  }

  err(kind) {
    return new SmliteParseError(kind, this.pos);
  }

  decode(start, end) {
    return decoder.decode(this.s.subarray(start, end));
  }

  // 顶层首个 token 后是否紧跟 `:` 或 `{`（具名块），决定是不是隐式对象。
  topLevelIsObject() {
    let i = this.pos;
    if (this.s[i] === B.QUOTE) {
      i++;
      while (i < this.s.length) {
        if (this.s[i] === B.BACKSLASH) i += 2;
        else if (this.s[i] === B.QUOTE) { i++; break; }
        else i++;
      }
    } else {
      while (i < this.s.length && isBare(this.s[i])) i++;
    }
    while (i < this.s.length && isAsciiWs(this.s[i])) i++;
    return this.s[i] === B.COLON || this.s[i] === B.LBRACE;
  }

  skipWs() {
    for (;;) {
      while (this.pos < this.s.length && isAsciiWs(this.s[this.pos])) this.pos++;
      if (this.peek() !== B.HASH) break;
      while (this.pos < this.s.length) {
        const c = this.s[this.pos++];
        if (c === B.LF) break;
      }
    }
  }

  enter() {
    this.depth++;
    if (this.depth > MAX_VALUE_DEPTH) throw this.err("depth-limit");
  }

  parseImplicitObject(path) {
    this.enter();
    const entries = new Map();
    for (;;) {
      this.skipWs();
      if (this.pos >= this.s.length) break;
      const keyPos = this.pos;
      const key = this.parseKey();
      const valuePath = path.concat(key);
      this.skipWs();
      let value;
      if (this.peek() === B.LBRACE) {
        value = this.parseValue({ path: valuePath, keyPos });
      } else {
        if (this.peek() !== B.COLON) throw this.err("expected-colon");
        this.pos++;
        this.skipWs();
        value = this.parseValue({ path: valuePath, keyPos });
      }
      entries.set(key, value); // 重名后者覆盖、位置不变（同 Object::from_entries）
      this.skipWs();
      if (this.peek() === B.COMMA) this.pos++;
    }
    this.depth--;
    return objVal(entries);
  }

  parseObject(path) {
    this.enter();
    this.pos++; // `{`
    const entries = new Map();
    for (;;) {
      this.skipWs();
      const c = this.peek();
      if (c === B.RBRACE) { this.pos++; break; }
      if (c === undefined) throw this.err("unexpected-eof");
      const keyPos = this.pos;
      const key = this.parseKey();
      this.skipWs();
      if (this.peek() !== B.COLON) throw this.err("expected-colon");
      this.pos++;
      this.skipWs();
      entries.set(key, this.parseValue({ path: path.concat(key), keyPos }));
      this.skipWs();
      if (this.peek() === B.COMMA) this.pos++;
    }
    this.depth--;
    return objVal(entries);
  }

  parseArray(path) {
    this.enter();
    this.pos++; // `[`
    const out = [];
    for (;;) {
      this.skipWs();
      const c = this.peek();
      if (c === B.RBRACKET) { this.pos++; break; }
      if (c === undefined) throw this.err("unexpected-eof");
      out.push(this.parseValue({ path: path.concat(out.length), keyPos: null }));
      this.skipWs();
      if (this.peek() === B.COMMA) this.pos++;
    }
    this.depth--;
    return arrVal(out);
  }

  parseKey() {
    return this.peek() === B.QUOTE ? this.parseQuoted() : this.parseBare();
  }

  parseValue(loc) {
    this.skipWs();
    const valuePos = this.pos;
    if (loc && this.locations) {
      // 整体覆盖：重复键的 locations 记最终生效那次（值的键顺序仍保留首次位置）。
      this.locations.set(JSON.stringify(loc.path), { keyPos: loc.keyPos, valuePos });
    }
    const c = this.peek();
    if (c === undefined) throw this.err("unexpected-eof");
    const path = loc ? loc.path : [];
    if (c === B.LBRACE) return this.parseObject(path);
    if (c === B.LBRACKET) return this.parseArray(path);
    if (c === B.QUOTE) return strVal(this.parseQuoted());
    if (c === B.RBRACE || c === B.RBRACKET || c === B.COMMA || c === B.COLON) {
      throw this.err("invalid-syntax");
    }
    if (c === B.BACKSLASH) throw this.err("invalid-escape");
    return classify(this.parseBare());
  }

  parseBare() {
    const start = this.pos;
    while (this.pos < this.s.length && isBare(this.s[this.pos])) this.pos++;
    if (this.pos === start) throw this.err("invalid-syntax");
    return this.decode(start, this.pos);
  }

  parseQuoted() {
    this.pos++; // opening `"`
    const out = [];
    for (;;) {
      const c = this.peek();
      if (c === undefined) throw this.err("unexpected-eof");
      this.pos++;
      if (c === B.QUOTE) break;
      if (c !== B.BACKSLASH) { out.push(c); continue; }
      const e = this.peek();
      if (e === undefined) throw this.err("unexpected-eof");
      this.pos++;
      switch (e) {
        case B.BACKSLASH: out.push(B.BACKSLASH); break;
        case B.QUOTE: out.push(B.QUOTE); break;
        case 0x6e: out.push(B.LF); break;       // n
        case 0x74: out.push(B.TAB); break;      // t
        case 0x72: out.push(B.CR); break;       // r
        case 0x30: out.push(0); break;          // 0
        case 0x75: {                            // uXXXX
          const cp = this.parseHex4();
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
            throw this.err("invalid-unicode");
          }
          for (const b of encoder.encode(String.fromCodePoint(cp))) out.push(b);
          break;
        }
        default: throw this.err("invalid-escape");
      }
    }
    return decoder.decode(Uint8Array.from(out));
  }

  parseHex4() {
    let v = 0;
    for (let i = 0; i < 4; i++) {
      const c = this.peek();
      if (c === undefined) throw this.err("unexpected-eof");
      this.pos++;
      let d;
      if (c >= 0x30 && c <= 0x39) d = c - 0x30;
      else if (c >= 0x61 && c <= 0x66) d = c - 0x61 + 10;
      else if (c >= 0x41 && c <= 0x46) d = c - 0x41 + 10;
      else throw this.err("invalid-unicode");
      v = v * 16 + d;
    }
    return v;
  }
}

// classify()：关键字 → i64 → f64（仅含 . / e / E 的 token）→ 字符串。
function classify(tok) {
  if (tok === "null") return null;
  if (tok === "true") return boolVal(true);
  if (tok === "false") return boolVal(false);
  if (/^[+-]?[0-9]+$/.test(tok)) {
    const big = BigInt(tok);
    if (big >= I64_MIN && big <= I64_MAX) return intVal(big.toString());
  }
  if (tok.includes(".") || tok.includes("e") || tok.includes("E")) {
    if (FLOAT_RE.test(tok)) {
      const n = Number(tok);
      if (!Number.isNaN(n)) return floatVal(n);
    }
  }
  return strVal(tok);
}

/// 唯一解析入口：`locations` 为 null 时只出值；为 Map 时同时记录每个 path 的字节位置。
/// 根 path=[] 不经过 parseValue，单独记在跳过前导空白 / 注释之后。
function parseWithLocations(text, locations) {
  const p = new Parser(text, locations);
  p.skipWs();
  if (locations) locations.set("[]", { keyPos: null, valuePos: p.pos });
  if (p.pos === p.s.length) return objVal(new Map());
  let value;
  const c = p.peek();
  if (c === B.LBRACE) value = p.parseObject([]);
  else if (c === B.LBRACKET) value = p.parseArray([]);
  else if (p.topLevelIsObject()) value = p.parseImplicitObject([]);
  else if (c === B.QUOTE) value = strVal(p.parseQuoted());
  else value = classify(p.parseBare());
  p.skipWs();
  if (p.pos !== p.s.length) throw p.err("trailing-data");
  return value;
}

/// 解析文本成值；失败抛 SmliteParseError（kind + UTF-8 字节 pos）。
export function parseSmlite(text) {
  return parseWithLocations(text, null);
}

/// 解析并附带路径位置表：Map<JSON.stringify(path), { keyPos, valuePos }>。
/// 根与数组元素 keyPos 为 null；重复键记最终生效那次的偏移；失败与 parseSmlite 同口径抛错。
export function parseSmliteDocument(text) {
  const locations = new Map();
  const value = parseWithLocations(text, locations);
  return { value, locations };
}

/// 不抛异常的解析入口：{ ok, value } 或 { ok:false, error:{ kind, pos, message } }。
export function parseSmliteSafe(text) {
  try {
    return { ok: true, value: parseSmlite(text) };
  } catch (e) {
    if (e instanceof SmliteParseError) {
      return { ok: false, error: { kind: e.kind, pos: e.pos, message: e.message } };
    }
    throw e;
  }
}

/// UTF-8 字节偏移 → { line, col }；col 按 VS Code Position 的 UTF-16 码元计。
export function byteOffsetToPosition(text, byteOffset) {
  const bytes = encoder.encode(text);
  let off = Number.isFinite(byteOffset) ? Math.trunc(byteOffset) : 0;
  off = Math.max(0, Math.min(off, bytes.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < off; i++) {
    if (bytes[i] === B.LF) { line++; lineStart = i + 1; }
  }
  return { line, col: decoder.decode(bytes.subarray(lineStart, off)).length };
}

const bitsBuffer = new ArrayBuffer(8);
const bitsView = new DataView(bitsBuffer);

/// f64 的 IEEE-754 位型（16 位十六进制），供夹具精确比较浮点值。
export function floatBitsHex(n) {
  bitsView.setFloat64(0, n, false);
  const hi = bitsView.getUint32(0, false);
  const lo = bitsView.getUint32(4, false);
  return ((BigInt(hi) << 32n) | BigInt(lo)).toString(16).padStart(16, "0");
}

/// 值的可比较形状：与 Rust 测试侧的 shape() 逐项对应（对象保留插入序）。
export function valueShape(v) {
  if (v === null) return ["null"];
  switch (v.$t) {
    case "bool": return ["bool", v.$v];
    case "int": return ["int", v.$v];
    case "float": return ["float", floatBitsHex(v.$v)];
    case "str": return ["str", v.$v];
    case "arr": return ["arr", v.$v.map(valueShape)];
    case "obj": return ["obj", [...v.$v].map(([k, val]) => [k, valueShape(val)])];
    default: throw new Error(`unknown smlite value tag: ${v.$t}`);
  }
}
