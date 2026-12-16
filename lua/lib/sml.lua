-- SPDX-License-Identifier: MulanPSL-2.0
-- lib/sml.soup  (soupkg v1.8)
-- sml = SNOWARE Markup Language：声明式数据/配置格式，定位为 JSON/YAML 的替代品。
--
-- 相对 JSON/YAML 的改进：
--   1) 引号可选：裸词即字符串（JSON 强制引号；YAML 裸词有类型歧义）。
--   2) 块冒号可省：`address { }` 与 `address: { }` 等价（更接近 Caddyfile）。
--   3) 数组分隔灵活：`[ a b c ]`、每行一个、或 `{..}, {..}` 逗号可选。
--   4) 片段继承：`@name { ... }` 定义片段，`&name` 引用（比 YAML anchor 直观）。
--   5) 环境变量内联：`$env.VAR` 在标量值处展开为 os.getenv("VAR")。
--   6) 注释：单行 `#` / `--` / `//`；多行 `/* */` 与 `_* *_`（JSON 不支持）。
--   7) 类型自识别：true/false -> bool，null -> nil，数字 -> number，其余 -> string。
--
-- 语法（与用户给定示例一致）：
--   firstName: John
--   age: 27
--   isAlive: true
--   address:
--   {
--       streetAddress: "21 2nd Street"
--       state: NY
--   }
--   phoneNumbers:
--   [
--       { type: home, number: "212 555-1234" }
--       { type: office, number: "646 555-4567" }
--   ]
--   children: []
--   spouse: null
--
-- API：
--   sml.load(text)      -> value, err   （解析；err 为 nil 表示成功）
--   sml.loads(text)     -> 同 load（别名）
--   sml.dump(value)     -> string        （序列化回 sml 文本，便于校验/round-trip）
--   块（带类型名）表示为 { __type="pool", __name="greeter", ...fields }。

-- 文本工具（引号判据 / 转义 / 数字形态）：见 `lib/sml/strings.lua`。
local sml_strings = require("lib.sml.strings")
local sml_looks_number = sml_strings.looks_number
local sml_needs_quote = sml_strings.needs_quote
local sml_escape_str = sml_strings.escape

local Sml = {}
Sml.__index = Sml

-- 错误码本地化信息查找（W25，由 errors/gen_js_errors.py 生成 lua/sml_errors.lua）。
-- 与 js/sml-errors.mjs 等五端逐字对齐：中文是默认/源语言，英文缺失回退中文，永不空。
-- 该文件与 lib/sml.soup 同目录，由本模块在加载时 require 一次。
package.path = "./?.lua;" .. package.path
local _sml_errors = require("sml_errors")
-- 模式字符类的码位区间表（由 tools/gen/gen_unicode_tables.py 从 Rust 导出，勿手改）：
-- 四端查同一份数据，`数字`/`字母`/`空白` 的 Unicode 边界才不会各自漂移。
local _pat_uni = require("sml_pattern_unicode")
--- 取一条错误码的完整本地化信息；未知码返回 nil。
---   code   错误码字符串（空/非字符串按未知码处理）
---   locale 可选；缺省/空 = "zh"；以 "en" 开头 = 英文；其它回落中文
---   缺英文：该字段回退中文，永不返回空串
function Sml.error_info(code, locale) return _sml_errors.error_info(code, locale) end

-- 任务 D：tokenize 给出的「每个 token 起始行」表（与 toks 同下标）。
-- 由 load() 每次解析时填上，parse_block 读取用于 `@is` 同行判据。
-- 单线程、一次 load 内用 pcall 解析，无重入，安全。
local _LINES = nil

-- 特性名表：与 Rust FEATURES 同序同名（跨端契约）。值为**位序**（0 起）。
local SML_FEATURE_NAMES = {}
for i, n in ipairs({
  "bareword-string", "include", "env", "contract", "fragment",
  "top-level-array", "namespace", "implicit-ns", "multi-include",
  "glob-include", "regex-include", "ext-rewrite", "when", "for",
  "typed-block", "case-insensitive", "block-name", "type.featag",
  "lex.ident", "type.weak", "lex.quotes",
}) do SML_FEATURE_NAMES[n] = i - 1 end

-- ---------------------------------------------------------------------------
-- 标识符白名单（门控 `lex.ident`）—— 与 Rust `sml-lex/src/identifiers.rs` 同判据
--
-- 白名单：`A-Z` `a-z` `0-9` `_` `-` + 汉字 U+4E00–U+9FFF + 假名 U+3040–U+30FF
--        + 谚文音节 U+AC00–U+D7AF。
-- 六类拒绝共用 `E-LEX-007`，靠 detail 区分：路径保留字符 / 空白与控制 /
-- 不可见（零宽格式 Cf 与组合标记 Mn/Mc）/ 同形字母 / 全角兼容区 / 其余。
--
-- ⚠️ LuaJIT 的字符串是**字节串** ⇒ 遍历字符要先解码 UTF-8（`utf8_codepoints`）。
-- ---------------------------------------------------------------------------
local IDENT_COMBINING = { {0x0300,0x036F}, {0x0483,0x0489}, {0x1AB0,0x1AFF},
  {0x1DC0,0x1DFF}, {0x20D0,0x20FF}, {0xFE20,0xFE2F} }
local IDENT_CF = { {0x00AD,0x00AD}, {0x0600,0x0605}, {0x061C,0x061C}, {0x06DD,0x06DD},
  {0x070F,0x070F}, {0x180E,0x180E}, {0x200B,0x200F}, {0x202A,0x202E}, {0x2060,0x2064},
  {0x2066,0x206F}, {0xFEFF,0xFEFF}, {0xFFF9,0xFFFB}, {0x1D173,0x1D17A},
  {0xE0001,0xE0001}, {0xE0020,0xE007F} }
local IDENT_HOMOGLYPH = { {0x0370,0x03FF}, {0x0400,0x04FF}, {0x0500,0x052F},
  {0x0530,0x058F}, {0x1F00,0x1FFF} }
local IDENT_WIDE = { {0x2E80,0x2EFF}, {0x3000,0x303F}, {0x31C0,0x31EF}, {0xFE30,0xFE4F},
  {0xFF01,0xFF60}, {0xFFE0,0xFFE6} }

local function in_ident_ranges(u, ranges)
  for _, r in ipairs(ranges) do
    if u >= r[1] and u <= r[2] then return true end
  end
  return false
end

-- 本块定义在 `fail` 之前 ⇒ 不能直接引用它（Lua 的 local 在定义处才可见，
-- 这里引用会解析成**全局** fail ⇒ 运行时 nil 调用）。故自带一个同语义的出口：
-- 消息以码开头、码后一个空格，`level = 0`（不插位置前缀，与 fail 同口径）。
local function ident_fail(code, msg)
  error(code .. " sml: " .. msg, 0)
end

-- UTF-8 字节串 → 码点数组。非法字节按 U+FFFD 处理（它不在白名单内 ⇒ 会被拒）。
local function utf8_codepoints(s)
  local out = {}
  local i, n = 1, #s
  while i <= n do
    local c = string.byte(s, i)
    local cp, len
    if c < 0x80 then cp, len = c, 1
    elseif c < 0xC0 then cp, len = 0xFFFD, 1
    elseif c < 0xE0 then cp, len = c - 0xC0, 2
    elseif c < 0xF0 then cp, len = c - 0xE0, 3
    elseif c < 0xF8 then cp, len = c - 0xF0, 4
    else cp, len = 0xFFFD, 1 end
    -- 续字节校验与累加：不全对就退化成单字节 U+FFFD（宁可报错，别放行半个字符）
    local ok = true
    for k = 1, len - 1 do
      local b = string.byte(s, i + k)
      if not b or b < 0x80 or b > 0xBF then ok = false break end
      cp = cp * 64 + (b - 0x80)
    end
    if not ok then cp, len = 0xFFFD, 1 end
    out[#out + 1] = cp
    i = i + len
  end
  return out
end

-- 标识符用的是什么**文字系统**（只服务「每契约单一语种」，不参与单字符合法性判定）。
-- 汉字与假名算**同一族**（日文里汉字与假名本来就混写），与 Rust `Script::Cjk` 同口径。
local function ident_script(s)
  for _, u in ipairs(utf8_codepoints(s)) do
    if (u >= 0x41 and u <= 0x5A) or (u >= 0x61 and u <= 0x7A) then return "拉丁字母"
    elseif (u >= 0x4E00 and u <= 0x9FFF) or (u >= 0x3040 and u <= 0x30FF) then return "汉字/假名"
    elseif u >= 0xAC00 and u <= 0xD7AF then return "谚文" end
  end
  return nil
end

-- 校验一个标识符（键名 / 契约名 / featag 名）｜ 与 Rust `check_ident_err` 同判据。
-- `at` 是**字符序号**（1 起算），不是字节偏移 —— 与错误文案一致。
local function check_ident(s)
  if type(s) ~= "string" or s == "" then
    ident_fail("E-LEX-007", "标识符为空")
  end
  local at = 0
  for _, u in ipairs(utf8_codepoints(s)) do
    at = at + 1
    local hex = string.format("U+%04X", u)
    local ch = (u >= 0x20 and u < 0x7F) and string.char(u) or "?"
    if (u >= 0x41 and u <= 0x5A) or (u >= 0x61 and u <= 0x7A) or (u >= 0x30 and u <= 0x39)
       or u == 0x5F or u == 0x2D then
      -- A-Z a-z 0-9 _ -（通过）
    elseif u >= 0x4E00 and u <= 0x9FFF then
      -- 汉字（通过）
    elseif u >= 0x3040 and u <= 0x30FF then
      -- 假名（通过）
    elseif u >= 0xAC00 and u <= 0xD7AF then
      -- 谚文音节（通过）
    elseif u == 0x2E or u == 0x5B or u == 0x5D then
      ident_fail("E-LEX-007", "第 " .. at .. " 个字符 `" .. ch .. "`（" .. hex ..
        "）是路径语法保留字符，键名里不能出现 `.` `[` `]`")
    elseif u <= 0x20 or u == 0x7F or u == 0xA0 or u == 0x1680 or u == 0x205F
       or (u >= 0x2000 and u <= 0x200A) or u == 0x2028 or u == 0x2029 then
      ident_fail("E-LEX-007", "第 " .. at .. " 个字符是空白或控制字符（" .. hex .. "）")
    elseif in_ident_ranges(u, IDENT_COMBINING) then
      ident_fail("E-LEX-007", "第 " .. at .. " 个字符是组合标记（Mn/Mc，非预组合 ⇒ 非 NFC）（" .. hex ..
        "）——不可见，且能伪造看起来一样的名字")
    elseif in_ident_ranges(u, IDENT_CF) then
      ident_fail("E-LEX-007", "第 " .. at .. " 个字符是零宽/格式字符（Cf）（" .. hex ..
        "）——不可见，且能伪造看起来一样的名字")
    elseif in_ident_ranges(u, IDENT_HOMOGLYPH) then
      ident_fail("E-LEX-007", "第 " .. at .. " 个字符 `" .. ch .. "`（" .. hex ..
        "）是与拉丁字母同形的西里尔 / 希腊 / 亚美尼亚字母；声明处只允许一种字形，请改用 ASCII")
    elseif in_ident_ranges(u, IDENT_WIDE) then
      ident_fail("E-LEX-007", "第 " .. at .. " 个字符 `" .. ch .. "`（" .. hex ..
        "）是全角 / 兼容区字符：与半角混用会「看起来一样、比较不等」")
    else
      ident_fail("E-LEX-007", "第 " .. at .. " 个字符 `" .. ch .. "`（" .. hex ..
        "）不在白名单内（只允许字母数字、`_` `-`、汉字 / 假名 / 谚文）")
    end
  end
end

-- 当前文档的特性开关（每次 load 重置为基线 0..7）。nil / false = 关。
local _FEATURES = nil

-- `@for` 的循环变量绑定（每次 load 重置；展开时临时设置，展开完恢复）。
-- `@for` loop-variable bindings, reset per load and restored after expansion.
local _LOOP_VARS = nil

-- 诊断（warning）收集：只有 `Sml.parse_with_warnings` 才建表，默认零开销。
-- Diagnostics sink: only `Sml.parse_with_warnings` allocates it.
local _WARNINGS = nil

-- 版本字面量 → 主版本号（`docs/swsml/spec/version.md` §1）。
-- 1..4 = 本实现支持；5 = 5.0 族（Dev，未启用）；0 = 无法识别。
-- 接受 `vN` / `N` / `N.0` / `N0`（连写）与代号 `camelia`（等价 50）。
-- | 1..4 supported, 5 future (5.0 family), 0 unknown.
local function version_lit_major(raw)
  local s = tostring(raw or "")
  if #s >= 2 and string.sub(s, 1, 1) == '"' and string.sub(s, -1) == '"' then
    s = string.sub(s, 2, -2)
  end
  if s == "camelia" then return 5 end
  if string.sub(s, 1, 1) == "v" or string.sub(s, 1, 1) == "V" then s = string.sub(s, 2) end
  local d = string.match(s, "^([1-9])")
  if not d then return 0 end
  local major = tonumber(d)
  if #s == 1 or string.match(s, "^%d%.0$") or string.match(s, "^%d0$") then
    return major
  end
  return 0
end

------------------------------------------------------------------------------
-- 引号族：与 Rust `sml_lex::scan_string_at` 同判据的唯一结构扫描。
-- 词法与 `@feature` 预扫共用，杜绝「区间表认 `'`、词法器不认」这类同端打架。
local PLAIN_MARK = "\1"   -- 不插值字符串的内部 token 前缀（源文里不会出现 SOH）

local function scan_string_at(text, start, quotes)
  local q = string.sub(text, start, start)
  if q ~= '"' and q ~= "'" then return nil end
  if q == "'" and not quotes then return nil end
  local n = #text
  local triple = start + 2 <= n and string.sub(text, start + 1, start + 1) == q
    and string.sub(text, start + 2, start + 2) == q
  local kind
  if q == '"' then kind = triple and "tripleDouble" or "double"
  else kind = triple and "tripleSingle" or "single" end
  local content_start = start + (triple and 3 or 1)
  local has_escapes = (kind ~= "tripleSingle")
  local i = content_start
  while i <= n do
    local closes
    if triple then
      closes = string.sub(text, i, i) == q and i + 2 <= n
        and string.sub(text, i + 1, i + 1) == q and string.sub(text, i + 2, i + 2) == q
    else
      closes = string.sub(text, i, i) == q
    end
    if closes then
      return { kind = kind, content_start = content_start, content_end = i - 1,
               stop = i + (triple and 2 or 0), closed = true, has_escapes = has_escapes }
    end
    if has_escapes and string.sub(text, i, i) == "\\" then i = i + 2 else i = i + 1 end
  end
  return { kind = kind, content_start = content_start, content_end = n,
           stop = n, closed = false, has_escapes = has_escapes }
end

-- 字符串区间表（1 起算、闭区间），供 `@feature` 预扫排除字符串内的行。
local function compute_string_spans(text, quotes)
  local spans = {}
  local i, n = 1, #text
  while i <= n do
    local c, c2 = string.sub(text, i, i), string.sub(text, i + 1, i + 1)
    if c == "#" or (c == "-" and c2 == "-") or (c == "/" and c2 == "/") then
      while i <= n and string.sub(text, i, i) ~= "\n" do i = i + 1 end
    elseif c == "/" and c2 == "*" then
      i = i + 2
      while i <= n and not (string.sub(text, i, i) == "*" and string.sub(text, i + 1, i + 1) == "/") do i = i + 1 end
      i = i + 2
    elseif c == "_" and c2 == "*" then
      i = i + 2
      while i <= n and not (string.sub(text, i, i) == "*" and string.sub(text, i + 1, i + 1) == "_") do i = i + 1 end
      i = i + 2
    elseif c == '"' or (c == "'" and quotes) then
      local sc = scan_string_at(text, i, quotes)
      if sc then
        spans[#spans + 1] = { i, sc.stop }
        i = math.max(sc.stop + 1, i + 1)
      else i = i + 1 end
    else
      i = i + 1
    end
  end
  return spans
end

local function pos_in_spans(spans, pos)
  for _, s in ipairs(spans) do
    if pos >= s[1] and pos <= s[2] then return true end
  end
  return false
end

-- 预处理：扫行首的 `@feature enable|disable <名>`，算出初始特性集（表，位序 0 起）。
-- 必须在 tokenize 前调用（与 Rust `strip_features` 同定位）：顶层数组形态判定
-- 等都要看到 `@feature` 的效果。解析主循环仍会再处理（幂等）。
local function scan_features(text, quotes)
  local feats = {}
  for b = 0, 7 do feats[b] = true end
  local pos, n = 1, #text
  local spans = compute_string_spans(text, quotes or false)
  while pos <= n do
    local eol = string.find(text, "\n", pos, true)
    local line
    if eol then line = string.sub(text, pos, eol - 1) else line = string.sub(text, pos) end
    local lead = string.match(line, "^[ \t]*")
    local rest = string.sub(line, #lead + 1)
    local sub = string.match(rest, "^@feature[ \t]+(%a+)")
    if (sub == "enable" or sub == "disable") and not pos_in_spans(spans, pos) then
      local on = (sub == "enable")
      local tail = string.sub(rest, #("@feature") + 1)
      tail = string.gsub(tail, "^[ \t]+" .. sub, "")
      for name in string.gmatch(tail, "[%w_%.%-]+") do
        local bit = SML_FEATURE_NAMES[name]
        if bit ~= nil then
          if on then feats[bit] = true else feats[bit] = nil end
        end
      end
    end
    if not eol then break end
    pos = eol + 1
  end
  return feats
end

-- 迭代到不动点：`lex.quotes` 位决定字符串区间，区间又决定哪些 `@feature` 行算指令。
local function scan_features_fixed(text)
  local quotes = false
  local feats
  for _ = 1, 4 do
    feats = scan_features(text, quotes)
    local declared = (feats[20] == true)
    if declared == quotes then break end
    quotes = declared
  end
  return feats
end

------------------------------------------------------------------------------
-- 弱绑定（`@weakbind`）：内置契约表注入 + 只读软校验 + 旁路表
-- 依据 `docs/swsml/spec/weakbind.md`：库里**不内置任何业务契约**，内置表由宿主注入；
-- 软校验**只读** —— 不填默认值、不删改键，只出 `W-CONTRACT-001`。
------------------------------------------------------------------------------
-- 旁路表（`@weakbind` 的记录，**不进主树**）；只有 parse_with_builtins 才建表。
local _WEAK_BINDS = nil
-- 文档级 `@weakdoc` profile 名集合（判重 E-PARSE-030，不进主树）。
local _WEAK_DOCS = nil
-- 宿主注入的内置契约表；nil = 整段软校验跳过（空表护栏）。
local _BUILTIN = nil
-- 当前块的路径栈（键名；数组元素写成 `[n]`）。调用方在 parse_block 前设 _ENTER_KEY。
local _PATH = nil
local _ENTER_KEY = nil

-- 拼出「祖先路径 + 本级键」：键名用 `.` 连接，`[n]` 段不加点。
local function weak_path(leaf)
  local out = ""
  if _PATH then
    for k = 1, #_PATH do
      local seg = _PATH[k]
      if k > 1 and string.sub(seg, 1, 1) ~= "[" then out = out .. "." end
      out = out .. seg
    end
  end
  if leaf and leaf ~= "" then
    if out ~= "" and string.sub(leaf, 1, 1) ~= "[" then out = out .. "." end
    out = out .. tostring(leaf)
  end
  return out
end

local function weak_warn(line, msg)
  if _WARNINGS then
    _WARNINGS[#_WARNINGS + 1] = {
      code = "W-CONTRACT-001",
      message = msg,
      line = line or 0,
    }
  end
end

-- 内置表里的字段按名字排序后遍历：warning 顺序稳定，便于用例断言。
local function builtin_fields(contract)
  if not _BUILTIN then return nil, nil end
  local c = _BUILTIN[contract]
  if not c or type(c.fields) ~= "table" then return nil, nil end
  local names = {}
  for name in pairs(c.fields) do names[#names + 1] = name end
  table.sort(names)
  return c.fields, names
end

-- 声明侧：`@weakbind X { 字段: 类型 }` 的每个字段与内置表比对（只读）。
local function weak_check_decl(cname, fname, tyname, line)
  local fields = builtin_fields(cname)
  if not fields then return end          -- 契约名不在表里：已在声明处报过
  local f = fields[fname]
  if not f then
    weak_warn(line, "契约 `" .. cname .. "` 没有字段 `" .. tostring(fname) .. "`")
    return
  end
  if tyname and (f.type or "any") ~= tyname then
    weak_warn(line, "字段 `" .. cname .. "." .. tostring(fname) .. "` 的类型与内置契约不同")
  end
end

-- 块内容侧：缺必填 / 类型 / 区间 / 枚举（四类），**只读**，绝不改树。
local function weak_check_block(cname, node, line)
  local fields, names = builtin_fields(cname)
  if not fields or type(node) ~= "table" then return end
  for _, fname in ipairs(names) do
    local f = fields[fname]
    local v = node[fname]
    if v == nil then
      if f.required then
        weak_warn(line, "块里缺必填字段 `" .. cname .. "." .. fname .. "`")
      end
    else
      local ty = f.type or "any"
      local ok = true
      if ty == "str" then
        ok = (type(v) == "string")
      elseif ty == "int" then
        ok = (type(v) == "number") and (v == math.floor(v))
      elseif ty == "num" then
        ok = (type(v) == "number")
      elseif ty == "bool" then
        ok = (type(v) == "boolean")
      elseif ty == "enum" then
        ok = false
        if type(v) == "string" and type(f.values) == "table" then
          for _, ev in ipairs(f.values) do
            if ev == v then ok = true; break end
          end
        end
      end
      if not ok then
        weak_warn(line, "字段 `" .. cname .. "." .. fname .. "` 与内置契约类型不符")
      elseif type(v) == "number"
             and ((f.min ~= nil and v < f.min) or (f.max ~= nil and v > f.max)) then
        weak_warn(line, "字段 `" .. cname .. "." .. fname .. "` 超出内置契约的区间")
      end
    end
  end
end

function Sml.new()
  return setmetatable({}, Sml)
end

------------------------------------------------------------------------------
-- 错误码约定（W10）—— 与 c/sml.h、cpp/sml.hpp 同一口径
--
--   失败消息**以错误码开头**，码与文案之间用一个空格分隔，形如
--       "E-PARSE-001 sml: 未闭合的块（遇到文件结尾，缺少结束符号 }）"
--   码内不含空格，故调用方取「第一个空格之前」的部分即为码：
--       local code = err:match("^(%S+)")
--   码是稳定契约、文案不是（各端措辞可以不同，码相同即同一件事）。
--   码表（唯一事实来源）见 errors/codes.sml。
--
-- ⚠️ `error(msg, 0)` 的 level=0 是**必须**的：Lua 默认会往消息前面插一段位置
--    （"lua/lib/sml.soup:229: ..."），那会把码挤到消息中间，调用方按「首个空格
--    之前」取码就会拿到 "lua/lib/sml.soup:229:" 这种东西 —— 码等于白加。
--    level=0 同时也让 pcall 捕到的消息与抛出的完全一致，外层包装能据此判断
--    「这条已经带码了，别再包一层」。
------------------------------------------------------------------------------
local function fail(code, msg)
  error(code .. " sml: " .. msg, 0)
end

-- 消息是否已经带码（E-XXX-NNN / W-XXX-NNN / I-XXX-NNN 开头）
local function has_code(msg)
  return string.match(msg, "^[EWI]%-%u+%-%d%d%d ") ~= nil
end

-- 把 Unicode 码点编成 UTF-8（照 c/sml.c 的 put_utf8，LuaJIT 5.1 未必有 utf8 库）。
local function put_utf8(cp)
  if cp <= 0x7F then
    return string.char(cp)
  elseif cp <= 0x7FF then
    return string.char(0xC0 + math.floor(cp / 0x40), 0x80 + (cp % 0x40))
  elseif cp <= 0xFFFF then
    return string.char(0xE0 + math.floor(cp / 0x1000),
                       0x80 + math.floor((cp % 0x1000) / 0x40),
                       0x80 + (cp % 0x40))
  else
    return string.char(0xF0 + math.floor(cp / 0x40000),
                       0x80 + math.floor((cp % 0x40000) / 0x1000),
                       0x80 + math.floor((cp % 0x1000) / 0x40),
                       0x80 + (cp % 0x40))
  end
end

------------------------------------------------------------------------------
-- 深度上限（W15）—— 与其它端**同为 128 层**（Rust `MAX_VALUE_DEPTH`、
-- C/C++ `SML_MAX_VALUE_DEPTH`），超限报 `E-LIMIT-001`。
--
-- 计法：**文档根不算一层**（根 = 0 层）。每进一个块（`a { … }`）或一个数组
-- （`k: [ … ]`）层数 +1，进入前判 `depth > MAX_VALUE_DEPTH`。于是
--   `("a { "):rep(128)`（128 层）照常解析；第 129 层起报 E-LIMIT-001。
-- 为什么用**参数**逐层传递而不是一个可变计数器：
--   * 变量计数器必须先加后减，一旦哪个提前 return 漏了减，上限就会随着深度
--     累积而失效；参数在每层栈帧里各自独立，不需要递减，也无从「复位」——
--     而「超限后把深度复位为 0」正是 C/C++ 踩过的坑（复位不会让栈帧退回去，
--     外层循环又从 0 往下钻，「每 128 层一轮」反复压栈，10 万层照样打穿栈）。
--   * 超限时 fail() → error() 会沿 pcall 一路退栈到 Sml.load，中途**没有**
--     任何 protected call 会拦住它，所以不会留下半截树被当成成功返回。
-- 无深度参数的调用：`depth == nil` 会让下面的比较当场报 Lua 错（被 Sml.load
--   的 pcall 兜成 E-PARSE-012）—— 是响的，不是静默放行。**新增递归入口必须
--   一并把 depth 传下去**，否则就是绕过上限（C++ 的纯块嵌套就是这么被打穿的）。
------------------------------------------------------------------------------
local MAX_VALUE_DEPTH = 128

local function enter_depth(depth)
  if depth > MAX_VALUE_DEPTH then
    fail("E-LIMIT-001",
         "嵌套过深（超过 " .. MAX_VALUE_DEPTH .. " 层），疑似递归或恶意输入")
  end
end

-------------------------------------------------------------------------------
-- 数组标记（修 Lua 不支持嵌套数组 · 同 W17 给 C 修的缺陷同族）：parse_array 产出的
-- 表统一打上 ARRAY_MT 元表，让序列化能区分「空数组 `[]`」与「空对象 `{}`」——
-- 否则两者都是空表 `{}`，`b: []` 会被 dump 成 `b: {}`、与 Rust 的 `b: []` 值树不一致
-- （见 conformance 07）。块由 parse_block 产出、不带此元表；deep_copy 会原样保留元表
-- （见 deep_copy 的 setmetatable），故片段 / 契约默认值里的数组经拷贝后仍被识别为数组。
-- 块与数组共用同一深度计数器（见 MAX_VALUE_DEPTH 注释），故 128 层放行 / 第 129 层
-- 报 E-LIMIT-001 对嵌套数组与嵌套块同口径。
-------------------------------------------------------------------------------
local ARRAY_MT = {}
-- 导出给 `.ambr` 写入器：它需要区分「空数组」与「空对象」，而两边各自 new 一个
-- 元表就永远认不出对方。｜ Shared marker so ambr_pack recognises our empty arrays.
Sml.ARRAY_MT = ARRAY_MT

-- 是否为「数组」：带 ARRAY_MT 标记者优先；否则回退到旧的「有整数键 1..n 且无非数字键」
-- 判定（兼容直接喂给 Sml.dump 的普通表、以及 set_field 由重复键合成的数组）。
local function is_array(v)
  if type(v) ~= "table" or v.__type ~= nil then return false end
  if getmetatable(v) == ARRAY_MT then return true end
  if #v == 0 or v[1] == nil then return false end
  for k in pairs(v) do
    if type(k) ~= "number" then return false end
  end
  return true
end

-- 数组元素里的 `null` 哨兵（嵌套数组用例 06 需要）。
-- Lua 的表数组无法保存 nil（会出现空洞、ipairs 在第一个 nil 处就截断），
-- 而 SML 数组允许元素为 null，故把「数组元素位置」的 `null` 存成唯一哨兵而非 nil。
-- ⚠️ 仅在 parse_array 的数组元素位置使用；键位置的 `k: null` 仍按既有语义
--    （nil = 缺失，在 Lua 模型里与「null 即缺字段」同义）保持不变，不去动它。
-- dump 时输出 `null`；deep_copy 返回同一引用（否则拷贝出的哨兵与 NULL 不是同一对象，
--    `==` 比较会失配）。
local NULL = {}

------------------------------------------------------------------------------
-- 词法：逐字符扫描，产出 token 流
--   独立 token：{ } [ ] ,
--   引号串：保留内部空格/转义
--   其余按空白分词；`#` 行注释（引号外）
--   冒号 `:` 独立成 token（便于 `key: value` 识别）
------------------------------------------------------------------------------
-- `"…"` / `"""…"""` 的解码：沿用既有双引号转义集（未知转义 004 / Unicode 005 /
-- 转义后遇 EOF 006），插值仍由 coerce 统一处理。
local function decode_double(s)
  local qb = {}
  local j = 1
  local n = #s
  while j <= n do
    local cc = string.sub(s, j, j)
    if cc == "\\" then
      if j >= n then fail("E-LEX-006", "字符串中的转义符后遇到文件结束") end
      j = j + 1
      local e = string.sub(s, j, j)
      if e == "n" then qb[#qb+1] = "\n"
      elseif e == "t" then qb[#qb+1] = "\t"
      elseif e == "r" then qb[#qb+1] = "\r"
      elseif e == "0" then qb[#qb+1] = "\0"
      elseif e == "\\" then qb[#qb+1] = "\\"
      elseif e == '"' then qb[#qb+1] = '"'
      elseif e == "u" then
        local has_brace = false
        if string.sub(s, j + 1, j + 1) == "{" then has_brace = true; j = j + 1 end
        local cp, cnt, bad = 0, 0, false
        while true do
          if has_brace then
            if string.sub(s, j + 1, j + 1) == "}" then j = j + 1; break end
            if j >= n then bad = true; break end
          else
            if cnt >= 4 then break end
          end
          local h = tonumber(string.sub(s, j + 1, j + 1), 16)
          if h == nil then bad = true; break end
          cp = cp * 16 + h
          cnt = cnt + 1
          j = j + 1
        end
        if not bad and not has_brace and cnt ~= 4 then bad = true end
        if not bad and cnt == 0 then bad = true end
        if not bad and (cp > 0x10FFFF or (cp >= 0xD800 and cp <= 0xDFFF)) then bad = true end
        if bad then
          fail("E-LEX-005", "Unicode 转义非法（位数不足、非十六进制、或非法码点）")
        else
          qb[#qb+1] = put_utf8(cp)
        end
      else
        fail("E-LEX-004", "字符串含未知转义符 \\" .. e .. "（仅支持 \\n \\t \\r \\0 \\\" \\\\ \\uXXXX）")
      end
    else
      qb[#qb+1] = cc
    end
    j = j + 1
  end
  return table.concat(qb)
end

-- `'…'` 只认 `\\` 与 `\'`；`'''…'''` 完全原样。二者都不插值。
local function unescape_single(s)
  local out = {}
  local i, n = 1, #s
  while i <= n do
    local c = string.sub(s, i, i)
    if c == "\\" then
      local nx = (i < n) and string.sub(s, i + 1, i + 1) or ""
      if nx == "\\" or nx == "'" then
        out[#out + 1] = nx
        i = i + 2
      else
        out[#out + 1] = "\\"
        i = i + 1
      end
    else
      out[#out + 1] = c
      i = i + 1
    end
  end
  return table.concat(out)
end

local function tokenize(text, quotes)
  local toks = {}
  local lines = {}   -- 与 toks 同下标：每个 token 的起始行（1 起；任务 D 的 @is 同行判据用）
  local i, n = 1, #text
  local buf = {}
  local cur_line = 1
  local function flush()
    if #buf > 0 then
      toks[#toks+1] = table.concat(buf)
      lines[#toks] = cur_line
      buf = {}
    end
  end
  while i <= n do
    local c = string.sub(text, i, i)
    local c2 = (i < n) and string.sub(text, i + 1, i + 1) or ""
    if c == "$" and c2 == "{" then
      -- `${var}` 整体作为一个 Word（`@for` 插值）：否则 `{` / `}` 会被当结构记号切开，
      -- 键名位置也认不出 `${`（`${h}_port` 会散成 `${h`、`}`、`_port`）。
      -- Keep `${var}` as one Word so it survives structural splitting.
      local close = string.find(text, "}", i + 2, true)
      if close then
        buf[#buf + 1] = string.sub(text, i, close)
        i = close + 1
      else
        buf[#buf + 1] = c
        i = i + 1
      end
    elseif c == "#" then
      -- 单行注释：跳到行尾
      while i <= n and string.sub(text, i, i) ~= "\n" do i = i + 1 end
    elseif c == "-" and c2 == "-" then
      -- `--` 单行注释：跳到行尾
      while i <= n and string.sub(text, i, i) ~= "\n" do i = i + 1 end
    elseif c == "/" and c2 == "/" then
      -- `//` 单行注释到行尾
      while i <= n and string.sub(text, i, i) ~= "\n" do i = i + 1 end
    elseif c == "/" and c2 == "*" then
      -- `/*` 多行注释，直到 `*/`
      i = i + 2
      local closed = false
      while i <= n do
        local a = string.sub(text, i, i)
        local b = (i < n) and string.sub(text, i + 1, i + 1) or ""
        if a == "\n" then cur_line = cur_line + 1 end
        if a == "*" and b == "/" then i = i + 2; closed = true; break end
        i = i + 1
      end
      if not closed then fail("E-LEX-002", "未闭合的块注释 /* ... */（遇到文件结尾）") end
    elseif c == "_" and c2 == "*" then
      -- `_*` 多行注释，直到 `*_`
      i = i + 2
      local closed = false
      while i <= n do
        local a = string.sub(text, i, i)
        local b = (i < n) and string.sub(text, i + 1, i + 1) or ""
        if a == "\n" then cur_line = cur_line + 1 end
        if a == "*" and b == "_" then i = i + 2; closed = true; break end
        i = i + 1
      end
      if not closed then fail("E-LEX-003", "未闭合的块注释 _* ... *_（遇到文件结尾）") end
    elseif c == '"' or (c == "'" and quotes) then
      flush()
      local sc = scan_string_at(text, i, quotes)
      if not sc then
        buf[#buf+1] = c
        i = i + 1
      else
        local raw = string.sub(text, sc.content_start, sc.content_end)
        local val, plain
        if sc.kind == "single" then val = unescape_single(raw); plain = true
        elseif sc.kind == "tripleSingle" then val = raw; plain = true
        else val = decode_double(raw); plain = false end
        if not sc.closed then
          if not plain and #raw > 0 and string.sub(raw, #raw, #raw) == "\\" then
            fail("E-LEX-006", "字符串中的转义符后遇到文件结束")
          end
          fail("E-LEX-001", "字符串未闭合（缺少结束引号）")
        end
        toks[#toks+1] = plain and (PLAIN_MARK .. val) or ('"' .. val .. '"')
        lines[#toks] = cur_line
        i = sc.stop + 1
      end
    elseif c == "{" or c == "}" or c == "[" or c == "]" or c == "," then
      flush()
      toks[#toks+1] = c
      lines[#toks] = cur_line
      i = i + 1
    elseif c == "@" then
      -- `@` 仅当位于**词首**时才是片段定义标记（`@base { ... }`）。
      -- 出现在词中间时（典型如邮箱 `a@b.c`）必须作为普通字符保留：
      -- 否则 `a@b.c` 会被切成 "a" + "@" + "b.c"，后半段在解析时被丢弃，
      -- 导致邮箱静默损坏为 "a"。
      if #buf == 0 then
        -- 孤立 `@`：其后紧跟空白 / 行尾 ⇒ 没有指令名或片段名。
        -- 与 Rust 的 `Tok::BareAt` 同判据（sml-lex/src/lib.rs 的 `'@'` 分支）。
        local nxt = (i + 1 <= n) and string.sub(text, i + 1, i + 1) or ""
        local bare = (nxt == "" or nxt == " " or nxt == "\t" or nxt == "\n" or nxt == "\r")
        flush()
        toks[#toks+1] = bare and "@bare" or "@"
        lines[#toks] = cur_line
      else
        buf[#buf+1] = c
      end
      i = i + 1
    elseif c == ":" then
      flush()
      toks[#toks+1] = ":"
      lines[#toks] = cur_line
      i = i + 1
    elseif c == " " or c == "\t" or c == "\n" or c == "\r" then
      flush()
      if c == "\n" then cur_line = cur_line + 1 end
      i = i + 1
    else
      buf[#buf+1] = c
      i = i + 1
    end
  end
  flush()
  return toks, lines
end

------------------------------------------------------------------------------
-- 标量识别：引号串 / true / false / null / 数字 / 裸词
------------------------------------------------------------------------------
local deep_copy  -- 前向声明

local function coerce(tok, fragments)
  if tok == nil then return nil end
  -- `'…'` / `'''…'''` 已解码完毕且不插值：`\1` 前缀只用于区分 token 形态。
  if string.sub(tok, 1, 1) == PLAIN_MARK then return string.sub(tok, 2) end
  -- featag（B2）：`!` 只在块头的 featag 区里是记号；出现在**值位置**就是歧义
  -- （`a: !b` —— 字符串还是 featag？）。歧义一律报错，**开了 `bareword-string`
  -- 也不豁免**：靠特性绕过歧义等于把「猜」藏进配置里。要写字面量请加引号。
  -- 门控 `type.featag`：未开启时 `!b` 仍是普通裸词，v1–v4 既有文档一字不变。
  if _FEATURES and _FEATURES[17] and string.sub(tok, 1, 1) == "!" then
    fail("E-PARSE-027",
      "值位置不能写以 `!` 开头的裸词；若本意是字符串，请用引号包起来：`" .. tok .. "`")
  end
  -- 引号串（内部支持 $env.VAR 展开）
  if string.sub(tok, 1, 1) == '"' and string.sub(tok, -1) == '"' then
    local inner = string.sub(tok, 2, -2)
    -- `@for` 循环变量插值：`${var}` 是只读绑定，未绑定则原样保留。
    -- Read-only loop-variable interpolation; unknown names stay verbatim.
    if _LOOP_VARS then
      inner = string.gsub(inner, "%${([%w_]+)}", function(n)
        local v = _LOOP_VARS[n]
        if v == nil then return "${" .. n .. "}" end
        return tostring(v)
      end)
    end
    -- 内插 `$env.NAME`（与 Rust `interp_str` 同语义）：NAME 取 [字母数字_ .]，
    -- 取到第一个其它字符为止；名字为空则原样保留 `$env.`。
    -- 原先只认「整串恰为 $env.NAME」，内嵌形式不替换 —— conformance 26 的分歧。
    -- ｜ Inline `$env.NAME`, same as the Rust reference.
    if string.find(inner, "$env.", 1, true) and not (_FEATURES and _FEATURES[2]) then
      fail("E-FEATURE-002", "字符串无法解析：未启用特性 `env`")
    end
    if string.find(inner, "$env.", 1, true) then
      local out, pos = {}, 1
      while true do
        local s, e = string.find(inner, "$env.", pos, true)
        if not s then out[#out + 1] = string.sub(inner, pos); break end
        out[#out + 1] = string.sub(inner, pos, s - 1)
        local rest = string.sub(inner, e + 1)
        local name = string.match(rest, "^[%w_%.]+")
        if name and #name > 0 then
          out[#out + 1] = os.getenv(name) or ""
          pos = e + 1 + #name
        else
          out[#out + 1] = "$env."
          pos = e + 1
        end
      end
      return table.concat(out)
    end
    return inner
  end
  if tok == "true" then return true end
  if tok == "false" then return false end
  if tok == "null" then return nil end
  -- 环境变量内联：$env.VAR（裸词）。门控必须与引号串内插那条路径同判据：
  -- 改前只拦 `"..."` 里的 `$env.`，裸词照旧读宿主环境变量 ⇒
  -- `@feature disable env` 在沙箱里形同虚设。
  local ev = string.match(tok, "^%$env%.(.+)$")
  if ev then
    if not (_FEATURES and _FEATURES[2]) then
      fail("E-FEATURE-002", "裸词 `" .. tok .. "` 无法解析：未启用特性 `env`")
    end
    return os.getenv(ev) or ""
  end
  -- 片段引用：&name
  if string.sub(tok, 1, 1) == "&" then
    local fn = string.sub(tok, 2)
    if fragments and fragments[fn] then
      return deep_copy(fragments[fn])
    end
    fail("E-INCLUDE-006", "片段引用 `&" .. fn .. "` 指向一个不存在的片段")
  end
  -- 数字：支持 123 / 123.5 / .5 / -0.5 / 1e10 / 1E-3
  if string.match(tok, "^%-?%d+%.?%d*$") or
     string.match(tok, "^%-?%.%d+$") or
     string.match(tok, "^%-?%d+%.?%d*[eE][+-]?%d+$") then
    -- 雷6：整数超出 f64 精确范围时**保留字符串**（round-trip 安全）。
    -- 否则 `330106201503071234` 会变成 3.3010620150307e+17（静默改数据）。
    -- 判据：整数形态且 `%.0f` 回写与原文不一致 ⇒ 有精度损失（顺带覆盖 `007` 前导零）。
    if not string.find(tok, "[%.eE]") then
      local signed = string.gsub(tok, "^%+", "")
      -- 超出 i64 的整数：Rust 走 STR-FALLBACK 保留字符串，而 double 会把
      -- `9223372036854775808` 变成 9.2233720368548e+18（既不精确、类型也变了）。
      -- 用**字典序**比位数，避开 double 本身无法表示 i64 上界的问题。
      local digits = string.match(signed, "^%-?(%d+)$")
      if digits then
        local d = string.gsub(digits, "^0+", "")
        if d == "" then d = "0" end
        local neg = string.sub(signed, 1, 1) == "-"
        local lim = neg and "9223372036854775808" or "9223372036854775807"
        if #d > #lim or (#d == #lim and d > lim) then return tok end
      end
      local n = tonumber(tok)
      -- 保留负号比较（`-1` 的 %.0f 是 "-1"，剥号后会误判成精度损失）。
      if n and string.match(signed, "^%-?%d+$")
         and string.format("%.0f", n) ~= signed then
        return tok
      end
    end
    return tonumber(tok)
  end
  -- `bareword-string` 门控：关闭后纯字符串裸词必须加引号（与 Rust 同码 005）
  if not (_FEATURES and _FEATURES[0]) then
    fail("E-FEATURE-005",
      "裸词 `" .. tok .. "` 应写作 `\"" .. tok .. "\"`（bareword-string 已禁用）")
  end
  return tok
end

deep_copy = function(v)
  if v == NULL then return NULL end   -- 保留 null 哨兵同一引用
  if type(v) ~= "table" then return v end
  local t = {}
  for k, val in pairs(v) do
    -- 保留 __type / __name 元数据（片段引用裸块时不丢类型）
    t[k] = deep_copy(val)
  end
  -- 保留数组标记（ARRAY_MT）：片段 / 契约默认值里的数组经拷贝后仍需被识别为数组，
  -- 否则空数组会在 dump 时退化成 {}。
  return setmetatable(t, getmetatable(v))
end

------------------------------------------------------------------------------
-- 契约（W20）：`@contract` / `@is`
--
-- 口径照 rust/sml-parse/src/parser.rs 的 parse_field_spec 与
-- rust/sml-contract/src/lib.rs 的 apply_contract，**码与语义逐条对齐**：
--
--   @contract Name [loose|strict] { field: Type mods... }   定义（不进主树）
--   @is Name                                                 在当前块应用
--
-- 类型：  str / int / num / bool / any / [T] / enum [ a b ] / 契约名（组合）
-- 修饰符：optional / required / default <值> / min <数> / max <数>
--
-- 本阶段**刻意不做**（见 W20 报告）：
--   * E-CONTRACT-007（外置类型）与 E-CONTRACT-009（模式类型）：Lua 没有
--     `@type`，那要 sml-pattern 的引擎，另立；
--   * `array [T]`：Rust 的 parse_field_spec 里**没有** `array` 关键字
--     （`array` 会落成契约引用），故本实现不发明该语法。
--
-- 值模型差异（Lua 表不区分数组/对象、nil 即 null），已登记进报告：
--   * `[]` 与 `{}` 解析后都是空表 → 空表对数组类型放行（Rust 会拒 `{}`）；
--   * `x: null` 与「缺 x」在 Lua 里都是 nil → 显式 null 会被当成缺字段。
------------------------------------------------------------------------------

-- 结构记号：出现在「期望标识符」的位置即为语法错误（与 Rust 的 token 集一致）
local STRUCT_CHARS = { ["{"]=true, ["}"]=true, ["["]=true, ["]"]=true,
                       [","]=true, [":"]=true, ["@"]=true }

local function unquote(tok)
  -- 引号串 token 保留了两端引号（便于 coerce 识别），取名/枚举值时要剥掉
  if type(tok) == "string" and #tok >= 2
     and string.sub(tok, 1, 1) == '"' and string.sub(tok, -1) == '"' then
    return string.sub(tok, 2, -2)
  end
  return tok
end

local function is_word_tok(tok)
  return tok ~= nil and not STRUCT_CHARS[tok]
end

-- 「数组形态」：键全为数字（含空表）。Lua 无从区分 `[]` 与 `{}`，见文件头说明。
local function is_list(v)
  if type(v) ~= "table" then return false end
  for k in pairs(v) do
    if type(k) ~= "number" then return false end
  end
  return true
end

-- min / max 的边界字面量（与 Rust parse_spec_number 同口径）：
--   非数字 → E-PARSE-022；nan / inf / 1e400 等非有限 → E-CONTRACT-010。
-- ⚠️ 必须先拦 nan/inf：LuaJIT 的 tonumber("nan") 是 nil，会错报成 E-PARSE-022，
--    而 Rust 的 "nan".parse::<f64>() 是 Ok(NaN)，随后因非有限报 E-CONTRACT-010。
local function looks_number(tok)
  return string.match(tok, "^[+-]?%d+$") ~= nil
      or string.match(tok, "^[+-]?%d+%.%d*$") ~= nil
      or string.match(tok, "^[+-]?%.%d+$") ~= nil
      or string.match(tok, "^[+-]?%d+%.?%d*[eE][+-]?%d+$") ~= nil
      or string.match(tok, "^[+-]?%.%d+[eE][+-]?%d+$") ~= nil
end

local function parse_bound(tok, what)
  if not is_word_tok(tok) then
    fail("E-PARSE-022", "`" .. what .. "` 的边界取值不是数字")
  end
  local mag = string.gsub(string.lower(tok), "^[+-]", "")
  if mag == "nan" or mag == "inf" or mag == "infinity" then
    fail("E-CONTRACT-010", "`" .. what .. "` 的边界必须为有限值，得 `" .. tok .. "`")
  end
  if not looks_number(tok) then
    fail("E-PARSE-022", "`" .. what .. "` 的边界取值不是数字：`" .. tok .. "`")
  end
  local num = tonumber(tok)
  if num == nil or num ~= num or num == math.huge or num == -math.huge then
    fail("E-CONTRACT-010", "`" .. what .. "` 的边界必须为有限值，得 `" .. tok .. "`")
  end
  return num
end

-- 遗留符号修饰符 ? / = 已废弃（2026-10-30）：五端一律 E-PARSE-006。
--
-- 与 Rust 同口径：**不在词法层**把这两个字符切成独立记号 —— ? 在 @pattern 里是量词，
-- 切开会把 `a?` 这类合法模式拆坏。故只在**类型位置**定点拦截：类型名本不该含
-- 这两个字符，命中即说明作者写的是粘连式遗留修饰符（`str?` / `int=5`）。
-- 带空格的形式在词法上已是独立记号，由「类型期望标识符」的分支拦住（同码）。
local function reject_legacy_modifier_sym(tok)
  if type(tok) == "string" then
    local sym = string.match(tok, "[?=]")
    if sym then
      fail("E-PARSE-006", "契约修饰符 `" .. sym .. "` 已废弃（用 `optional` / `default`）")
    end
  end
end

------------------------------------------------------------------------------
-- 模式语言（`@type name: X { … }`）—— 无回溯 L1 匹配器
--
-- 移植自 `rust/sml-pattern`（权威实现），与 C / C++ 端逐段同构：
--   - 规则就是普通 SML 数据（序列 / 类 / 次 / 任一 …），不新增 token；
--   - 编译成 Thompson NFA，模拟时所有线程并行推进 ⇒ **结构上不存在回溯**，
--     最坏时间 O(文本长 × 程序长)，不存在 ReDoS；
--   - 字符类查的是由 Rust 导出的同一张码位区间表（`sml_pattern_unicode`）。
--
-- `@type` 表存在模块级 `_TYPES`（名 → 模式体），与 `_FEATURES` 同为「一次 load
-- 内有效」，故解析入口要重置它。
------------------------------------------------------------------------------
local _TYPES = nil

-- 外置扩展表（一次 load 内有效）：{ directives = {...}, types = {...} }。
-- 见 `Sml.load_ext`。nil = 零扩展，行为与旧版逐字一致。
local _EXT = nil

-- 码位是否落在扁平区间表（lo,hi 成对）内；二分查找，表按 lo 升序。
local function pat_cp_in(tbl, cp)
  local lo, hi = 1, #tbl / 2
  while lo <= hi do
    local mid = math.floor((lo + hi) / 2)
    local a = tbl[mid * 2 - 1]
    local b = tbl[mid * 2]
    if cp < a then hi = mid - 1
    elseif cp > b then lo = mid + 1
    else return true end
  end
  return false
end

-- UTF-8 解码一个字符：返回 码位, 新位置（非法字节按单字节码位，永不越界）。
local function pat_next_cp(s, pos)
  local b0 = string.byte(s, pos)
  if b0 == nil then return nil, pos end
  if b0 < 0x80 then return b0, pos + 1 end
  local cp, need
  if b0 >= 0xC0 and b0 <= 0xDF then cp, need = b0 - 0xC0, 1
  elseif b0 >= 0xE0 and b0 <= 0xEF then cp, need = b0 - 0xE0, 2
  elseif b0 >= 0xF0 and b0 <= 0xF7 then cp, need = b0 - 0xF0, 3
  else return b0, pos + 1 end
  if pos + need > #s then return b0, pos + 1 end
  for k = 1, need do
    local b = string.byte(s, pos + k)
    if b == nil or b < 0x80 or b > 0xBF then return b0, pos + 1 end
    cp = cp * 64 + (b - 0x80)
  end
  return cp, pos + need + 1
end

local function pat_class_match(cls, cp)
  local k = cls.kind
  if k == "digit" then return pat_cp_in(_pat_uni.numeric, cp)
  elseif k == "alpha" then return pat_cp_in(_pat_uni.alphabetic, cp)
  elseif k == "space" then return pat_cp_in(_pat_uni.whitespace, cp)
  elseif k == "word" then
    return pat_cp_in(_pat_uni.numeric, cp) or pat_cp_in(_pat_uni.alphabetic, cp)
           or cp == 95                                   -- `_`
  elseif k == "any" then return true
  elseif k == "one" then return cp == cls.ch1
  elseif k == "range" then return cp >= cls.ch1 and cp <= cls.ch2
  elseif k == "set" then
    for _, sub in ipairs(cls.set) do if pat_class_match(sub, cp) then return true end end
    return false
  elseif k == "not" then return not pat_class_match(cls.set[1], cp) end
  return false
end

-- 关键字表：中英等价（与 Rust `BILINGUAL` 逐条同义）
local PAT_KEYWORDS = {
  ["字面"] = "lit", lit = "lit", literal = "lit",
  ["类"] = "class", ["class"] = "class",
  ["任一"] = "alt", alt = "alt", ["any-of"] = "alt",
  ["组"] = "group", group = "group",
  ["序列"] = "seq", seq = "seq",
  ["用"] = "use", use = "use",
  ["直到"] = "until", ["until"] = "until",
  ["次"] = "times", times = "times", ["repeat"] = "times",
  ["可选"] = "optional", optional = "optional",
  ["名"] = "name", name = "name",
  ["正则"] = "regex", regex = "regex", re = "regex",
  ["最小"] = "min", min = "min",
  ["最大"] = "max", max = "max",
  ["数字"] = "digit", digit = "digit",
  ["字母"] = "alpha", alpha = "alpha",
  ["空白"] = "space", space = "space",
  ["字"] = "word", word = "word",
  ["任意"] = "any", any = "any",
  ["行尾"] = "eol", ["末尾"] = "eol", eol = "eol", ["end"] = "eol",
}
local function pat_kw(w) return PAT_KEYWORDS[w] end

local PAT_QUANT_MAX = 1000
local PAT_MAX_PROG = 100000
local PAT_BUDGET = 10000000

-- 字符类取值 → cls 表。非内置类按**单字符**处理（`类: "-"`）。
local function pat_parse_class(s)
  local k = pat_kw(s)
  if k == "digit" or k == "alpha" or k == "space" or k == "word" or k == "any" then
    return { kind = k }
  end
  local cp, np = pat_next_cp(s, 1)
  if cp ~= nil and np > #s then return { kind = "one", ch1 = cp } end
  return nil, "sml: 未知字符类 `" .. tostring(s) .. "`"
end

-- 量词：`次` 的取值（整数 / `+` `*` `?` / `a-b` / `{最小,最大}` 对象）。
local function pat_parse_times(v)
  local mn, mx, have_max = 0, -1, false
  if type(v) == "number" and v == math.floor(v) then
    if v < 0 then return nil, "sml: 量词最小不能为负" end
    mn, mx, have_max = v, v, true
  elseif type(v) == "string" then
    if v == "+" then return 1, -1 end
    if v == "*" then return 0, -1 end
    if v == "?" then return 0, 1 end
    local a, b = string.match(v, "^%s*(-?%d+)%s*%-%s*(-?%d+)%s*$")
    if a == nil then
      return nil, "sml: 未知量词 `" .. v .. "`（可用 数字 / + / * / ? / a-b）"
    end
    mn, mx, have_max = tonumber(a), tonumber(b), true
  elseif type(v) == "table" then
    for k, vv in pairs(v) do
      local kk = pat_kw(k)
      if kk == "min" then
        if type(vv) ~= "number" then return nil, "sml: 量词最小必须为整数" end
        mn = vv
      elseif kk == "max" then
        if type(vv) ~= "number" then return nil, "sml: 量词最大必须为整数" end
        mx, have_max = vv, true
      end
    end
  else
    return nil, "sml: 量词类型不支持"
  end
  if mn < 0 then return nil, "sml: 量词最小不能为负" end
  if have_max and mx < mn then
    return nil, "sml: 量词最大不能小于最小"
  end
  if mn > PAT_QUANT_MAX or (have_max and mx > PAT_QUANT_MAX) then
    return nil, "sml: 量词过大（> 1000），拒绝编译（防病态规则；嵌套膨胀另有程序规模上限）"
  end
  return mn, have_max and mx or -1
end

-- ---- regex 逃生舱：把 regex 子集编译进同一个 IR ---------------------------
--
-- 与 Rust `sml-pattern/src/regex.rs`、C / C++ 端逐条同构：`正则/regex/re` 只是
-- 模式的另一种**前端**，解析后产出同一棵 Pat，仍交给无回溯 NFA 执行 —— 逃生舱
-- 不逃掉线性时间保证。明确拒绝（报错，不静默降级）：反向引用 `\1`…`\9`、
-- lookaround / 其它 `(?...)`。锚点 `^` `$` 隐含（全文匹配），出现时直接跳过。
--
-- 解析器状态：{ cp = 码位数组, n, i = 1 起, err }。失败时置 p.err 并返回 nil。
local function rex_peek(p)
  return p.i <= p.n and p.cp[p.i] or 0   -- 0 = EOF（regex 源不含内嵌 NUL）
end

local function rex_fail(p, msg)
  p.err = msg
  return nil
end

local function rex_class_one(cp) return { kind = "one", ch1 = cp } end
local function rex_class_not(inner) return { kind = "not", set = { inner } } end
local function rex_pat_class(cls) return { kind = "class", cls = cls } end

-- 码位 → UTF-8（错误消息里显示那个无法解析的字符）
local function rex_utf8(cp)
  if cp < 0x80 then return string.char(cp) end
  if cp < 0x800 then
    return string.char(0xC0 + math.floor(cp / 64), 0x80 + (cp % 64))
  end
  if cp < 0x10000 then
    return string.char(0xE0 + math.floor(cp / 4096),
                       0x80 + (math.floor(cp / 64) % 64), 0x80 + (cp % 64))
  end
  return string.char(0xF0 + math.floor(cp / 262144),
                     0x80 + (math.floor(cp / 4096) % 64),
                     0x80 + (math.floor(cp / 64) % 64), 0x80 + (cp % 64))
end

-- 字符类内的一个成员：`\d` / `\w` / `\s`、`a-z` 范围、或单字符。
local function rex_class_item(p)
  if p.i > p.n then return rex_fail(p, "sml: 字符类意外结束") end
  local c = p.cp[p.i]
  if c == 92 then   -- '\'
    p.i = p.i + 1
    if p.i > p.n then return rex_fail(p, "sml: `\\` 后缺少字符") end
    local e = p.cp[p.i]
    p.i = p.i + 1
    if e == 100 then return { kind = "digit" }       -- d
    elseif e == 119 then return { kind = "word" }    -- w
    elseif e == 115 then return { kind = "space" }   -- s
    else return rex_class_one(e) end
  end
  p.i = p.i + 1
  -- 范围 a-z（`-` 紧邻 `]` 时按字面 `-`，与 Rust 同）
  if rex_peek(p) == 45 and p.i + 1 <= p.n and p.cp[p.i + 1] ~= 93 then
    p.i = p.i + 1
    local hi = p.cp[p.i]
    p.i = p.i + 1
    return { kind = "range", ch1 = c, ch2 = hi }
  end
  return rex_class_one(c)
end

-- `[ ... ]` / `[^ ... ]`。单成员直接那个类，多成员 set（并集）。
local function rex_class(p)
  if rex_peek(p) ~= 91 then return rex_fail(p, "sml: 期望 `[`") end   -- '['
  p.i = p.i + 1
  local negated = false
  if rex_peek(p) == 94 then negated = true; p.i = p.i + 1 end          -- '^'
  local items = {}
  while true do
    if p.i > p.n then return rex_fail(p, "sml: 字符类缺少 `]`") end
    if p.cp[p.i] == 93 then p.i = p.i + 1; break end                   -- ']'
    local it = rex_class_item(p)
    if not it then return nil end
    items[#items + 1] = it
  end
  local first
  if #items == 1 then first = items[1]
  else first = { kind = "set", set = items } end
  if negated then return rex_class_not(first) end
  return first
end

-- `\d` `\D` `\w` `\W` `\s` `\S`；反向引用 `\1`…`\9` 拒绝；其余按字面。
local function rex_escape(p)
  if rex_peek(p) ~= 92 then return rex_fail(p, "sml: 期望 `\\`") end
  p.i = p.i + 1
  if p.i > p.n then return rex_fail(p, "sml: `\\` 后缺少字符") end
  local c = p.cp[p.i]
  p.i = p.i + 1
  if c == 100 then return rex_pat_class({ kind = "digit" })
  elseif c == 68 then return rex_pat_class(rex_class_not({ kind = "digit" }))    -- D
  elseif c == 119 then return rex_pat_class({ kind = "word" })
  elseif c == 87 then return rex_pat_class(rex_class_not({ kind = "word" }))     -- W
  elseif c == 115 then return rex_pat_class({ kind = "space" })
  elseif c == 83 then return rex_pat_class(rex_class_not({ kind = "space" }))    -- S
  elseif c >= 49 and c <= 57 then   -- '1'..'9'
    return rex_fail(p, "sml: regex 不支持反向引用 `\\" .. string.char(c) ..
      "`（与线性时间匹配根本冲突）；请改用命名捕获 + 等值比较")
  else
    return rex_pat_class(rex_class_one(c))
  end
end

local rex_alt   -- 前向声明（分组递归）

local function rex_atom(p)
  if p.i > p.n then return rex_fail(p, "sml: regex 意外结束") end
  local c = p.cp[p.i]
  if c == 40 then   -- '('
    p.i = p.i + 1
    if rex_peek(p) == 63 then   -- '?'
      return rex_fail(p, "sml: regex 不支持 `(?...)` 扩展（lookaround / 命名组等）；"
                         .. "它们会破坏线性时间保证")
    end
    local inner = rex_alt(p)
    if not inner then return nil end
    if rex_peek(p) ~= 41 then return rex_fail(p, "sml: regex 分组缺少 `)`") end
    p.i = p.i + 1
    return inner
  end
  if c == 91 then   -- '['
    local cl = rex_class(p)
    if not cl then return nil end
    return rex_pat_class(cl)
  end
  if c == 46 then p.i = p.i + 1; return rex_pat_class({ kind = "any" }) end   -- '.'
  if c == 92 then return rex_escape(p) end                                   -- '\'
  p.i = p.i + 1
  return rex_pat_class(rex_class_one(c))
end

-- 读一串 ASCII 数字（`{n}` / `{n,m}` 的 n / m）。无数字返回 nil。
local function rex_read_uint(p)
  local v = 0
  local start = p.i
  while p.i <= p.n and p.cp[p.i] >= 48 and p.cp[p.i] <= 57 do
    v = v * 10 + (p.cp[p.i] - 48)
    if v > 1000000000 then v = 1000000001 end   -- 夹住，交给 QUANT_MAX 闸门
    p.i = p.i + 1
  end
  if p.i == start then return nil end
  return v
end

-- `{n}` / `{n,}` / `{n,m}`。max = -1 表示无上界（与 IR 同约定）。
local function rex_counted(p)
  if rex_peek(p) ~= 123 then return rex_fail(p, "sml: 期望 `{`") end   -- '{'
  p.i = p.i + 1
  local lo = rex_read_uint(p)
  if lo == nil then return rex_fail(p, "sml: `{n}` 量词缺少数字") end
  local hi
  if rex_peek(p) == 44 then   -- ','
    p.i = p.i + 1
    hi = rex_read_uint(p)
    if hi == nil then hi = -1 end   -- {n,} 无上界
  else
    hi = lo                          -- {n} 恰好 n 次
  end
  if rex_peek(p) ~= 125 then return rex_fail(p, "sml: 量词缺少 `}`") end   -- '}'
  p.i = p.i + 1
  if lo > PAT_QUANT_MAX or (hi >= 0 and hi > PAT_QUANT_MAX) then
    return rex_fail(p, "sml: 量词过大（> 1000），拒绝编译（防病态规则）")
  end
  return lo, hi
end

local function rex_repeat(p)
  local atom = rex_atom(p)
  if not atom then return nil end
  local c = rex_peek(p)
  local mn, mx, has = 0, -1, false
  if c == 42 then p.i = p.i + 1; mn, mx, has = 0, -1, true        -- '*'
  elseif c == 43 then p.i = p.i + 1; mn, mx, has = 1, -1, true    -- '+'
  elseif c == 63 then p.i = p.i + 1; mn, mx, has = 0, 1, true     -- '?'
  elseif c == 123 then                                             -- '{'
    local lo, hi = rex_counted(p)
    if lo == nil then return nil end
    mn, mx, has = lo, hi, true
  end
  if has then
    if rex_peek(p) == 63 then p.i = p.i + 1 end   -- 懒惰标记：无回溯引擎自动忽略
    return { kind = "repeat", sub = atom, min = mn, max = mx }
  end
  return atom
end

local function rex_seq(p)
  local seq = { kind = "seq", items = {} }
  while p.i <= p.n do
    local c = p.cp[p.i]
    if c == 124 or c == 41 then break end          -- '|' ')'
    if c == 94 or c == 36 then p.i = p.i + 1       -- '^' '$' 锚点隐含
    else
      local r = rex_repeat(p)
      if not r then return nil end
      seq.items[#seq.items + 1] = r
    end
  end
  return seq
end

rex_alt = function(p)
  local first = rex_seq(p)
  if not first then return nil end
  if rex_peek(p) ~= 124 then return first end      -- '|'
  local alt = { kind = "alt", items = { first } }
  while rex_peek(p) == 124 do
    p.i = p.i + 1
    local s = rex_seq(p)
    if not s then return nil end
    alt.items[#alt.items + 1] = s
  end
  return alt
end

-- 对外入口：regex 源码 → Pat（失败返回 nil, err）。
local function pat_parse_regex(src)
  local p = { cp = {}, n = 0, i = 1, err = nil }
  local pos = 1
  while pos <= #src do
    local cp, np = pat_next_cp(src, pos)
    if cp == nil then break end
    p.cp[#p.cp + 1] = cp
    pos = np
  end
  p.n = #p.cp
  local pat = rex_alt(p)
  if pat and p.i <= p.n then
    return nil, "sml: regex 在位置 " .. (p.i - 1) ..
      " 处有无法解析的内容 `" .. rex_utf8(p.cp[p.i]) .. "`"
  end
  if not pat then return nil, p.err or "sml: regex 编译失败" end
  return pat
end

local pat_compile_value

local function pat_compile_elem(v, rules, stack)
  local lit   = v["字面"]  or v["lit"]
  local cls   = v["类"]    or v["class"]
  local alt   = v["任一"]  or v["alt"]
  local grp   = v["组"]    or v["group"]
  local seq   = v["序列"]  or v["seq"]
  local use   = v["用"]    or v["use"]
  local until_= v["直到"]  or v["until"]
  local times = v["次"]    or v["times"]
  local opt   = v["可选"]  or v["optional"]
  local name  = v["名"]    or v["name"]
  local rex   = v["正则"]  or v["regex"]
  local fmin  = v["最小"]  or v["min"]
  local fmax  = v["最大"]  or v["max"]
  local base

  if lit ~= nil then
    if type(lit) ~= "string" then return nil, "sml: `字面/lit` 须为字符串" end
    base = { kind = "lit", lit = lit }
  elseif cls ~= nil then
    if type(cls) ~= "string" then return nil, "sml: `类/class` 须为字符串" end
    local c, e = pat_parse_class(cls)
    if not c then return nil, e end
    base = { kind = "class", cls = c }
  elseif alt ~= nil then
    if type(alt) ~= "table" then return nil, "sml: `任一/alt` 须为数组" end
    base = { kind = "alt", items = {} }
    for _, it in ipairs(alt) do
      local c, e = pat_compile_value(it, rules, stack)
      if not c then return nil, e end
      base.items[#base.items + 1] = c
    end
  elseif grp ~= nil then
    local c, e = pat_compile_value(grp, rules, stack)
    if not c then return nil, e end
    base = c
  elseif seq ~= nil then
    local c, e = pat_compile_value(seq, rules, stack)
    if not c then return nil, e end
    base = c
  elseif use ~= nil then
    if type(use) ~= "string" then return nil, "sml: `用/use` 须为字符串" end
    for _, s in ipairs(stack) do
      if s == use then
        return nil, "sml: 规则 `" .. use ..
          "` 存在循环引用（L1 不支持递归；如需嵌套结构请先升级到 L2）"
      end
    end
    local target = rules and rules[use] or nil
    if target == nil then return nil, "sml: 未定义的规则 `" .. use .. "`" end
    stack[#stack + 1] = use
    local c, e = pat_compile_value(target, rules, stack)
    stack[#stack] = nil
    if not c then return nil, e end
    base = c
  elseif until_ ~= nil then
    if type(until_) ~= "string" then return nil, "sml: `直到/until` 须为字符串" end
    if pat_kw(until_) == "eol" then
      -- 「直到行尾」= 吃掉剩余全部字符
      base = { kind = "repeat", min = 0, max = -1,
               sub = { kind = "class", cls = { kind = "any" } } }
    else
      base = { kind = "until", sub = { kind = "lit", lit = until_ } }
    end
  elseif rex ~= nil then
    -- `正则:` 逃生舱：解析成 regex 子集后编译进同一个 IR（Rust / C / C++ 同构）。
    if type(rex) ~= "string" then return nil, "sml: `正则/regex` 须为字符串" end
    local pat, e = pat_parse_regex(rex)
    if not pat then
      return nil, "sml: regex 编译失败：" .. tostring(e)   -- 与 Rust 同：外层再包一句
    end
    base = pat
  else
    local keys = {}
    for k in pairs(v) do keys[#keys + 1] = k end
    table.sort(keys)
    return nil, "sml: 无法识别的模式元素（需 字面/类/任一/组/序列/用/直到/正则 之一），实际键: `" ..
      table.concat(keys, " ") .. "`"
  end

  -- 量词：优先平铺 最小/最大，否则 次 / 可选。只包一层 Repeat。
  if fmin ~= nil or fmax ~= nil then
    local mn, mx, have_max = 0, -1, false
    if fmin ~= nil then
      if type(fmin) ~= "number" then return nil, "sml: 量词最小必须为整数" end
      mn = fmin
    end
    if fmax ~= nil then
      if type(fmax) ~= "number" then return nil, "sml: 量词最大必须为整数" end
      mx, have_max = fmax, true
    end
    if mn < 0 then return nil, "sml: 量词最小不能为负" end
    if have_max and mx < mn then return nil, "sml: 量词最大不能小于最小" end
    if mn > PAT_QUANT_MAX or (have_max and mx > PAT_QUANT_MAX) then
      return nil, "sml: 量词过大（> 1000），拒绝编译"
    end
    base = { kind = "repeat", sub = base, min = mn, max = have_max and mx or -1 }
  elseif times ~= nil then
    local mn, mx = pat_parse_times(times)
    if mn == nil then return nil, mx end
    base = { kind = "repeat", sub = base, min = mn, max = mx }
  elseif opt == true then
    base = { kind = "repeat", sub = base, min = 0, max = 1 }
  end

  if name ~= nil then
    if type(name) ~= "string" then return nil, "sml: `名/name` 须为字符串" end
    base = { kind = "named", sub = base }
  end
  return base
end

pat_compile_value = function(v, rules, stack)
  if v == nil then return nil, "sml: 模式元素缺失" end
  if type(v) == "table" then
    -- 数组（1..n 连续）当序列；对象（键值）当模式元素
    if is_list(v) then
      local p = { kind = "seq", items = {} }
      for _, it in ipairs(v) do
        local c, e = pat_compile_value(it, rules, stack)
        if not c then return nil, e end
        p.items[#p.items + 1] = c
      end
      return p
    end
    return pat_compile_elem(v, rules, stack)
  end
  if type(v) == "string" then return { kind = "lit", lit = v } end
  return nil, "sml: 模式元素类型不支持"
end

local function pat_compile(rule, rules)
  return pat_compile_value(rule, rules, {})
end

-- ---- NFA ----

-- 指令：{ kind = "char"|"split"|"jmp"|"match", cls=, x=, y= }（pc 从 1 起）
local function pat_emit(p, prog, tmp)
  if #prog > PAT_MAX_PROG then
    return nil, "sml: 模式程序过大（超过 100000 条指令，疑似嵌套量词的病态膨胀）"
  end
  local k = p.kind
  if k == "class" then
    prog[#prog + 1] = { kind = "char", cls = p.cls }
  elseif k == "lit" then
    local pos = 1
    while pos <= #p.lit do
      local cp, np = pat_next_cp(p.lit, pos)
      if cp == nil then break end
      local c = { kind = "one", ch1 = cp }
      tmp[#tmp + 1] = c
      prog[#prog + 1] = { kind = "char", cls = c }
      pos = np
    end
  elseif k == "seq" then
    for _, it in ipairs(p.items) do
      local e = pat_emit(it, prog, tmp)
      if e then return nil, e end
    end
  elseif k == "named" then
    local e = pat_emit(p.sub, prog, tmp)
    if e then return nil, e end
  elseif k == "alt" then
    if #p.items == 0 then return end
    local jmps = {}
    for idx, it in ipairs(p.items) do
      local more = (idx < #p.items)
      local split_pc
      if more then
        split_pc = #prog + 1
        prog[#prog + 1] = { kind = "split" }
      end
      local start = #prog + 1
      local e = pat_emit(it, prog, tmp)
      if e then return nil, e end
      if more then
        local jmp_pc = #prog + 1
        prog[#prog + 1] = { kind = "jmp" }
        prog[split_pc].x = start
        prog[split_pc].y = #prog + 1
        jmps[#jmps + 1] = jmp_pc
      end
    end
    local finish = #prog + 1
    for _, j in ipairs(jmps) do prog[j].x = finish end
  elseif k == "repeat" then
    if p.max >= 0 and p.max >= p.min then
      for _ = 1, p.min do
        local e = pat_emit(p.sub, prog, tmp); if e then return nil, e end
      end
      for _ = 1, p.max - p.min do
        local split_pc = #prog + 1
        prog[#prog + 1] = { kind = "split" }
        local start = #prog + 1
        local e = pat_emit(p.sub, prog, tmp); if e then return nil, e end
        prog[split_pc].x = start
        prog[split_pc].y = #prog + 1
      end
    elseif p.max >= 0 then
      -- max < min：不可能匹配，退化为「至少 min 次」（Rust 同）
      for _ = 1, p.min do
        local e = pat_emit(p.sub, prog, tmp); if e then return nil, e end
      end
    else
      for _ = 1, p.min do
        local e = pat_emit(p.sub, prog, tmp); if e then return nil, e end
      end
      local split_pc = #prog + 1
      prog[#prog + 1] = { kind = "split" }
      local start = #prog + 1
      local e = pat_emit(p.sub, prog, tmp); if e then return nil, e end
      prog[#prog + 1] = { kind = "jmp", x = split_pc }
      prog[split_pc].x = start
      prog[split_pc].y = #prog + 1
    end
  elseif k == "until" then
    local any = { kind = "any" }
    tmp[#tmp + 1] = any
    local split_pc = #prog + 1
    prog[#prog + 1] = { kind = "split" }
    local try_end = #prog + 1
    local e = pat_emit(p.sub, prog, tmp); if e then return nil, e end
    local jmp_pc = #prog + 1
    prog[#prog + 1] = { kind = "jmp" }
    local consume = #prog + 1
    prog[#prog + 1] = { kind = "char", cls = any }
    prog[#prog + 1] = { kind = "jmp", x = split_pc }
    local finish = #prog + 1
    prog[split_pc].x = try_end
    prog[split_pc].y = consume
    prog[jmp_pc].x = finish
  end
  return nil
end

-- ε 闭包：把 Split / Jmp 能到达的位置全部加入线程集合（防 ε 环无限展开）。
local function pat_add_thread(list, inlist, prog, pc, seen)
  local stack = { pc }
  seen[pc] = true
  while #stack > 0 do
    local p = table.remove(stack)
    local ins = prog[p]
    if ins.kind == "split" then
      for _, nx in ipairs({ ins.y, ins.x }) do
        if not seen[nx] then
          seen[nx] = true
          stack[#stack + 1] = nx
        end
      end
    elseif ins.kind == "jmp" then
      local nx = ins.x
      if not seen[nx] then
        seen[nx] = true
        stack[#stack + 1] = nx
      end
    else
      if not inlist[p] then
        inlist[p] = true
        list[#list + 1] = p
      end
    end
  end
end

-- 全文匹配：true 命中 / false 不命中 / nil, err 出错。
local function pat_match(pat, text)
  if pat == nil then return nil, "sml: 模式未编译" end
  local prog, tmp = {}, {}
  local e = pat_emit(pat, prog, tmp)
  if e then return nil, e end
  prog[#prog + 1] = { kind = "match" }
  local match_pc = #prog
  local clist, cl = {}, {}
  pat_add_thread(clist, cl, prog, 1, {})
  local pos, steps = 1, 0
  while pos <= #text do
    local cp, np = pat_next_cp(text, pos)
    if cp == nil then break end
    local nlist, nl = {}, {}
    for _, pc in ipairs(clist) do
      steps = steps + 1
      if steps > PAT_BUDGET then
        return nil, "sml: 模式匹配超出步数预算 10000000（疑似病态规则或超长输入）"
      end
      local ins = prog[pc]
      if ins.kind == "char" and pat_class_match(ins.cls, cp) then
        pat_add_thread(nlist, nl, prog, pc + 1, {})
      end
    end
    clist, cl = nlist, nl
    if #clist == 0 then return false end
    pos = np
  end
  for _, pc in ipairs(clist) do if pc == match_pc then return true end end
  return false
end

-- 解析一个类型规格 -> spec, next_i
local function parse_type(tokens, i)
  local tok = tokens[i]
  if not is_word_tok(tok) and tok ~= "[" then
    fail("E-PARSE-006", "契约字段的类型期望标识符，得 '" .. tostring(tok) .. "'")
  end
  reject_legacy_modifier_sym(tok)
  if tok == "[" then
    i = i + 1
    local el = tokens[i]
    if not is_word_tok(el) then
      fail("E-PARSE-006", "数组元素类型期望标识符，得 '" .. tostring(el) .. "'")
    end
    -- 数组元素类型位置同样不许出现遗留符号修饰符（`[ str? ]`）
    reject_legacy_modifier_sym(el)
    local elem
    if el == "enum" then
      -- 元素位置不许 enum（Rust 同码 012）：改前它落进下面的契约引用分支，
      -- 到取值校验时变成 006（「枚举值非法」），把「写法不成立」说成了「值不对」。
      fail("E-CONTRACT-012", "数组元素类型不能是 `enum`")
    end
    if el == "str" or el == "int" or el == "num" or el == "bool" or el == "any" then
      elem = { kind = el }
    elseif _TYPES and _TYPES[unquote(el)] ~= nil then
      -- `@type` 声明的自定义类型优先（与 Rust `Some(Tok::LBrack)` 分支同一次序）
      local pat, pe = pat_compile(_TYPES[unquote(el)], _TYPES)
      if not pat then
        fail("E-CONTRACT-013",
          "类型 `" .. unquote(el) .. "` 的模式编译失败：" .. tostring(pe))
      end
      elem = { kind = "pattern", name = unquote(el), pat = pat }
    else
      -- 非内置名 → 契约引用，与 `parse_type` 标量位的口径一致（542 行）。
      -- 改前一律报 E-CONTRACT-012，把合法的 `peers: [Endpoint]` 误杀
      -- （Rust 2026-11-03 已改同族修法；conformance 41）。
      -- ｜ Non-builtin element names fall back to a contract reference.
      elem = { kind = "contract", ref = unquote(el) }
    end
    i = i + 1
    if tokens[i] == "]" then i = i + 1 end
    return { kind = "array", elem = elem }, i
  end
  if tok == "enum" then
    i = i + 1
    if tokens[i] ~= "[" then
      fail("E-PARSE-023", "`enum` 后须为 [ ... ]")
    end
    i = i + 1
    local vals = {}
    while true do
      local v = tokens[i]
      if v == nil or v == "]" then break end
      -- Rust 对列表内的非取值记号是「跳过」而不是报错（parse_field_spec 的 `_ => next()`）
      if STRUCT_CHARS[v] then i = i + 1
      else vals[#vals + 1] = unquote(v); i = i + 1 end
    end
    if tokens[i] == "]" then i = i + 1 end
    return { kind = "enum", values = vals }, i
  end
  -- `enum(a, b, c)` 兼容式（对齐 Rust parse_field_spec 的 `enum(` 分支）
  local rest = string.match(tok, "^enum%((.*)$")
  if rest then
    local vals = {}
    while true do
      if string.sub(rest, -1) == ")" then
        local last = string.sub(rest, 1, #rest - 1)
        if #last > 0 then vals[#vals + 1] = last end
        break
      end
      vals[#vals + 1] = rest
      if tokens[i + 1] == "," then i = i + 1 end
      local nx = tokens[i + 1]
      if not is_word_tok(nx) then break end
      rest = nx
      i = i + 1
    end
    return { kind = "enum", values = vals }, i + 1
  end
  i = i + 1
  if tok == "str" or tok == "int" or tok == "num" or tok == "bool" or tok == "any" then
    return { kind = tok }, i
  end
  -- 非内置名，按此顺序判定（与 Rust 相同）：
  --   1. `@type` 声明的自定义类型（模式校验，编译失败 ⇒ E-CONTRACT-013）
  --   2. 回落为契约引用（组合）
  -- 次序不可颠倒：同名时 `@type` 更「显式」。
  local tname = unquote(tok)
  if _TYPES and _TYPES[tname] ~= nil then
    local pat, pe = pat_compile(_TYPES[tname], _TYPES)
    if not pat then
      fail("E-CONTRACT-013", "类型 `" .. tname .. "` 的模式编译失败：" .. tostring(pe))
    end
    return { kind = "pattern", name = tname, pat = pat }, i
  end
  -- 2. 外置类型（下游注册，如 image / link / time）—— 与 Rust / C / C++ 同序：
  --    `@type` > 外置 > 契约引用。
  if _EXT and _EXT.types and _EXT.types[tname] ~= nil then
    return { kind = "ext", name = tname, check = _EXT.types[tname] }, i
  end
  -- 非内置名 → 契约引用（组合）
  return { kind = "contract", ref = tname }, i
end

-- 解析单个字段的类型与修饰符 -> spec, next_i
local function parse_field_spec(tokens, i, fragments)
  local spec = { optional = false, has_default = false, from_featag = false,
                 -- 外置修饰符：回调本体与解析期取值（对应 Rust `FieldSpec.mods/ext_data`）
                 mods = {}, ext_data = {} }
  spec.type, i = parse_type(tokens, i)
  while true do
    local tok = tokens[i]
    if tok == nil then break end
    -- 下一个字段开始：`标识符 :`（Rust 的 is_next_field）
    if is_word_tok(tok) and tokens[i + 1] == ":" then break end
    if tok == "optional" then
      spec.optional = true; i = i + 1
    elseif tok == "required" then
      spec.optional = false; i = i + 1
    elseif tok == "from-featag" then
      -- S7：来源修饰符 —— 该键只能由 featag 落点写入，文档直接赋值 ⇒ 024
      spec.from_featag = true; i = i + 1
    elseif tok == "default" then
      i = i + 1
      local dv = tokens[i]
      if not is_word_tok(dv) then
        fail("E-PARSE-021", "`default` 修饰符后缺少取值")
      end
      spec.default = coerce(dv, fragments)
      spec.has_default = true
      i = i + 1
    elseif tok == "min" then
      i = i + 1
      spec.min = parse_bound(tokens[i], "min")
      i = i + 1
    elseif tok == "max" then
      i = i + 1
      spec.max = parse_bound(tokens[i], "max")
      i = i + 1
    else
      -- 外置修饰符：命中注册表才消费（`apply` 可在解析期改写规格）；
      -- 未命中则保持旧路径 —— 按下个字段的开始退出，零扩展 = 零影响。
      local em = _EXT and _EXT.modifiers and _EXT.modifiers[tok]
      if em == nil then break end
      i = i + 1
      local dv = tokens[i]
      if dv == nil then
        fail("E-EXT-005", "外置修饰符 `" .. tostring(tok) .. "` 缺少取值")
      end
      local val = coerce(dv, fragments)
      i = i + 1
      local mod = type(em) == "function"
          and { name = tok, check = em }
          or  { name = tok, apply = em.apply, check = em.check, check_group = em.check_group }
      if type(mod.apply) == "function" then
        local why = mod.apply(spec, val)
        if why then
          fail("E-CONTRACT-011", "字段修饰符 `" .. tostring(tok) .. "` 的解析期校验失败：" .. tostring(why))
        end
      end
      spec.ext_data[tostring(tok)] = val
      spec.mods[#spec.mods + 1] = mod
    end
  end
  return spec, i
end

-- 解析契约体（`{ field: Type mods... }`）-> fields, next_i
-- ---------------------------------------------------------------------------
-- featag S6：落点解析与写入（判据逐条照 Rust write_target / write_in_value）
--   - 落点已存在 ⇒ E-CONTRACT-022；父对象缺失 ⇒ 自动创建（strict ⇒ 023）
--   - 数组：n<len 且为 null ⇒ 补缺；非 null ⇒ 022；n==len ⇒ 追加（strict ⇒ 023）；
--     n>len ⇒ 025（不补 null）；数组不存在 ⇒ 023（不凭空创建）
-- ---------------------------------------------------------------------------
local function parse_target_path(raw)
  local segs = {}
  local cur = ""
  local p = 1
  local function flush()
    if cur ~= "" then segs[#segs + 1] = { k = cur }; cur = "" end
  end
  while p <= #raw do
    local ch = string.sub(raw, p, p)
    if ch == "." then
      flush(); p = p + 1
    elseif ch == "[" then
      flush()
      local j = string.find(raw, "]", p, true)
      if not j then return nil end
      local num = string.sub(raw, p + 1, j - 1)
      if num == "" or string.find(num, "[^%d]") then return nil end
      segs[#segs + 1] = { i = tonumber(num) }
      p = j + 1
    else
      cur = cur .. ch
      p = p + 1
    end
  end
  flush()
  return segs
end

-- S7：`from-featag` 的键不许文档手写（E-CONTRACT-024）。
-- **必须在落点填充之前**：填充之后 featag 写的键与文档手写的键长得一样，来源就分不出来了。
-- 键按名排序遍历 —— Rust 用 BTreeMap（有序），pairs 无序会让「报哪个键」随机漂移。
local function check_from_featag(c, node, path, contracts)
  if c == nil or type(node) ~= "table" or node == NULL or is_array(node) then return end
  local names = {}
  for k in pairs(c.fields) do names[#names + 1] = k end
  table.sort(names)
  for _, fname in ipairs(names) do
    local spec = c.fields[fname]
    local full
    if path == nil or path == "" then full = fname else full = path .. "." .. fname end
    if spec.from_featag and node[fname] ~= nil then
      fail("E-CONTRACT-024",
        "sml: 字段 `" .. full .. "` 声明为 `from-featag`：只能由 featag 落点写入，" ..
        "文档里不能直接赋值")
    end
    -- 类型挂在 `spec.type` 上（`parse_field_spec` 里 `spec.type = parse_type(...)`）
    if spec.type ~= nil and spec.type.kind == "contract" and spec.type.ref ~= nil then
      local child = node[fname]
      if type(child) == "table" and child ~= NULL and not is_array(child) then
        local inner = contracts[spec.type.ref]
        if inner ~= nil then check_from_featag(inner, child, full, contracts) end
      end
    end
  end
end

local function write_target(node, segs, val, strict, where_)
  local function walk(cur, idx)
    if idx > #segs then return end
    local seg = segs[idx]
    local last = (idx == #segs)
    if seg.k ~= nil then
      if type(cur) ~= "table" or cur == NULL or is_array(cur) then
        fail("E-CONTRACT-023",
          "sml: `" .. where_ .. "` 的落点路径上 `" .. seg.k .. "` 已是非对象，没法往里写键")
      end
      if last then
        if cur[seg.k] ~= nil then
          fail("E-CONTRACT-022",
            "sml: `" .. where_ .. "` 的落点 `" .. seg.k .. "` 已存在（featag 不能覆盖已有值）")
        end
        cur[seg.k] = val
        return
      end
      if cur[seg.k] == nil then
        if strict then
          fail("E-CONTRACT-023",
            "sml: `" .. where_ .. "` 的落点路径上父对象 `" .. seg.k ..
            "` 不存在（本契约开了 `!strict-paths`）")
        end
        if segs[idx + 1].i ~= nil then
          fail("E-CONTRACT-023",
            "sml: `" .. where_ .. "` 的落点路径上数组 `" .. seg.k ..
            "` 不存在（数组不会凭空创建：长度与中间元素无解）")
        end
        cur[seg.k] = {}
      end
      walk(cur[seg.k], idx + 1)
      return
    end
    if type(cur) ~= "table" or not is_array(cur) then
      fail("E-CONTRACT-023",
        "sml: `" .. where_ .. "` 的落点里下标 `[" .. seg.i .. "]` 作用在非数组上")
    end
    local n, len = seg.i, #cur
    if n < len then
      if last then
        if cur[n + 1] == NULL then cur[n + 1] = val; return end
        fail("E-CONTRACT-022",
          "sml: `" .. where_ .. "` 的落点 `[" .. n .. "]` 已有非 null 值（featag 不能覆盖已有值）")
      end
      if cur[n + 1] == NULL then cur[n + 1] = {} end
      walk(cur[n + 1], idx + 1)
      return
    end
    if n == len then
      if strict then
        fail("E-CONTRACT-023",
          "sml: `" .. where_ .. "` 的落点要追加 `[" .. n ..
          "]`，但本契约开了 `!strict-paths`（只允许写已有元素）")
      end
      if last then cur[len + 1] = val; return end
      cur[len + 1] = {}
      walk(cur[len + 1], idx + 1)
      return
    end
    fail("E-CONTRACT-025",
      "sml: `" .. where_ .. "` 的落点 `[" .. n .. "]` 越界：该数组只有 " .. len ..
      " 个元素（越界不补 null）")
  end
  walk(node, 1)
end

local function parse_contract_body(tokens, i, fragments, cname)
  local allow_any = false      -- `!any`：放行 `any` 类型（S8，默认禁用）
  local strict_paths = false   -- `!strict-paths`：落点父对象必须已存在（S6）
  local fields = {}
  -- 声明过的 featag 名（S5：块头使用处校验）
  local featags = {}
  while true do
    local tok = tokens[i]
    if tok == nil then
      -- 契约体未闭合（缺 `}` 即遇到文件结尾）
      fail("E-PARSE-001", "契约体未闭合（缺少结束符号 }）")
    end
    if tok == "}" then
      i = i + 1
      break
    end
    -- —— 契约体里的 `@requires`：本端暂未实现，必须**响亮拒绝** ——
    -- 参照 E-CONTRACT-017（契约叠加未实现）的既有先例：绝不静默忽略、绝不静默给树。
    -- 改前 `@` 落到下面的 STRUCT_CHARS 分支，抛的是 E-PARSE-006「契约字段期望键」——
    -- 响亮是响亮了，但码不对、也没说清「这条指令本端不支持」这个真实原因。
    local did_requires = false
    if tok == "@" then
      local dn = tokens[i + 1]
      if dn == "requires" then
        -- 定义时校验（与 Rust `directive.rs` 同判据）：逗号 / 空格分隔，
        -- 遇「词后跟冒号」即下一个字段名；名字无效 ⇒ 003，未开启 ⇒ 018。
        i = i + 2   -- 消费 `@` 与 `requires`
        while tokens[i] ~= nil do
          local tk2 = tokens[i]
          if tk2 == "," then
            i = i + 1
          elseif not is_word_tok(tk2) then
            break
          elseif tokens[i + 1] == ":" then
            break
          else
            local w = tk2
            i = i + 1
            for nm in string.gmatch(w, "[^,]+") do
              nm = string.match(nm, "^%s*(.-)%s*$")
              if nm ~= "" then
                local bit = SML_FEATURE_NAMES[nm]
                if bit == nil then
                  fail("E-FEATURE-003",
                    "sml: 契约 `" .. tostring(cname) .. "` 的 `@requires` 引用了无效特性 `" ..
                    nm .. "`")
                end
                if not (_FEATURES and _FEATURES[bit]) then
                  fail("E-CONTRACT-018",
                    "sml: 契约 `" .. tostring(cname) .. "` 要求特性 `" .. nm ..
                    "` 已开启（请用 `@feature enable " .. nm .. "`）")
                end
              end
            end
          end
        end
        -- Lua 没有 continue：把 `tok` 刷新到**下一条**，让下面的分支按它重新派发。
        -- （改前不做这件事，`tok` 还是 "@"，于是 `@` 被当成字段名写进树里 ——
        --   探针那边表现为 `gated: { @: true }`，Rust 读不回去 ⇒ NC。）
        tok = tokens[i]
        if tok == nil then
          fail("E-PARSE-001", "契约体未闭合（缺少结束符号 }）")
        elseif tok == "}" then
          i = i + 1
          break            -- 契约体到此结束（与循环顶部同效）
        end
      else
        fail("E-PARSE-005", "sml: 契约体内不支持指令 `@" .. (dn or "") .. "`（契约体仅支持 `@requires`）")
      end
    end
    -- featag 声明：`!name` / `!name: 类型` / `!name: 类型 -> 落点`。
    -- 开了 `type.featag` 才是记号。S5 记名（使用处判「未声明即拒」），
    -- S5b 顺带收 `: 类型`（使用处判参数个数与标量类型）；`-> 落点` 属 S6，仍整行跳过。
    if _FEATURES and _FEATURES[17] and string.sub(tok, 1, 1) == "!" then
      local decl_line = _LINES and _LINES[i] or 0
      local d = { name = string.sub(tok, 2), has_spec = false, is_array = false,
                  ty = "", inner = "" }
      -- B1：空名 / 连续 `!` ⇒ E-PARSE-026（Rust contract.rs:84 同判据）。
      if d.name == "" or string.sub(d.name, 1, 1) == "!" then
        fail("E-PARSE-026", "sml: featag 名为空或以 `!` 开头：`" .. tostring(tok) .. "`")
      end
      i = i + 1
      -- 契约级开关 `!any` / `!strict-paths`：**不占** featag 名（Rust 同判据）——
      -- 块头写 `C !any` 在 Rust 里报「未声明」。两者也不接受 `: 类型` / `[…]` / `-> 落点`。
      if d.name == "any" or d.name == "strict-paths" then
        if tokens[i] == ":" or tokens[i] == "[" then
          fail("E-CONTRACT-021",
            "sml: `!" .. d.name .. "` 是契约级开关，不接受类型 / 参数 / 落点")
        end
        while tokens[i] ~= nil and tokens[i] ~= "}"
              and (_LINES == nil or _LINES[i] == decl_line) do
          i = i + 1
        end
      elseif tokens[i] == ":" then
        i = i + 1
        d.has_spec = true
        if tokens[i] == "[" then
          i = i + 1
          d.is_array = true
          if tokens[i] ~= nil and tokens[i] ~= "]" then d.inner = tokens[i]; i = i + 1 end
          if tokens[i] == "]" then i = i + 1 end
        elseif tokens[i] ~= nil and string.sub(tokens[i], 1, 1) ~= "-" then
          d.ty = tokens[i]
          i = i + 1
        end
      end
      -- 修饰符：`default <值>` 与 `-> 落点`（顺序不定）。S6 的 `auto` 取这里的 default；
      -- 落点在声明期解析成段序列，使用期按段下钻。
      local has_path, raw = false, ""
      while tokens[i] ~= nil and tokens[i] ~= "}"
            and (_LINES == nil or _LINES[i] == decl_line) do
        local tk2 = tokens[i]
        if tk2 == "default" then
          i = i + 1
          if tokens[i] ~= nil and tokens[i] ~= "}" then
            d.default = coerce(tokens[i], fragments)
            i = i + 1
          end
        elseif tk2 == "->" then
          i = i + 1
          has_path = true
        elseif tk2 == "-" and tokens[i + 1] == ">" then
          i = i + 2
          has_path = true
        elseif has_path then
          raw = raw .. tk2
          i = i + 1
        else
          i = i + 1
        end
      end
      if has_path then
        local segs = parse_target_path(raw)
        if segs == nil then
          fail("E-CONTRACT-020", "sml: `!" .. d.name .. "` 的落点 `" .. raw .. "` 写法非法")
        end
        if #segs > 0 and segs[1].i ~= nil then
          fail("E-CONTRACT-020", "sml: `!" .. d.name .. "` 的落点须以键名开头")
        end
        d.target = segs
      end
      -- Lua 没有 continue：上面 `!any` / `!strict-paths` 分支走完会落回这里，
      -- 必须再挡一次，否则开关又变成 featag（块头 `C !any` 就会被误判为已声明）。
      if d.name == "strict-paths" then strict_paths = true end
      if d.name == "any" then allow_any = true end
      if d.name ~= "any" and d.name ~= "strict-paths" then
        if featags[d.name] ~= nil then
          fail("E-CONTRACT-019", "sml: `!" .. d.name .. "` 在本契约里出现了两次")
        end
        -- 标识符白名单（门控 `lex.ident`）：featag 名同样是标识符
        if _FEATURES and _FEATURES[18] then check_ident(d.name) end
        featags[d.name] = d
      end
    elseif tok == "," then
      i = i + 1
    elseif STRUCT_CHARS[tok] then
      fail("E-PARSE-006", "契约字段期望键，得结构记号 '" .. tok .. "'")
    else
      local key = unquote(tok)
      -- 标识符白名单（门控 `lex.ident`）：字段名同样是标识符
      if _FEATURES and _FEATURES[18] then check_ident(key) end
      i = i + 1
      if tokens[i] ~= ":" then
        fail("E-PARSE-006", "契约字段 `" .. key .. "` 后须有冒号")
      end
      i = i + 1
      local spec
      spec, i = parse_field_spec(tokens, i, fragments)
      fields[key] = spec
    end
  end
  -- 「每契约单一语种」（门控 `lex.ident`）：同一契约内的标识符（字段名 + featag 名）
  -- 必须同属一种文字系统 —— 契约就是那个命名空间（不同契约可以用不同语种）。
  if _FEATURES and _FEATURES[18] then
    local ids = {}
    for k in pairs(fields) do ids[#ids + 1] = k end
    for n in pairs(featags) do ids[#ids + 1] = n end
    local seen_sc, seen_id = nil, nil
    for _, id in ipairs(ids) do
      local sc = ident_script(id)
      if sc then
        if not seen_sc then
          seen_sc, seen_id = sc, id
        elseif seen_sc ~= sc then
          ident_fail("E-LEX-007", "`" .. id .. "`（" .. sc .. "）与 `" .. seen_id .. "`（" ..
            seen_sc .. "）混用了文字系统：同一契约内的标识符必须同属一种文字系统")
        end
      end
    end
  end
  return fields, i, featags, strict_paths, allow_any
end

local apply_contract  -- 前向声明（组合字段需要递归回本函数）
local check_contract_only  -- 前向声明（只校验路径：组合契约**不应用**、不回填）

-- 外置修饰符的字段级回调：内置校验（类型 / 模式 / 组合 / 数组 / 区间）全部通过后调用。
-- 回调本体挂在字段规格上（与 Rust `FieldSpec.mods` 同形），故无需再查注册表。
local function check_ext_mods(fs, v)
  for _, mod in ipairs(fs.mods or {}) do
    if type(mod.check) == "function" then
      local why = mod.check(fs, v)
      if why then
        fail("E-CONTRACT-011",
             "字段不符合修饰符 `" .. tostring(mod.name) .. "`：" .. tostring(why))
      end
    end
  end
end

-- 校验一个值是否符合字段规格；不符即 fail()（error，沿 pcall 退出）。
-- `fs` 是**字段规格**（`{ type = TypeSpec, min = ..., max = ... }`）：min/max 是
-- 字段级修饰符、不在 TypeSpec 上，故不能只把类型传进来。数组元素递归时用
-- `{ type = elem }` 构造一个（元素不参与 min/max）。
local function check_type(fs, v, contracts, only)
  local ty = fs.type
  if ty.kind == "any" then
    check_ext_mods(fs, v)
    return
  end
  if ty.kind == "contract" then
    -- 组合：值须为块，递归按被引用契约校验（字段位置**应用**、元素位置只**校验**）
    if type(v) ~= "table" then
      fail("E-CONTRACT-008", "字段应为块并按契约 `" .. ty.ref .. "` 校验，实际不是块")
    end
    if only then
      check_contract_only(v, contracts, ty.ref)
    else
      apply_contract(v, contracts, ty.ref)
    end
    check_ext_mods(fs, v)
    return
  end
  if ty.kind == "ext" then
    -- 外置类型：校验器由注册方提供；失败报 E-CONTRACT-007（与 Rust 同码）。
    local ok, msg = ty.check(v)
    if ok then
      check_ext_mods(fs, v)
      return
    end
    fail("E-CONTRACT-007",
      "字段不符合外置类型 `" .. tostring(ty.name) .. "` 的要求："
      .. tostring(msg or "校验未通过"))
  end
  if ty.kind == "pattern" then
    -- 自定义模式类型：值须为**字符串**并匹配模式。非字符串必须显式报错并提示加引号 ——
    -- 裸写的号码会被词法切成数字，最终只剩末段、还不报错（静默数据损坏）。
    if type(v) ~= "string" then
      fail("E-CONTRACT-009",
        "字段类型 `" .. ty.name .. "` 要求字符串（号码 / 编号 / 身份证请用引号包裹），实际不是字符串")
    end
    local ok, pe = pat_match(ty.pat, v)
    if ok == nil then
      fail("E-CONTRACT-009", "类型 `" .. ty.name .. "` 匹配时出错：" .. tostring(pe))
    end
    if not ok then
      fail("E-CONTRACT-009", "值 `" .. v .. "` 不符合类型 `" .. ty.name .. "` 的格式要求")
    end
    check_ext_mods(fs, v)
    return
  end
  if ty.kind == "array" then
    if not is_list(v) then
      fail("E-CONTRACT-002", "字段类型应为数组，实际不是数组")
    end
    for idx = 1, #v do
      local elem = ty.elem
      if elem.kind == "contract" then
        -- 元素位置的组合契约：**只校验、不回填**（判据照 Rust 的 `check_contract_only`）。
        -- 契约的**应用**（回填 default + 逐字段校验）只发生在**字段**位置，
        -- 数组元素没有别的地方会应用它 ⇒ 元素缺必填字段会被**静默放过**。
        local sub = contracts[elem.ref]
        if sub == nil then
          fail("E-CONTRACT-001", "未定义的契约 `" .. tostring(elem.ref) .. "`")
        end
        if type(v[idx]) ~= "table" then
          fail("E-CONTRACT-008",
               "字段应为块并按契约 `" .. tostring(elem.ref) .. "` 校验，实际不是块")
        end
        check_contract_only(v[idx], contracts, elem.ref)
      else
        check_type({ type = elem }, v[idx], contracts)
      end
    end
    check_ext_mods(fs, v)  -- 修饰符作用于数组**整体**（如元素个数上限）
    return
  end
  if ty.kind == "enum" then
    -- 枚举的「取值不在列表内」是独立条件，**不能**与「类型不符」共用码
    local got
    if type(v) == "string" then got = v
    elseif type(v) == "number" and v == math.floor(v) then got = string.format("%d", v)
    else fail("E-CONTRACT-006", "字段取值不在枚举列表内") end
    for _, e in ipairs(ty.values) do
      if e == got then
        check_ext_mods(fs, v)
        return
      end
    end
    fail("E-CONTRACT-006", "字段取值 `" .. got .. "` 不在枚举列表内")
  end
  local ok =
       (ty.kind == "str"  and type(v) == "string")
    or (ty.kind == "int"  and type(v) == "number" and v == math.floor(v))
    or (ty.kind == "num"  and type(v) == "number")
    or (ty.kind == "bool" and type(v) == "boolean")
  if not ok then
    fail("E-CONTRACT-002", "字段类型应为 " .. ty.kind .. "，实际为 " .. type(v))
  end
  -- 数值区间：先拒非有限值（NaN 的一切比较均为假，会静默穿透 min/max）
  if fs.min ~= nil or fs.max ~= nil then
    local num
    if type(v) == "number" then num = v end
    if num ~= nil then
      if num ~= num or num == math.huge or num == -math.huge then
        fail("E-CONTRACT-010", "字段的值为非有限数，不可作为数值约束的取值")
      end
      if fs.min ~= nil and num < fs.min then
        fail("E-CONTRACT-005", "字段值小于下界 " .. tostring(fs.min))
      end
      if fs.max ~= nil and num > fs.max then
        fail("E-CONTRACT-005", "字段值大于上界 " .. tostring(fs.max))
      end
    end
  end
  check_ext_mods(fs, v)
end

-- S8：`any` 默认禁用，契约里写 `!any` 才放行。递归走契约引用（内层自己有 `!any` 才算放行）。
local function type_uses_any(ty)
  if ty == nil then return false end
  if ty.kind == "any" then return true end
  if ty.kind == "array" then return type_uses_any(ty.elem) end
  return false
end

local function check_any_walk(cname, c, contracts, seen)
  for _, s in ipairs(seen) do
    if s == cname then return end   -- 递归契约绕圈
  end
  seen[#seen + 1] = cname
  local names = {}
  for k in pairs(c.fields) do names[#names + 1] = k end
  table.sort(names)
  for _, fname in ipairs(names) do
    local spec = c.fields[fname]
    if type_uses_any(spec.type) and not c.allow_any then
      fail("E-FEATURE-001",
        "sml: 契约 `" .. cname .. "` 的字段 `" .. fname ..
        "` 用了 `any`（等于放弃类型校验）；若确实需要，请在该契约里写 `!any` 显式放开")
    end
    if spec.type ~= nil and spec.type.kind == "contract" and spec.type.ref ~= nil then
      local inner = contracts[spec.type.ref]
      if inner ~= nil then check_any_walk(spec.type.ref, inner, contracts, seen) end
    end
  end
end

-- 外置修饰符的跨字段回调：所有字段校验通过后调用，与 Rust `check_ext_groups` 同层。
-- `authored` 只含用户显式写出的键（不含 `default` 回填），语义照 GroupView.present。
local function check_ext_groups(c, path, authored)
  local keys = {}
  for k in pairs(c.fields) do keys[#keys + 1] = k end
  table.sort(keys)
  for _, k in ipairs(keys) do
    local f = c.fields[k]
    for _, mod in ipairs(f.mods or {}) do
      if type(mod.check_group) == "function" then
        local view = { contract = c.name or path, path = path, owner = k,
                       spec = f, declared = c.fields, present = authored }
        local why = mod.check_group(view)
        if why then
          fail("E-CONTRACT-011",
               "契约 `" .. tostring(c.name or path) .. "` 的跨字段约束 `"
               .. tostring(mod.name) .. "` 未满足：" .. tostring(why))
        end
      end
    end
  end
end

-- 对块应用**一份**契约：严格性检查 + 填默认值 + 逐个字段校验。
-- 与 `apply_contract` 分开，是为了让多契约叠加（合并视图）复用同一条校验路径。
local apply_contract_obj = function(node, contracts, c, path)
  if type(node) ~= "table" then
    fail("E-CONTRACT-008", "契约只能应用于块，实际不是块")
  end
  -- 1) 严格性：未声明字段一律拒绝（默认严格；`loose` 显式放宽）。
  --    `__` **前缀**是元数据保留键（`__type` / `__name` / `__args` / `__featags`），
  --    Rust 一律不拿它们做契约字段校验 —— `S !critical, prod { }` 在严格契约下也能通过
  --    就是这条（`prod` 是 `__name`）。逐个列举会在加新键时静默漏掉一个。
  --    键按名排序遍历：Rust 用 BTreeMap（有序），本端 pairs 无序会让「报哪个键」
  --    随机漂移，排序后与 Rust 一样确定。
  if not c.allow_extra then
    local meta = {}
    for k in pairs(node) do meta[#meta + 1] = k end
    table.sort(meta)
    for _, k in ipairs(meta) do
      if k ~= "__type" and k ~= "__featags" and c.fields[k] == nil then
        fail("E-CONTRACT-004",
             "字段 `" .. tostring(k) .. "` 未在契约 `" .. tostring(c.name) .. "` 中声明（严格模式）")
      end
    end
  end
  -- 2) 逐字段（按名排序，与 Rust 的 BTreeMap 迭代顺序一致）
  local authored_keys = {}
  for k in pairs(node) do authored_keys[k] = true end
  local keys = {}
  for k in pairs(c.fields) do keys[#keys + 1] = k end
  table.sort(keys)
  for _, k in ipairs(keys) do
    local f = c.fields[k]
    local v = node[k]
    if v == nil then
      if f.has_default then
        node[k] = deep_copy(f.default)
        check_ext_mods(f, node[k])  -- 默认值也是值，不能绕过 `check`
      elseif not f.optional then
        fail("E-CONTRACT-003", "字段 `" .. k .. "` 必填但缺失")
      end
    else
      check_type(f, v, contracts)
    end
  end
  -- 3) 跨字段约束：只在真的挂了修饰符时才做这次快照与遍历。
  for _, f in pairs(c.fields) do
    if #(f.mods or {}) > 0 then
      local present = {}
      for k, v in pairs(node) do if authored_keys[k] then present[k] = v end end
      check_ext_groups(c, path or "", present)
      break
    end
  end
end

-- 对块应用契约：严格性检查 + 填默认值 + 逐个字段校验
apply_contract = function(node, contracts, name)
  local c = contracts[name]
  if c == nil then
    fail("E-CONTRACT-001", "未定义的契约 `" .. tostring(name) .. "`")
  end
  -- S8：`any` 默认禁用（门控 type.featag：没开时整段不查，v4 的 any 照旧可用）
  if _FEATURES and _FEATURES[17] then
    check_any_walk(name, c, contracts, {})
  end
  apply_contract_obj(node, contracts, c)
end

-- 只校验、**不回填默认值**：用在**数组元素**位置上的组合契约。
-- 判据照 Rust `sml-contract/src/lib.rs` 的 `check_contract_only`：
--   1) 严格性：未声明字段 ⇒ E-CONTRACT-004（`__type` / `__featags` 是元数据键、不参与）；
--   2) 逐字段：必填缺失 ⇒ E-CONTRACT-003；类型 / 区间不合 ⇒ 002 / 005；
--   3) 组合字段：递归**只校验**（同样不回填）。
-- 为什么**不回填**：元素不是字段 —— 回填会改用户的树，而校验不需要改树。
-- ⚠️ `default` **不**放松必填：教科书（`ch05-contract`）写明 `default`「同时自动视为可选」，
--    故有默认值的字段缺了不算违约（字段位置由 `apply_contract_obj` 回填默认值）。
check_contract_only = function(node, contracts, name)
  local c = contracts[name]
  if c == nil then
    fail("E-CONTRACT-001", "未定义的契约 `" .. tostring(name) .. "`")
  end
  if type(node) ~= "table" then
    fail("E-CONTRACT-008", "契约只能应用于块，实际不是块")
  end
  -- 1) 严格性：与 `apply_contract_obj` 同一名单（`__type` / `__featags` 是元数据键）。
  if not c.allow_extra then
    local meta = {}
    for k in pairs(node) do meta[#meta + 1] = k end
    table.sort(meta)
    for _, k in ipairs(meta) do
      if k ~= "__type" and k ~= "__featags" and c.fields[k] == nil then
        fail("E-CONTRACT-004",
             "字段 `" .. tostring(k) .. "` 未在契约 `" .. tostring(c.name) .. "` 中声明（严格模式）")
      end
    end
  end
  -- 2) 逐字段：只校验、**不回填**（键按名排序，与 Rust 的 BTreeMap 迭代顺序一致）。
  local keys = {}
  for k in pairs(c.fields) do keys[#keys + 1] = k end
  table.sort(keys)
  for _, k in ipairs(keys) do
    local f = c.fields[k]
    local v = node[k]
    if v == nil then
      if not f.has_default and not f.optional then
        fail("E-CONTRACT-003", "字段 `" .. k .. "` 必填但缺失")
      end
    else
      check_type(f, v, contracts, true)  -- 内含字段级 `check` 回调
    end
  end
  -- 3) 跨字段约束在只校验路径也跑：元素契约上的互斥 / 计数 / 依赖不能没人执行。
  --    这里没有 default 回填，故 `present` 就是元素显式写出的键。
  for _, f in pairs(c.fields) do
    if #(f.mods or {}) > 0 then
      check_ext_groups(c, "", node)
      break
    end
  end
end

------------------------------------------------------------------------------
-- 多契约叠加（D3）：一个块应用多份契约 —— **合并视图**
--
-- 语义照 `rust/sml-contract/src/lib.rs::apply_contracts`：
--   1. 有效严格度 = 块级覆盖 `unwrap_or` 契约级声明；多契约取**最严**一档
--      ⇒ 任一份严格即整体严格（本端两档：`allow_extra` 取 AND）；
--   2. **顺序无关**：字段按名取并集；
--   3. **冲突即错**：同名字段但类型 / 默认值 / 区间任一不同 ⇒ `E-CONTRACT-016`
--      （不允许「后者覆盖」——那会让结果依赖书写顺序）；
--   4. 构造一份临时契约后**复用** `apply_contract_obj`，不另写一条校验路径。
--
-- `entries` 元素形如 `{ name = "...", ov = nil|0|1 }`：
-- ov = nil 无覆盖 / 0 loose（`warn` 同记，树与 loose 逐字相同）/ 1 strict。
------------------------------------------------------------------------------

-- 深比较两个默认值（Rust `Value: PartialEq` 同口径：类型 + 内容）。
-- 只用于「多契约同名字段冲突」判定，故不做数值语义归一。
local function value_equal(a, b)
  if a == b then return true end
  if type(a) ~= "table" or type(b) ~= "table" then return false end
  local na, nb = 0, 0
  for _ in pairs(a) do na = na + 1 end
  for _ in pairs(b) do nb = nb + 1 end
  if na ~= nb then return false end
  for k, v in pairs(a) do
    if not value_equal(v, b[k]) then return false end
  end
  return true
end

-- 类型的**规范串**（Rust `TypeSpec::name()` 同口径）：数组比元素类型、
-- 枚举比取值表、组合比被引用契约名。
local function type_key(ty)
  if ty == nil then return "?" end
  if ty.kind == "array" then
    return "[" .. type_key(ty.elem) .. "]"
  elseif ty.kind == "enum" then
    return "enum [" .. table.concat(ty.values or {}, " ") .. "]"
  elseif ty.kind == "contract" then
    return ty.ref or "?"
  elseif ty.kind == "pattern" then
    return ty.name or "?"
  elseif ty.kind == "ext" then
    return ty.name or "ext"
  end
  return ty.kind
end

-- 同名字段是否**冲突**（类型 / 默认值 / 区间任一不同）。
local function field_clash(a, b)
  if type_key(a.type) ~= type_key(b.type) then return true end
  if (a.has_default and true or false) ~= (b.has_default and true or false) then return true end
  if not value_equal(a.default, b.default) then return true end
  if a.min ~= b.min or a.max ~= b.max then return true end
  return false
end

local function shallow_copy(t)
  local o = {}
  for k, v in pairs(t) do o[k] = v end
  return o
end

-- 把一组契约合并成一份临时契约；未定义 ⇒ 001，冲突 ⇒ 016。
local function merge_contract_set(contracts, entries)
  local list = {}
  for idx, e in ipairs(entries) do
    local c = contracts[e.name]
    if c == nil then
      fail("E-CONTRACT-001", "未定义的契约 `" .. tostring(e.name) .. "`")
    end
    list[idx] = c
  end
  -- 冲突预检：按**字段名**两两比较，与书写顺序无关
  for a = 1, #list do
    for b = a + 1, #list do
      local ks = {}
      for k in pairs(list[a].fields) do ks[#ks + 1] = k end
      table.sort(ks)
      for _, k in ipairs(ks) do
        local fb = list[b].fields[k]
        if fb ~= nil and field_clash(list[a].fields[k], fb) then
          fail("E-CONTRACT-016",
               "字段 `" .. k .. "` 在 `" .. tostring(entries[a].name) .. "` 与 `" ..
               tostring(entries[b].name) .. "` 里类型 / 默认值 / 区间不一致")
        end
      end
    end
  end
  -- 合并视图：字段并集；同名字段的类型/默认值/区间已一致，但 `optional`
  -- **不在**预检内 ⇒ 取 AND（任一份要求必填即必填），才与书写顺序无关。
  local fields = {}
  for _, c in ipairs(list) do
    local ks = {}
    for k in pairs(c.fields) do ks[#ks + 1] = k end
    table.sort(ks)
    for _, k in ipairs(ks) do
      if fields[k] ~= nil then
        if not c.fields[k].optional then fields[k].optional = false end
      else
        fields[k] = shallow_copy(c.fields[k])
      end
    end
  end
  -- 严格度：块级覆盖 unwrap_or 契约级，多契约取**最严**（`allow_extra` 取 AND）
  local allow_extra = true
  local strict_paths, allow_any = false, false
  local featags = {}
  for idx, c in ipairs(list) do
    local ov = entries[idx].ov
    local eff
    if ov == nil then eff = c.allow_extra else eff = (ov == 0) end
    if not eff then allow_extra = false end
    if c.strict_paths then strict_paths = true end
    if c.allow_any then allow_any = true end
    if c.featags then
      for n, d in pairs(c.featags) do
        if featags[n] == nil then featags[n] = d end
      end
    end
  end
  local names = {}
  for idx, e in ipairs(entries) do names[idx] = e.name end
  return {
    name = table.concat(names, "+"),
    fields = fields,
    allow_extra = allow_extra,
    strict_paths = strict_paths,
    allow_any = allow_any,
    featags = featags,
  }
end

-- 应用一组契约；单契约且无块级覆盖时**逐字走原路径**（错误文案 / 行为不变）。
local function apply_contract_set(node, contracts, entries)
  if entries == nil or #entries == 0 then return end
  if #entries == 1 and entries[1].ov == nil then
    apply_contract(node, contracts, entries[1].name)
    return
  end
  if _FEATURES and _FEATURES[17] then
    for _, e in ipairs(entries) do
      local c = contracts[e.name]
      if c == nil then
        fail("E-CONTRACT-001", "未定义的契约 `" .. tostring(e.name) .. "`")
      end
      check_any_walk(e.name, c, contracts, {})
    end
  end
  apply_contract_obj(node, contracts, merge_contract_set(contracts, entries))
end

-- 收集 `@is` 之后的契约名（D1）：连续取裸词，遇 `:` / `{` / `]` / **换行**即停；
-- 逗号作分隔（**可省**：`@is a, b` ≡ `@is a b`）。两条停机判据缺一不可：
--   - 「换行即停」：`@is X` 独占一行、字段写在下一行是常见写法，无脑收词会吞掉下一行的键；
--   - 「裸词后跟 `:` 的是键」：`@is A host: h1` 的 host 是键值，不是契约名。
-- `loose` / `warn` / `strict` 紧跟某个契约名时是该契约的**块级严格度覆盖**（D4①），
-- 不是契约名：`@is A warn B` ⇒ A=warn、B=契约级默认。
-- 返回 `entries, next_i`；entries 元素为 `{ name = ..., ov = nil|0|1 }`。
local function parse_is_names(tokens, i, contracts)
  local out = {}
  local first = tokens[i]
  if first == nil or not is_word_tok(first) then return out, i end
  local line = _LINES and _LINES[i] or nil
  local have_name = false   -- 刚收了一个契约名、还没被严格度关键字覆盖
  while tokens[i] ~= nil do
    local tk = tokens[i]
    if tk == "," then
      if line ~= nil and _LINES[i] ~= line then break end
      i = i + 1
    elseif is_word_tok(tk) then
      if line ~= nil and _LINES[i] ~= line then break end
      local w = unquote(tk)
      if have_name and (w == "loose" or w == "warn" or w == "strict") then
        -- 绑定到**上一个**契约名：strict ⇒ 1，loose / warn ⇒ 0
        out[#out].ov = (w == "strict") and 1 or 0
        have_name = false
        i = i + 1
      else
        -- 后跟 `:` 且又不是契约名 ⇒ 它是键，停
        if tokens[i + 1] == ":" and contracts[w] == nil then break end
        -- `@is type(契约名)` 与 `@is 契约名` 等价（对齐 Rust 的 unwrap_type_call）
        local inner = string.match(w, "^type%((.+)%)$")
        if inner ~= nil and contracts[w] == nil then w = inner end
        local dup = false
        for _, e in ipairs(out) do if e.name == w then dup = true break end end
        if not dup then out[#out + 1] = { name = w, ov = nil } end
        have_name = true
        i = i + 1
      end
    else
      break
    end
  end
  return out, i
end

------------------------------------------------------------------------------
-- 语法：递归下降
--   parse_block(tokens, i, closing, fragments, contracts, depth) -> node, next_i
--   node 为 map；遇到 `key:` 后 { -> 子块；[ -> 数组；否则标量。
--   裸块 `type name { }` -> { __type=type, __name=name, ...body }
--   contracts 为契约表（名 -> 契约），由调用方传入并在解析中共用。
--   depth 为当前嵌套层数（文档根 = 0），见上面 MAX_VALUE_DEPTH 一节。
------------------------------------------------------------------------------
local parse_array  -- 前向声明（在 parse_block 内被调用）

-- 词 run 之后**紧跟指令（`@`）**？是则这个 key 绝不能走「裸块」那条路。
--
-- 理由：裸块的参数扫描（下文的贪心收参数）会把 `@` 连同其后的指令体
-- （如 `@contract … { … }`）一并当成参数/裸块体吞掉，把后续字段卷进去。
-- 实测（W20 第二阶段为让 `examples/app.sml` 可用而暴露）：
--   `common.sml` 的嵌套块注释 `/* … 与 /* */ 等价 … */` 里那个内层 `*/`
--   会提前结束注释（Rust 同样如此），残留一个无害的 `key: */`；旧写法随即吞掉
--   紧随的 `@contract Service loose { … }` 整块，报出**无关的** E-PARSE-003
--   （最小复现：`"g */\n@contract C { p: int default 8080 env: enum [ a b ] }\n"`，
--   改动前 E-PARSE-003，Rust 实跑 rc=0 得 `{"g":"*/"}`）。`app.sml` include 了
--   `common.sml`，于是也解析不了。
--
-- ⚠️ 这里**只收窄「吞指令」这一格**，其余仍沿用既有贪心扫描。
--   若改成 Rust 的完整前瞻（`bare_block_ahead`：词 run 后必须紧跟 `{`），
--   会让 `examples/for_when.sml`（用了本端不支持的 `@when`/`@for`）与
--   `examples/slint/login.sml`（反引号串里的 `:`）从「能解析」变成报错 ——
--   那属另一次对齐（W20 报告已登记为待裁决项），本轮不连带。
local function words_then_directive(tokens, i)
  local k = i
  while is_word_tok(tokens[k]) do k = k + 1 end
  return (k > i) and tokens[k] == "@"
end

-- 预扫描：当前位置起「连续词 / `!tag[…]` 区 / 区的终止逗号」之后是否紧跟 `{`。
-- 判据照 Rust `bare_block_ahead`：**只看 `type.featag` 特性位**（不看首词是不是契约），
-- `[` 按括号配平跳过、`,` 与词一样放行。配不平 / 撞上别的记号 ⇒ 不是裸块头。
--
-- 为什么要它：没有这道判据时，裸块分支会**贪心吞掉**「不是块」的行
-- （`k: v` 之后一个裸词、或者 `definitely_missing.sml` 之后跟个串），
-- 把后面的 `:` 也吃进参数里 —— 于是「键位置遇到 `:`」这类错误在别处冒出来，
-- 与 Rust/其它三端的判据对不上。加上它就能判定为「不是裸块」，回落标量路径。
local function bare_block_ahead(tokens, pos)
  local feat = (_FEATURES and _FEATURES[17]) and true or false
  while tokens[pos] ~= nil do
    local tk = tokens[pos]
    if is_word_tok(tk) then
      pos = pos + 1
    elseif feat and tk == "[" then
      local depth = 0
      while tokens[pos] ~= nil do
        if tokens[pos] == "[" then
          depth = depth + 1
        elseif tokens[pos] == "]" then
          depth = depth - 1
          if depth == 0 then pos = pos + 1 break end
        end
        pos = pos + 1
      end
      if depth ~= 0 then return false end
    elseif feat and tk == "," then
      pos = pos + 1
    elseif tk == "{" then
      return true
    else
      return false
    end
  end
  return false
end

-- `@when` 条件求值（闭集：`$env.NAME` + 可选 `==` / `!=` / `=` + 值）。
-- 与 Rust `cond.rs::eval_when_cond` 同语义：无运算符时做真值测试（非空且非 "0"/"false"）。
-- 返回 (bool, next_i)。
local function eval_when(tokens, i)
  local lhs = tokens[i]
  if not is_word_tok(lhs) then
    fail("E-PARSE-014", "`@when` 后须条件（如 `$env.ENV == \"prod\"`）")
  end
  local var = string.match(lhs, "^%$env%.(.+)$")
  if not var or var == "" then
    fail("E-PARSE-014",
      "`@when` 的条件左侧只支持 `$env.NAME`，得 `" .. tostring(lhs) .. "`")
  end
  if not (_FEATURES and _FEATURES[2]) then
    fail("E-FEATURE-002", "`@when $env." .. var .. "` 需要特性 `env`")
  end
  local actual = os.getenv(var) or ""
  i = i + 1
  local op = tokens[i]
  if op ~= "==" and op ~= "!=" and op ~= "=" then
    -- 真值测试
    return (actual ~= "" and actual ~= "0" and actual ~= "false"), i
  end
  i = i + 1
  local rhs = tokens[i]
  if not is_word_tok(rhs) then
    fail("E-PARSE-015", "`@when` 的 `" .. tostring(op) .. "` 后须比较值")
  end
  if tokens[i + 1] == ":" then
    fail("E-PARSE-015",
      "`@when` 的 `" .. tostring(op) .. "` 后缺少比较值（写成了运算符后直接换行）")
  end
  i = i + 1
  local eq = (actual == unquote(rhs))
  if op == "!=" then return not eq, i end
  return eq, i
end

local parse_block   -- 前向声明（parse_for 需要递归调用）｜ forward decl for parse_for
local parse_bare_head          -- 前向声明（parse_block 的裸块分支要用；实现在其后）
local parse_finish_bare_block

-- `@for var in a b c { ... }` —— 有界循环展开，返回数组。
-- 与 Rust `cond.rs::eval_for_header` + `Parser::parse_for` 同语义：
-- 只遍历有限枚举、变量只读、无 `while` / 无递归。
-- Bounded loop only: finite enumeration, read-only variable, no recursion.
local function parse_for(tokens, i, fragments, contracts, depth)
  i = i + 2  -- 越过 `@` 与 `for`
  local var = tokens[i]
  if not is_word_tok(var) then
    fail("E-PARSE-018", "`@for` 缺少循环变量")
  end
  i = i + 1
  if tokens[i] ~= "in" then
    fail("E-PARSE-018", "`@for` 缺少 `in`")
  end
  i = i + 1
  local items = {}
  while is_word_tok(tokens[i]) do
    items[#items + 1] = unquote(tokens[i])
    i = i + 1
  end
  if #items == 0 then
    fail("E-PARSE-018", "`@for` 的 `in` 之后至少须有一个枚举项")
  end
  if tokens[i] ~= "{" then
    fail("E-PARSE-018", "`@for` 缺少循环体 `{ ... }`")
  end
  -- 配对 `}` 找出循环体的 token 范围
  local start, j, depth_b = i + 1, i + 1, 1
  while j <= #tokens do
    if tokens[j] == "{" then depth_b = depth_b + 1
    elseif tokens[j] == "}" then
      depth_b = depth_b - 1
      if depth_b == 0 then break end
    end
    j = j + 1
  end
  if depth_b ~= 0 then
    fail("E-PARSE-001", "未闭合的块（遇到文件结尾，缺少结束符号 }）")
  end
  local arr = {}
  local saved = _LOOP_VARS and _LOOP_VARS[var]
  for k = 1, #items do
    if _LOOP_VARS then _LOOP_VARS[var] = items[k] end
    local sub = {}
    for t = start, j - 1 do sub[#sub + 1] = tokens[t] end
    sub[#sub + 1] = "}"          -- 供 parse_block 识别闭合
    _ENTER_KEY = nil             -- `@for` 的循环体不改变旁路表路径
    arr[#arr + 1] = parse_block(sub, 1, "}", fragments, contracts, depth + 1)
  end
  if _LOOP_VARS then _LOOP_VARS[var] = saved end
  return arr, j + 1
end

parse_block = function(tokens, i, closing, fragments, contracts, depth)
  enter_depth(depth)
  local node = {}
  -- 键的**源序**（供 `.ambr` 写入；不进值树，见 finish）
  local order = {}
  local n = #tokens
  -- 本块声明的 `@is 契约名`：块结束时应用（Rust 的 applied_contracts，可多份）
  local pending_is = {}
  -- `@when` 的挂起条件：只作用于**紧邻的下一个**字段/块，消费后清空
  local pending_when = nil
  -- `@weakbind <名>` 的挂起：作用于紧邻的下一个**块**（块收尾时只读软校验）。
  -- 作用域按块闭合：本块内没等到块就随本块丢弃，不落到外层的下一个块上。
  local pending_weak, pending_weak_line = nil, 0
  -- 路径栈：调用方在进本函数前把本块的键名放进 `_ENTER_KEY`（顶层为 nil）。
  if not _PATH then _PATH = {} end
  local path_n = #_PATH
  if _ENTER_KEY then _PATH[path_n + 1] = _ENTER_KEY end
  _ENTER_KEY = nil
  -- 统一出口：块正常闭合时先应用契约，再返回。
  -- ⚠️ 必须包住**所有** return 点（`tok == closing` 与 `tok == "}"` 两处提前返回），
  --    否则「块内写了 @is 但契约没被应用」会静默通过。
  local function finish(next_i)
    if pending_when ~= nil then
      fail("E-PARSE-017", "`@when` 后未跟随任何字段或块（悬空的条件）")
    end
    if #pending_is > 0 then
      apply_contract_set(node, contracts, pending_is)
    end
    if pending_weak ~= nil then
      fail("E-PARSE-029", "`@weakbind` 后未跟随任何块（它只作用于紧邻的下一个块）")
    end
    -- 路径栈出栈（悬空的 `@weakbind` 此前随本块丢弃；现已改为 E-PARSE-029）。
    for k = #_PATH, path_n + 1, -1 do _PATH[k] = nil end
    -- 记录**源序**到元表：`pairs` 看不见它，`dump` / 契约校验都不受影响，
    -- 但 `.ambr` 写入需要它（Lua 表本身不保序）。
    -- 契约回填的默认值不在源序里，追加到末尾。
    -- ｜ Record source key order in the metatable: invisible to `pairs`, `dump` and
    --   contract validation, but required by the `.ambr` writer.
    if next(order) ~= nil then
      for k in pairs(node) do
        local seen = false
        for j = 1, #order do
          if order[j] == k then seen = true; break end
        end
        if not seen then order[#order + 1] = k end
      end
      local mt = getmetatable(node) or {}
      mt.__order = order
      setmetatable(node, mt)
    end
    return node, next_i
  end
  -- 同名 key 冲突时提升为数组（避免静默覆盖，见 Bug 1）
  local function set_field(k, v)
    -- `@when` 只作用于**紧邻的下一个**字段/块：条件为假则丢弃这一项。
    if pending_when == false then
      pending_when = nil
      return
    end
    pending_when = nil
    -- 对象字段的 `null`：Lua 表不能存 nil（存了键就消失），与 Rust 的「键在、值是 null」
    -- 不一致（`a: null` 在 Rust 是 {a: null}，这里是 {}）。用 NULL 哨兵占位，
    -- 与数组元素位置同一处理；dump 输出 `null`。
    if v == nil then v = NULL end
    -- 弱绑定：`@weakbind X` 之后的那个块，用内置表做**只读**软校验（不填默认值），
    -- 并把「哪个块绑了哪个契约」记进旁路表。
    if pending_weak ~= nil and not (type(v) == "table" and not is_array(v)) then
      -- `@weakbind` 的目标不是块（标量 / 数组 / @for）⇒ E-PARSE-029。
      fail("E-PARSE-029", "`@weakbind` 后面必须紧跟一个块（标量 / 数组 / `@for` 都不算）")
    end
    if pending_weak ~= nil and type(v) == "table" and not is_array(v) then
      local wname = pending_weak
      weak_check_block(wname, v, _LINES and _LINES[i] or 0)
      if _WEAK_BINDS then
        _WEAK_BINDS[#_WEAK_BINDS + 1] = {
          path = weak_path(k),
          name = wname,
          line = pending_weak_line,
        }
      end
      pending_weak = nil
    end
    if node[k] == nil then
      order[#order + 1] = k
      node[k] = v
    else
      -- 重复键：值树照旧提升为数组，同时记一条 `W-PARSE-001`（不改变值）。
      -- Duplicate key: promote to array, and record W-PARSE-001 (value untouched).
      if _WARNINGS then
        _WARNINGS[#_WARNINGS + 1] = {
          code = "W-PARSE-001",
          message = "键 `" .. tostring(k) .. "` 重复出现，已提升为数组",
          line = _LINES and _LINES[i] or 0,
        }
      end
      if type(node[k]) == "table" and node[k][1] ~= nil then
        node[k][#node[k]+1] = v   -- 已是数组，追加
      else
        node[k] = { node[k], v }  -- 标量/对象 -> 数组
      end
    end
  end
  while i <= n do
    local tok = tokens[i]
    if tok == closing then
      return finish(i + 1)
    elseif tok == "}" then
      if closing == "}" then
        return finish(i + 1)
      else
        fail("E-PARSE-003", "未匹配的右大括号 '}'（没有与之匹配的开始符号）at token " .. i)
      end
    elseif tok == "]" then
      if closing == "]" then
        return finish(i + 1)
      elseif closing == "}" then
        -- 块内遇到 `]`（期望 `}`）⇒ 闭合符错配（W16）
        fail("E-PARSE-002", "闭合符错配（块期望 '}'，却遇到 ']'）at token " .. i)
      else
        fail("E-PARSE-003", "未匹配的右方括号 ']'（没有与之匹配的开始符号）at token " .. i)
      end
    end
    if tok == "," then
      -- 逗号只用于对象字段分隔（`k: v, k2: v2`）：其后须是 `key:`。
      -- 否则是裸词拆分（`a: x,y`）或孤立逗号 —— 报错而非静默跳过。
      local c1, c2 = tokens[i + 1], tokens[i + 2]
      if not (is_word_tok(c1) and c2 == ":") then
        fail("E-PARSE-007", "非预期的逗号：裸词中不可含逗号，请改用数组或引号包裹")
      end
      i = i + 1
    elseif tok == "@bare" then
      -- 孤立 `@`（其后是空白 / 行尾）：报错，不把下一行的键当指令名，
      -- 也不把紧随的块当片段体吞掉（Rust 的 Tok::BareAt 同判据）。
      fail("E-PARSE-004", "孤立的 @：其后没有指令名或片段名")
    elseif tok == "@" and _EXT and _EXT.directives
           and _EXT.directives[tokens[i + 1]] ~= nil then
      -- 外置指令：注册表里有就交给它（注册期已排除内置名 ⇒ 不遮蔽内置语义）。
      local xname = tokens[i + 1]
      local entry = _EXT.directives[xname]
      local call, positional
      if type(entry) == "function" then
        call, positional = entry, false
      else
        call, positional = entry.call, entry.positional == true
      end
      if type(call) ~= "function" then
        fail("E-INTERNAL-001",
          "扩展指令 `@" .. tostring(xname) .. "` 的 call 须为函数")
      end
      i = i + 2
      if tokens[i] == ":" then i = i + 1 end
      local arg = nil
      -- 显式形式（推荐）：`@xxx name: X { }`
      if tokens[i] == "name" and tokens[i + 1] == ":" then
        i = i + 2
        if not is_word_tok(tokens[i]) then
          fail("E-EXT-003", "扩展指令 `@" .. tostring(xname) .. "` 的 `name:` 后须值")
        end
        arg = unquote(tokens[i]); i = i + 1
      elseif positional and is_word_tok(tokens[i]) and tokens[i + 1] == "{" then
        -- 位置参数（v4 起废弃）：仅指令显式开启时接受。
        arg = unquote(tokens[i]); i = i + 1
      end
      local body = nil
      if tokens[i] == "{" then
        i = i + 1
        body, i = parse_block(tokens, i, "}", fragments, contracts, depth + 1)
      end
      local r1, r2 = call(arg, body)
      if r1 == nil or r1 == true then
        -- 元数据块：不进主树
      elseif type(r1) == "table" and not is_array(r1) then
        -- 合并进所在块（同名键后者覆盖，与 C / C++ / Rust 一致）
        for k, v in pairs(r1) do
          if node[k] == nil then order[#order + 1] = k end
          node[k] = v
        end
      elseif r1 == false then
        fail("E-EXT-008", "扩展指令 `@" .. tostring(xname) .. "` 处理失败："
          .. tostring(r2 or "（注册方未给出原因）"))
      else
        fail("E-EXT-004",
          "扩展指令 `@" .. tostring(xname) .. "` 的 emit 须为对象（用于合并进所在块）")
      end
    elseif tok == "@" and (tokens[i + 1] == "weakbind" or tokens[i + 1] == "weakdata"
           or tokens[i + 1] == "weakdoc")
           and not (_FEATURES and _FEATURES[19]) then
      -- 2026-11-13 裁决：未开 `type.weak` 时响亮拒绝（与 Rust 同码 001）。
      fail("E-FEATURE-001",
        "`" .. tostring(tokens[i + 1]) .. "`：当前文档已禁用该特性"
        .. "（请先写 `@feature enable type.weak`）")
    elseif tok == "@" and (tokens[i + 1] == "weakbind" or tokens[i + 1] == "weakdata"
           or tokens[i + 1] == "weakdoc") then
      -- 开了 `type.weak`：登记但不解释，值树零影响。
      local wfname = tokens[i + 1]
      i = i + 2
      local wname = tokens[i]
      if not is_word_tok(wname) then
        fail("E-PARSE-019", "`@" .. tostring(wfname) .. "` 后须名字")
      end
      local wname_line = _LINES and _LINES[i] or 0
      i = i + 1
      if wfname == "weakbind" then
        -- 连续两条 `@weakbind` ⇒ E-PARSE-029（Rust directive.rs:349 同判据）。
        if pending_weak ~= nil then
          fail("E-PARSE-029", "连续两条 `@weakbind`：它只作用于紧邻的下一个块")
        end
        -- 挂起到「紧邻的下一个块」；`{` 形态**只在契约名同一行**才算字段体，
        -- 否则会吃掉下一个块（`@weakbind tls` 换行后的 `server { ... }`）。
        pending_weak = wname
        pending_weak_line = wname_line
        if _BUILTIN then
          local c = _BUILTIN[wname]
          if not (type(c) == "table") then
            weak_warn(wname_line, "内置契约表里没有 `" .. tostring(wname) .. "`")
          end
        end
        if tokens[i] == "{" and _LINES and _LINES[i] == wname_line then
          i = i + 1
          while tokens[i] ~= nil and tokens[i] ~= "}" do
            if not is_word_tok(tokens[i]) then
              i = i + 1
            else
              local fname = unquote(tokens[i])
              i = i + 1
              if tokens[i] == ":" then i = i + 1 end
              local tyname = nil
              if is_word_tok(tokens[i]) then
                tyname = unquote(tokens[i])
                i = i + 1
              end
              weak_check_decl(wname, fname, tyname, wname_line)
            end
          end
          if tokens[i] == "}" then i = i + 1 end
        end
      end
      if wfname == "weakdoc" then
        -- 文档级判重：同一 profile 不能挂两次（Rust directive.rs:429 同码 030）。
        if _WEAK_DOCS and _WEAK_DOCS[wname] then
          fail("E-PARSE-030", "`" .. tostring(wname) .. "`（同一个 profile 不能重复挂）")
        end
        if _WEAK_DOCS then _WEAK_DOCS[wname] = true end
        if tokens[i] == "{" then
          fail("E-PARSE-019",
            "`@weakdoc` 只写 profile 名，不接受载荷块（要内联数据请用 `@weakdata`）")
        end
      end
      if wfname == "weakdata" and tokens[i] == "{" then
        local d = 1
        i = i + 1
        while d > 0 and tokens[i] ~= nil do
          if tokens[i] == "{" then d = d + 1
          elseif tokens[i] == "}" then d = d - 1 end
          i = i + 1
        end
        if d ~= 0 then
          fail("E-PARSE-001", "未闭合的块（遇到文件结尾，缺少结束符号 }）")
        end
      end
    elseif tok == "@" then
      -- 片段定义：@name { ... } 或 @name type args { ... }
      -- （不进主树，存入 fragments；保留 __type/__name 供 & 引用还原）
      i = i + 1
      local fname = tokens[i]
      -- `@` 后不是名字（如 `@{`）：Rust 报 E-PARSE-011（at 符号后缺名字）——
      -- 缺的是**名字**，不是「指令名不合法」，故不用 005（改前落 005，码指错了地方）。
      if fname == nil or not (is_word_tok(fname) or string.sub(fname, 1, 1) == '"') then
        fail("E-PARSE-011", "`@` 后须为名字（指令名或片段名）")
      end
      i = i + 1
      if fname == "version" then
        -- `@version vN` 是版本声明指令，不是片段定义（与 Rust/C/JS 对齐）。
        -- 必须特判，否则 version 被当作片段名，其后紧跟的块会被吃掉导致内容丢失
        -- （如 `showcase.sml` 的 `@version v1` + `address { ... }` 整段丢失）。
        local lit = tokens[i]
        local major = version_lit_major(lit)
        if major == 0 then
          fail("E-FEATURE-004",
               "未知版本 `" .. tostring(lit) .. "`；仅支持 v1..v4（v1–v4 / 1.0–4.0 / 10–40）")
        elseif major > 4 then
          fail("E-FEATURE-004",
               "版本 `" .. tostring(lit) .. "` 尚未启用（5.0 仍为 Dev；本实现支持 v1..v4）")
        else
          -- v2 起裸词字符串必须加引号（与 Rust `FeatureSet::for_edition` 同构）。
          if major >= 2 then _FEATURES[0] = nil end
        end
        i = i + 1
      elseif fname == "feature" then
        -- 与 C / C++ 同一判据：只识别 enable/disable + 名字表，不记录位。
        -- 行号来自模块级 `_LINES`（与 `@is` 的同行判据同源）。
        local sub = tokens[i]
        if not is_word_tok(sub) or _LINES[i] ~= _LINES[i - 1] then
          fail("E-FEATURE-007", "`@feature` 缺少参数（enable / disable）")
        end
        if sub == "enable" or sub == "disable" then
          local any = false
          local sub_line = _LINES[i]
          i = i + 1
          while is_word_tok(tokens[i]) and _LINES[i] == sub_line do
            local nm = tokens[i]
            local bit = SML_FEATURE_NAMES[nm]
            if bit == nil then
              -- 未知特性名是 003（002 = 环境变量被禁用）。
              fail("E-FEATURE-003", "未知特性名 `" .. nm .. "`")
            end
            any = true
            _FEATURES[bit] = (sub == "enable") and true or nil
            i = i + 1
            if tokens[i] == "," then i = i + 1 else break end
          end
          if not any then
            fail("E-FEATURE-007", "`@feature " .. sub .. "` 缺少特性名")
          end
        elseif sub == "mode" then
          -- 参数校验属语法层：不是 whitelist / blacklist ⇒ 008（Rust 同码）；
          -- 参数合法但本端未实现 mode ⇒ 006（不把「没实现」谎报成「参数非法」）。
          local arg = tokens[i + 1]
          if is_word_tok(arg) and _LINES[i + 1] == _LINES[i]
             and (arg == "whitelist" or arg == "blacklist") then
            fail("E-FEATURE-006", "`@feature mode`：本端暂不支持该子命令")
          else
            fail("E-FEATURE-008", "`@feature mode` 的参数须为 whitelist / blacklist")
          end
        else
          fail("E-FEATURE-006", "`@feature " .. sub .. "`：本端暂不支持该子命令")
        end
      elseif fname == "contract" then
        -- 契约定义：`@contract Name [loose|strict] { ... }`（不进主树）
        -- 特性门控：与 Rust / C / C++ 同判据（Contract 位）。
        if not (_FEATURES and _FEATURES[3]) then
          fail("E-FEATURE-001", "`contract`：当前文档已禁用该特性")
        end
        local cname = tokens[i]
        if not is_word_tok(cname) then
          fail("E-PARSE-019", "`@contract` 后须契约名")
        end
        cname = unquote(cname)
        i = i + 1
        -- 可选严格度修饰：`loose` 允许未声明字段；`strict` 与默认等价
        local allow_extra = false
        if tokens[i] == "loose" then allow_extra = true; i = i + 1
        elseif tokens[i] == "strict" then i = i + 1 end
        if tokens[i] ~= "{" then
          fail("E-PARSE-019", "`@contract " .. cname .. "` 后须 `{ ... }`")
        end
        i = i + 1
        local fields, featags, strict_paths, allow_any
        fields, i, featags, strict_paths, allow_any =
          parse_contract_body(tokens, i, fragments, cname)
        contracts[cname] = { name = cname, fields = fields, allow_extra = allow_extra,
                             featags = featags, strict_paths = strict_paths,
                             allow_any = allow_any }
      elseif fname == "when" then
        -- 条件裁剪：`@when <条件>` 只作用于紧邻的下一个字段/块，条件为假则丢弃。
        if not (_FEATURES and _FEATURES[12]) then
          fail("E-FEATURE-001", "`when`：当前文档已禁用该特性")
        end
        if pending_when ~= nil then
          fail("E-PARSE-016", "`@when` 连续出现：它只作用于紧邻的下一个字段或块")
        end
        pending_when, i = eval_when(tokens, i)
      elseif fname == "type" and tokens[i] == "name" and tokens[i + 1] == ":" then
        -- `@type name: X { 模式 }` —— 自定义类型（字段引用时按模式校验）。
        -- 判据必须是「后跟 `name:`」：`@type { … }` 是**名为 type 的片段定义**，
        -- 不满足这条时本支不匹配，自然落到下面的片段/未注册指令分支（Rust 同）。
        -- 类型体是普通 SML 数据，存进 `_TYPES`（跨块可见，同名后声明覆盖）；
        -- 编译留到字段引用时做 —— 故**没被引用过的坏模式不报错**（与 Rust 同）。
        local tn
        i = i + 2                     -- name :
        tn = tokens[i]
        if not is_word_tok(tn) then
          fail("E-PARSE-019", "`@type name:` 后须类型名")
        end
        i = i + 1
        if tokens[i] ~= "{" then
          fail("E-PARSE-019", "`@type " .. unquote(tn) .. "` 后须 `{ ... }` 模式体")
        end
        i = i + 1
        local body
        _ENTER_KEY = nil              -- 类型体不进旁路表路径
        body, i = parse_block(tokens, i, "}", fragments, contracts, depth + 1)
        if not _TYPES then _TYPES = {} end
        _TYPES[unquote(tn)] = body
      elseif fname == "is" then
        -- 契约应用：`@is Name`（可多份）作用于**当前块**，块结束时校验（见 finish）
        -- 特性门控：与 `@contract` 同一判据。
        if not (_FEATURES and _FEATURES[3]) then
          fail("E-FEATURE-001", "`contract`：当前文档已禁用该特性")
        end
        local set
        set, i = parse_is_names(tokens, i, contracts)
        if #set == 0 then
          fail("E-PARSE-019", "`@is` 后须契约名")
        end
        for _, e in ipairs(set) do
          local dup = false
          for _, had in ipairs(pending_is) do
            if had.name == e.name then dup = true break end
          end
          if not dup then pending_is[#pending_is + 1] = e end
        end
      else
        -- 未注册指令（`@foo ...`）：按 C 的 is_param 口径处理（W16）。
        --   只认**紧跟冒号**的 `type:` / `name:` 作为显式参数；出现位置参数
        --   （无冒号的裸词，如 `@foo bar`）⇒ E-PARSE-005；缺少片段体 `{ ... }` ⇒ E-PARSE-005。
        --   `@foo { x: 1 }`（无参数）仍合法（P6）；`@foo type: X name: Y { ... }` 须成功（第 15 格）。
        local ftype, fname_arg = nil, nil
        while is_word_tok(tokens[i]) and (tokens[i] == "type" or tokens[i] == "name")
              and tokens[i + 1] == ":" do
          local is_type = (tokens[i] == "type")
          local kw = is_type and "type" or "name"
          i = i + 1            -- type / name
          i = i + 1            -- :
          local vt = tokens[i]
          if not (is_word_tok(vt) or (type(vt) == "string" and string.sub(vt, 1, 1) == '"')) then
            fail("E-PARSE-020", "片段 `@" .. fname .. "` 的参数 `" .. kw .. ":` 后须值")
          end
          if is_type then
            if ftype ~= nil then
              fail("E-PARSE-020", "片段 `@" .. fname .. "` 的 `" .. kw .. ":` 参数重复")
            end
            ftype = unquote(vt)
          else
            if fname_arg ~= nil then
              fail("E-PARSE-020", "片段 `@" .. fname .. "` 的 `" .. kw .. ":` 参数重复")
            end
            fname_arg = coerce(vt, fragments)
          end
          i = i + 1            -- 消费参数值
        end
        if tokens[i] ~= "{" then
          fail("E-PARSE-005",
               "`@" .. fname .. "` 不是合法指令且缺少片段体 { ... }；若本意是片段定义，"
            .. "参数须显式写作 `type: X` 与 `name: Y`（位置参数形式已废弃；不带参数时写作 `@"
            .. fname .. " { ... }`）；若本意是指令，请检查拼写（合法指令：contract / is / version）")
        end
        local sub
        _ENTER_KEY = nil           -- 片段体：不进主树，路径无意义
        sub, i = parse_block(tokens, i + 1, "}", fragments, contracts, depth + 1)
        if ftype then
          sub.__type = ftype
          if fname_arg then sub.__name = fname_arg end
        end
        if not (_FEATURES and _FEATURES[4]) then
          fail("E-FEATURE-001", "`fragment`：当前文档已禁用该特性")
        end
        fragments[fname] = sub
      end
    else
      -- 键位置只接受裸词/引号串。结构记号落在这里是**语法错误**，不能当键名 ——
      -- 否则 `a { { x } }` 会把多余的 `{` 当键、`: 1` 会把 `:` 当键，解析"成功"
      -- 但树是错的（探针实测 `:` 真的成了键名）。与 Rust/JS/C++ 同码（E-PARSE-006）。
      -- 注：`}` `]` `,` `@` 已在上面的分支处理，走不到这里。
      if tok == "{" or tok == "[" or tok == ":" then
        fail("E-PARSE-006",
             "期望键或标识符，得结构记号 '" .. tostring(tok) .. "' at token " .. i)
      end
      -- 读 key
      local key = tok
      -- 标识符白名单（门控 `lex.ident`）：键名不合规就在这里报，不等下游
      -- （下游只会把 `a.b` 当成路径切错，症状离病因很远）。
      -- 片段合并键 `&name` 不是标识符，跳过 —— 它由片段表判对错。
      if _FEATURES and _FEATURES[18] and string.sub(key, 1, 1) ~= "&" then
        check_ident(unquote(key))
      end
      -- 键名位置不支持 `${...}` 插值（循环变量只可用于值位置）。
      -- No `$` interpolation in key position (E-PARSE-013).
      if string.find(key, "%${", 1, false) then
        fail("E-PARSE-013", "键名位置不支持 `$` 插值：循环变量只可用于值位置")
      end
      i = i + 1
      local colon = false
      if tokens[i] == ":" then colon = true; i = i + 1 end
      local nxt = tokens[i]
      if nxt == "@" and tokens[i + 1] == "for" then
        if not (_FEATURES and _FEATURES[13]) then
          fail("E-FEATURE-001", "`for`：当前文档已禁用该特性")
        end
        local arr
        arr, i = parse_for(tokens, i, fragments, contracts, depth)
        set_field(key, arr)
      elseif nxt == "{" then
        local sub
        _ENTER_KEY = key           -- 旁路表路径：本块的键名
        sub, i = parse_block(tokens, i + 1, "}", fragments, contracts, depth + 1)
        set_field(key, sub)
      elseif nxt == "[" then
        local arr
        arr, i = parse_array(tokens, i + 1, fragments, contracts, depth + 1)
        set_field(key, arr)
      elseif nxt == ":" then
        -- 值位置游离的 `:`（`a: :`）：Rust 报 E-PARSE-012。改前它落进标量分支，
        -- `:` 被原样当成字符串值 ⇒ 解析成功、树是错的（静默差异）。
        fail("E-PARSE-012", "值位置出现游离的 `:`；含 `:` 的标量请加引号")
      elseif nxt == "@" or nxt == "@bare" then
        -- 值位置的孤立 `@`（`a: @ b`）：Rust 报 E-PARSE-012。词法把「后面是空白的 @」
        -- 存成内部标记 `@bare`（成员级分支靠它报 004），值位置若漏判，这个标记会被
        -- coerce 当普通字符串 ⇒ 得到 `a: "@bare"` 这种把内部标记写进数据的静默错树。
        fail("E-PARSE-012", "值位置出现孤立的 `@`：它不是合法的标量开头")
      elseif not colon and (nxt == nil or nxt == "}" or nxt == "]" or nxt == ",") then
        -- 键后无值：键本身即值。`&frag` 是**片段展开**——把片段的字段并进当前块
        -- （splice），而不是造一个 `&frag` 键。
        -- 改前这一格落进下面的「标量」分支，把结束符 `}` 当值吃掉 ⇒ 整块未闭合
        -- （conformance 11 的 Lua 半边）。
        -- ｜ Bare `&frag` splices the fragment's fields into this block.
        local fname = string.match(key, "^&(.+)$")
        if fname and fragments and fragments[fname] then
          -- 片段展开结果不是对象（防御分支；片段体恒是块 ⇒ 当前不可达）
          -- ⇒ E-INCLUDE-007（Rust parser/mod.rs:916 同码）。
          if type(fragments[fname]) ~= "table" or is_array(fragments[fname]) then
            fail("E-INCLUDE-007", "片段 `" .. tostring(key) .. "` 展开结果不是对象，无法合并")
          end
          -- 循环开头 `i = i + 1` 已把 i 推到 nxt；key（即 `&name`）在 i-1。
          local frag_line = _LINES and _LINES[i - 1] or 0
          for fk, fv in pairs(fragments[fname]) do
            -- 片段合并不走重复键的数组提升：同名键直接覆盖，父块原值丢失。
            -- 与 Rust 对齐（此前走共用的 set_field 会提升为数组并报 W-PARSE-001）。
            -- 这里不能调 set_field —— 它也被普通重复键路径共用。
            if node[fk] ~= nil then
              if _WARNINGS then
                _WARNINGS[#_WARNINGS + 1] = {
                  code = "W-PARSE-002",
                  message = "sml: 父块原有的键 `" .. tostring(fk) .. "` 被片段 `" ..
                    tostring(key) .. "` 的展开值覆盖（父块原值已丢失；片段合并不走重复键的数组提升）",
                  line = frag_line,
                }
              end
            end
            node[fk] = deep_copy(fv)
            local has_fk = false
            for _, ord in ipairs(order) do if ord == fk then has_fk = true; break end end
            if not has_fk then order[#order + 1] = fk end
          end
        else
          set_field(key, coerce(key, fragments))
        end
      elseif not colon and nxt ~= nil and nxt ~= "}" and nxt ~= "]" and nxt ~= ","
             and not words_then_directive(tokens, i) and bare_block_ahead(tokens, i) then
        -- 裸块（键位置）：与数组位置共用 parse_bare_head / parse_finish_bare_block ——
        -- Rust 两处进的是同一个 `bare_child_frame`，所以多契约、featag 区、拆雷、012、
        -- `__name` 起点必须逐字一致；参数经 coerce，不再静默丢弃。
        local args, featags, ty_entries, ty_consumed
        args, featags, ty_entries, ty_consumed, i =
          parse_bare_head(tokens, key, i, fragments, contracts, depth)
        if tokens[i] ~= "{" then
          -- 预扫描已确认「参数之后是 `{`」，参数却停在了别的记号上（`A B rep[3]` 的
          -- `[`、区后多余的 `,` 等）。Rust 在 `bare_child_frame` 同一位置报兜底 012
          -- 且**不回退**旧路径；照抄，别静默改判。
          fail("E-PARSE-012", "sml: 裸块块头的参数之后未能接上 `{`")
        end
        local sub
        _ENTER_KEY = key         -- 裸块：路径段用块类型名
        sub, i = parse_block(tokens, i + 1, "}", fragments, contracts, depth + 1)
        sub.__type = key
        if featags then sub.__featags = featags end
        parse_finish_bare_block(key, sub, args, ty_entries, ty_consumed, featags, contracts)
        set_field(key, sub)
      else
        -- 标量
        set_field(key, coerce(nxt, fragments))
        i = i + 1
      end
    end
  end
  -- 走到文件结尾仍未见到结束符 → E-PARSE-001。
  -- `closing` 为 nil 只出现在**顶层裸块**（`a: 1\nb: 2` 这种没有外层花括号的），
  -- 到 EOF 收尾是合法的；由 `{` 开启的块（closing == "}"）没闭合就是错。
  -- 原先这里**静默返回残缺的树**：探针实测 `a { b: 1`（文件到此结束）解析"成功"、
  -- 得到 {a={b=1}} —— 用户拿到的是被截断的文档，却没有任何提示。
  if closing ~= nil then
    fail("E-PARSE-001", "未闭合的块（遇到文件结尾，缺少结束符号 '" .. closing .. "'）")
  end
  return finish(i)
end

------------------------------------------------------------------------------
-- 裸块块头 + 块体后的收尾：`type [featag 区] [契约词…] [块名] { … }`
--
-- 键位置（`parse_block` 的裸块分支）与**数组位置**（`parse_array_bare_block`）共用
-- 这两个函数 —— Rust 两处进的是同一个 `bare_child_frame`（`parse_block` 与
-- `parse_array_inner` 都经 `bare_block_ahead` 进去），所以多契约、featag 区、拆雷、
-- 012、`__name` 起点必须逐字一致。调用方须已消费类型词。
------------------------------------------------------------------------------
parse_bare_head = function(tokens, key, i, fragments, contracts, depth)
  local args = {}
  local featags = nil
  local key_is_contract = (contracts[key] ~= nil)
  local feat_on = (_FEATURES and _FEATURES[17]) and true or false
  -- B3：块头首词不许以 `!` 开头（Rust bare_child_frame 同码 E-PARSE-028）。
  if _FEATURES and _FEATURES[17] and string.sub(tostring(key), 1, 1) == "!" then
    fail("E-PARSE-028", "sml: 块头首词不能以 `!` 开头：`" .. tostring(key) .. "`")
  end
  -- ① featag 区：**只在这里**（紧跟契约首词），且**每一项都以 `!` 开头** ——
  -- `!` 是 featag 的**唯一**标记。若允许带参项省掉 `!`（靠紧跟的 `[` 区分），
  -- 它就会与「块头裸词命中契约表即契约词」争用同一个裸词 —— `A B rep[3]` 里
  -- `rep` 是契约词还是 featag 只能靠先后次序猜；三类词互不重叠更重要。
  if feat_on then
    while tokens[i] ~= nil do
      local tk = tokens[i]
      if type(tk) ~= "string" then break end
      local bang = string.sub(tk, 1, 1) == "!"
      if not bang then
        -- I-27：区内**后续**项可省 `!` —— 判据是「命中当前契约的 featag 声明」。
        -- 多契约 `A !t B, name { }` 的 B 不在声明里 ⇒ 仍按契约词处理。
        local own = contracts[key]
        local dec = own and own.featags and own.featags[tk] or nil
        if featags == nil or dec == nil then break end
      end
      local nm = bang and string.sub(tk, 2) or tk
      -- B1：空名 / 连续 `!` ⇒ 026（Rust parse_featag_region 同判据）。
      if nm == "" or string.sub(nm, 1, 1) == "!" then
        fail("E-PARSE-026", "sml: featag 名为空或以 `!` 开头：`" .. tostring(tk) .. "`")
      end
      local owner = contracts[key]
      local decl = owner and owner.featags and owner.featags[nm] or nil
      if owner ~= nil and decl == nil then
        fail("E-CONTRACT-021",
          "sml: featag `!" .. nm .. "` 未在契约 `" .. tostring(key) ..
          "` 中声明（契约私有的作用域，请先在契约体内写 `!" .. nm .. "`）")
      end
      i = i + 1
      local payload = nil
      if tokens[i] == "[" then
        payload, i = parse_array(tokens, i + 1, fragments, contracts, depth + 1)
      end
      if decl ~= nil then
        local function arg_ok(ty, v)
          if ty == "" or ty == "any" then return true end
          local tv = type(v)
          if ty == "str"  then return tv == "string" end
          if ty == "int"  then return tv == "number" and math.floor(v) == v end
          if ty == "num"  then return tv == "number" end
          if ty == "bool" then return tv == "boolean" end
          return true
        end
        local n = payload and #payload or -1
        local is_auto = (n == 1 and payload[1] == "auto")
        if not decl.has_spec and payload then
          fail("E-CONTRACT-021",
            "sml: featag `!" .. nm .. "` 声明为无参（纯标签），使用处不能带参数")
        elseif decl.has_spec and not payload then
          fail("E-CONTRACT-021",
            "sml: featag `!" .. nm .. "` 声明为带参，使用处必须写成 `!" .. nm .. "[…]`")
        elseif decl.has_spec and payload and not is_auto then
          if decl.is_array then
            for k = 1, n do
              if not arg_ok(decl.inner, payload[k]) then
                fail("E-CONTRACT-002",
                  "sml: featag `!" .. nm .. "` 的参数类型不符（第 " .. k .. " 个参数）")
              end
            end
          elseif n ~= 1 then
            fail("E-CONTRACT-021",
              "sml: featag `!" .. nm .. "` 的参数类型不是数组，只接受 1 个参数（实际给了 " ..
              n .. " 个）")
          elseif not arg_ok(decl.ty, payload[1]) then
            fail("E-CONTRACT-002", "sml: featag `!" .. nm .. "` 的参数类型不符")
          end
        end
      end
      featags = featags or {}
      local item = { name = nm }
      if payload then item.args = payload end
      featags[#featags + 1] = item
    end
    if featags and tokens[i] == "," then i = i + 1 end
    -- B3：区已结束，紧跟的词落在块名位置；`!` 开头 ⇒ 歧义 ⇒ 028（Rust 同码）。
    if featags and is_word_tok(tokens[i]) and string.sub(tokens[i], 1, 1) == "!" then
      fail("E-PARSE-028", "sml: 块名不能以 `!` 开头：`" .. tostring(tokens[i]) .. "`")
    end
    if featags and not key_is_contract then
      fail("E-CONTRACT-021",
        "sml: 本块没有应用任何契约 —— featag 的作用域是契约私有的，先 `@contract` 声明它")
    end
  end
  -- ② 契约词 / 块名
  while is_word_tok(tokens[i]) do
    args[#args+1] = coerce(tokens[i], fragments)
    i = i + 1
  end
  -- ③ 多契约前缀
  local ty_entries = {}
  local ty_consumed = 0
  if key_is_contract and _FEATURES and _FEATURES[14] then
    ty_entries[1] = { name = key, ov = nil }
    for ai = 1, #args do
      local a = args[ai]
      if type(a) ~= "string" then break end
      if contracts[a] == nil then break end
      local dup = false
      for _, e in ipairs(ty_entries) do
        if e.name == a then dup = true break end
      end
      if not dup then ty_entries[#ty_entries + 1] = { name = a, ov = nil } end
      ty_consumed = ty_consumed + 1
    end
  end
  return args, featags, ty_entries, ty_consumed, i
end

-- 块体已解析成 `sub`：拆雷 → S7 `from-featag` → S6 落点填充 → 契约应用 → `__name`。
parse_finish_bare_block = function(key, sub, args, ty_entries, ty_consumed, featags, contracts)
  -- 拆雷（与键位置同序：块体解析之后）
  if #ty_entries > 0 and #args > ty_consumed
     and not (_FEATURES and _FEATURES[16])
     and type(args[ty_consumed + 1]) == "string" then
    fail("E-CONTRACT-001",
      "sml: 块级标注 `" .. tostring(key) .. "` 后的 `" .. args[ty_consumed + 1] ..
      "` 不是已定义的契约；若本意是把它作为块名，请先 `@feature enable block-name`")
  end
  -- S7：from-featag 的键不许文档手写（填充之前，多契约逐份查）
  for _, e in ipairs(ty_entries) do
    check_from_featag(contracts[e.name], sub, "", contracts)
  end
  -- S6 落点填充（在契约应用之前；多契约取并集，strict-paths 取或）
  if featags and #ty_entries > 0 then
    local strict_now = false
    for _, e in ipairs(ty_entries) do
      if contracts[e.name].strict_paths then strict_now = true end
    end
    for _, it in ipairs(featags) do
      local d2 = nil
      for _, e in ipairs(ty_entries) do
        local cc = contracts[e.name]
        if cc.featags and cc.featags[it.name] ~= nil then
          d2 = cc.featags[it.name]
          break
        end
      end
      if d2 ~= nil and d2.target ~= nil and d2.target[1] ~= nil and it.args ~= nil then
        local w = tostring(key) .. "." .. it.name
        local val
        if #it.args == 1 and it.args[1] == "auto" then
          if d2.default == nil then
            fail("E-CONTRACT-022",
              "sml: `" .. w .. "` 的参数是 `auto`（取声明里的默认值），" ..
              "但该声明没有 `default`")
          end
          val = deep_copy(d2.default)
        elseif d2.has_spec and d2.is_array then
          val = it.args
        else
          val = it.args[1]
        end
        write_target(sub, d2.target, val, strict_now, w)
      end
    end
  end
  if #ty_entries > 0 then
    apply_contract_set(sub, contracts, ty_entries)
  end
  -- `__name` 的起点跳过被算作契约词的参数（首个非契约词才是块名）
  if #args - ty_consumed == 1 then sub.__name = args[ty_consumed + 1] end
end

------------------------------------------------------------------------------
-- 数组元素位置的裸块：`[ type [featag 区] [契约词…] [块名] { … } ]`
--
-- 深度：块是数组的**子级**，本函数里的 `parse_block(…, depth + 1)` 已经加了一层，
-- 外层 `parse_array` 不能再 +1（多算一层会把「128 层放行」压成 64 层）。
------------------------------------------------------------------------------
parse_array_bare_block = function(tokens, i, fragments, contracts, depth)
  local key = unquote(tokens[i])          -- 类型词（原词）
  i = i + 1                               -- 先消费类型名（Rust: self.next()）
  local args, featags, ty_entries, ty_consumed
  args, featags, ty_entries, ty_consumed, i =
    parse_bare_head(tokens, key, i, fragments, contracts, depth)
  if tokens[i] ~= "{" then
    -- 与键位置同一个兜底 012（Rust `bare_child_frame` 同位置同码），不回退标量路径。
    fail("E-PARSE-012", "sml: 裸块块头的参数之后未能接上 `{`")
  end
  local sub
  _ENTER_KEY = key
  sub, i = parse_block(tokens, i + 1, "}", fragments, contracts, depth + 1)
  sub.__type = key
  if featags then sub.__featags = featags end
  parse_finish_bare_block(key, sub, args, ty_entries, ty_consumed, featags, contracts)
  return sub, i
end

parse_array = function(tokens, i, fragments, contracts, depth)
  enter_depth(depth)
  local arr = {}
  setmetatable(arr, ARRAY_MT)   -- 标记数组：让 dump 能区分空数组 [] 与空对象 {}
  local n = #tokens
  while i <= n do
    local tok = tokens[i]
    if tok == "]" then
      return arr, i + 1
    elseif tok == "," then
      i = i + 1
    elseif tok == "{" then
      local sub
      _ENTER_KEY = "[" .. tostring(#arr + 1) .. "]"   -- 数组元素段写成 `[n]`
      sub, i = parse_block(tokens, i + 1, "}", fragments, contracts, depth + 1)
      arr[#arr+1] = sub
    elseif tok == "[" then
      -- 嵌套数组（W17 同族缺陷，Lua 侧补）：数组元素位置的 `[` 之前落到最后的 else
      -- 被 coerce 成裸词字符串，于是 `m: [ [a] b ]` 解成 `{"m":["[","a","b"]}`、
      -- `m: [ 1, [2, 3], 4 ]` 内层 `]` 被当外层结束符、剩下的 `4` 变成键 ——
      -- 与 C 当年「parse_array 没有 `[` 分支」同根。这里照 C 的解法加递归分支。
      -- ⚠️ **必须走 wrapper `parse_array`**（不是再包一层 inner）：深度守卫只在
      --    本 wrapper 的 `enter_depth(depth)` 里，直接递归 inner 会绕过 128 层上限
      --    ⇒ 深数组把 Lua 调用栈打穿（pcall 兜底出 E-PARSE-012，或真栈溢出），
      --    正是 C 那一侧「只加递归不给闸」会踩的坑。块与数组共用同一 `depth` 计数
      --    （见文件头 MAX_VALUE_DEPTH 一节），故 128 层放行 / 129 层报 E-LIMIT-001
      --    对数组嵌套与块嵌套是同一口径。
      local sub
      sub, i = parse_array(tokens, i + 1, fragments, contracts, depth + 1)
      arr[#arr+1] = sub
    elseif is_word_tok(tok) and bare_block_ahead(tokens, i) then
      -- 数组位置的裸块：`[ section 情节 { … } ]` 是**一个**块元素
      -- （Rust `parse_array_inner` 同样经 `bare_block_ahead` 进来）。
      local sub
      -- 深度：块是数组的**子级**，由 parse_array_bare_block 里的 parse_block 加一层；
      -- 这里再 +1 会让「128 层放行」变成 64 层（实测踩过）。
      sub, i = parse_array_bare_block(tokens, i, fragments, contracts, depth)
      arr[#arr+1] = sub
    elseif tok == "}" then
      -- 数组里多余的 `}`（没有与之匹配的开始符号）⇒ E-PARSE-003（W16）
      fail("E-PARSE-003", "数组里出现多余的 '}'（没有与之匹配的开始符号）at token " .. i)
    else
      local v = coerce(tok, fragments)
      -- 数组元素里的 `null`：Lua 表数组不能存 nil（会成空洞、ipairs 截断），
      -- 故用 NULL 哨兵占位（见 NULL 注释）。键位置的 null 仍是 nil，不在此处理。
      if v == nil then v = NULL end
      arr[#arr+1] = v
      i = i + 1
    end
  end
  -- 数组**必须**闭合：parse_array 的两个调用点（parse_block 的 `key: [ ...`、
  -- Sml.load 的顶层 `[ ...`）都先消费过 `[`，所以走到 EOF 一定是没闭合 → E-PARSE-001。
  fail("E-PARSE-001", "未闭合的数组（遇到文件结尾，缺少结束符号 ']'）")
end

------------------------------------------------------------------------------
-- include 展开（W20 第二阶段）—— 对齐 Rust `sml-include` 与 C `resolve_includes`
--
-- API：`Sml.load(text, base)`
--   * `base == nil` ⇒ **include 关闭**：`include` 行当普通键处理，与改动前完全一致
--     （也是 C++ 的 `include_dir` 为空即关闭同口径）；
--   * `base` 给了 ⇒ 展开，且 `base` 是**沙箱根**（越界即拒绝）。
--
-- 语法：`include "file"` 与 `@include "file"` **两种都认**（与 C 同口径）。
-- 检测只看**行首**（与 Rust `parse_include_line`、C `try_include_target` 同口径），
-- 故 `foo: include "x"`（值位置）不会被误判成指令。
--
-- **本阶段不做**（遇到这些写法**显式报错**，绝不静默；见 include_line_path）：
--   部分引用 `{ keys }`、命名空间 `as ns`、多目标 `,`、glob `*`、regex `re:`。
--
-- 码与判定顺序（照 Rust/C/C++）：
--   E-INCLUDE-001 目标不存在/读不出来（**先判存在再比前缀** ⇒「越界且不存在」报此码）
--   E-INCLUDE-003 越界（按**路径分量**比前缀，不是字符串前缀）
--   E-INCLUDE-002 环（**链栈**：只判「根→当前」这条路径 ⇒ **菱形包含合法**）
--   E-INCLUDE-004 嵌套超 32 层（**文档根不计层**）
--   E-LIMIT-003  展开次数超 10000（**全局**计数，防菱形 2^N 膨胀）
--   E-INCLUDE-010 基准目录不可解析（fail-closed：解析不了就拒绝）
--   E-INCLUDE-012 include 路径写法非法（未加引号 / 引号未闭合 / 多余字符）
--
-- ⚠️ 与 Rust 的两处已知差异（W20 报告已登记）：
--   1. Lua 没有 realpath/canonicalize ⇒ 本端只做**词法规范化**。`..` 穿越被挡住，
--      但**符号链接逃逸检测不到**（Rust/C/C++ 的 canonicalize/realpath 能）。
--   2. 本端**跳过块注释内的行**（写在 `/* */` 里的 include 不展开）。Rust 的
--      `expand_includes` 只识别多行字符串、不认块注释，会把注释里的 include 也展开
--      （等于读文件）—— 那是应当修掉的行为，本端不模仿（报告里记为发现）。
-- ⚠️ E-INCLUDE-011（include 预处理词法失败）在本端**不可达**：Lua 的 tokenize
--    刻意宽松、从不抛异常（未闭合字符串/块注释属 W16 的静默清单），故无从触发。
------------------------------------------------------------------------------

local MAX_INCLUDE_DEPTH = 32
local MAX_INCLUDE_EXPANSIONS = 10000
local IS_WINDOWS = package.config:sub(1, 1) == "\\"

-- 词法路径规范化：统一分隔符为 `/`、消掉 `.`、把 `..` 应用到已累计的分量上。
--   * 绝对路径：`..` 在根处钳位（`/..` == `/`，与 realpath 同语义）；
--   * 相对路径：`..` 越出起点时**保留**前导 `..`（越界与否交给前缀校验判，不在此放行）。
-- 返回 nil 表示**无法规范化**（空串或非字符串）⇒ 调用方 fail-closed。
local function norm_path(p)
  if type(p) ~= "string" or p == "" then return nil end
  local s = string.gsub(p, "\\", "/")
  local abs = false
  local drive = nil
  local body = s
  if string.match(s, "^%a:") then
    abs = true
    drive = string.upper(string.sub(s, 1, 1))
    body = string.match(s, "^%a:(.*)$")
  elseif string.sub(s, 1, 1) == "/" then
    abs = true
  end
  local parts = {}
  for seg in string.gmatch(body, "[^/]+") do
    if seg == "." then
      -- 丢弃
    elseif seg == ".." then
      if #parts > 0 then
        parts[#parts] = nil
      elseif not abs then
        parts[#parts + 1] = ".."
      end
      -- 绝对路径：根处钳位，丢弃
    else
      parts[#parts + 1] = seg
    end
  end
  local joined = table.concat(parts, "/")
  if not abs then
    if joined == "" then return "." end
    return joined
  end
  if drive == nil then
    return "/" .. joined
  end
  return drive .. ":/" .. joined
end

-- Windows 文件系统不区分大小写：比较前缀与判环时必须折叠大小写，
-- 否则 `C:/Foo` 与 `c:/foo` 会被当成两条路径（越界校验会误报 E-INCLUDE-003）。
local function fold_path(p)
  if IS_WINDOWS then return string.lower(p) end
  return p
end

-- 目录是否存在。Lua 没有 stat，但 `io.open` 会给出 errno（第 3 个返回值）：
--   * POSIX：目录本身可按文件打开（拿到句柄）⇒ 存在；
--   * Windows：目录打不开，errno = EACCES(13) / EISDIR(21)；**不存在**是 ENOENT(2)。
-- 于是「打不开但 errno 不是 ENOENT」⇒ 存在（目录）。不写任何探测文件。
local function dir_exists(p)
  local f, _, errno = io.open(p, "r")
  if f then f:close(); return true end
  return errno == 13 or errno == 21
end

-- 逐行取出 (正文, 行尾)。行尾为 "\n" 或 ""（末行无换行）。非 include 行原样输出。
local function split_lines(text)
  local res = {}
  local start, n = 1, #text
  while start <= n do
    local nl = string.find(text, "\n", start, true)
    if nl == nil then
      res[#res + 1] = { string.sub(text, start), "" }
      start = n + 1
    else
      res[#res + 1] = { string.sub(text, start, nl - 1), "\n" }
      start = nl + 1
    end
  end
  return res
end

-- 推进「字符串 / 块注释」词法状态（可跨行）。规则与 tokenize 一致。
-- 目的：多行字符串或 `/* */` 里写的 include **不是指令**，不得去读文件。
local function advance_lex_state(in_str, block, s)
  local i, n = 1, #s
  while i <= n do
    local c = string.sub(s, i, i)
    local c2 = (i < n) and string.sub(s, i + 1, i + 1) or ""
    if in_str then
      if c == "\\" and i < n then i = i + 2
      elseif c == '"' then in_str = false; i = i + 1
      else i = i + 1 end
    elseif block ~= nil then
      local closer2 = (block == "/*") and "/" or "_"
      if c == "*" and c2 == closer2 then block = nil; i = i + 2
      else i = i + 1 end
    else
      if c == '"' then in_str = true; i = i + 1
      elseif c == "/" and c2 == "*" then block = "/*"; i = i + 2
      elseif c == "_" and c2 == "*" then block = "_*"; i = i + 2
      elseif c == "#" then break                    -- 行注释：到行尾
      elseif c == "-" and c2 == "-" then break
      elseif c == "/" and c2 == "/" then break
      else i = i + 1 end
    end
  end
  return in_str, block
end

-- canon 是否在 base 之内（**按路径分量**）。两者都须已 norm_path 归一化。
local function within(base, canon)
  if base == canon then return true end
  if base == "." then
    -- cwd 作根：相对路径且不以 `..` 开头即在其中
    return canon ~= ".." and string.sub(canon, 1, 3) ~= "../"
       and string.sub(canon, 1, 1) ~= "/"
  end
  local prefix = (string.sub(base, -1) == "/") and base or (base .. "/")
  return string.sub(canon, 1, #prefix) == prefix
end

-- 判断某一行是否为 include 指令：
--   是指令 → 返回路径（已剥引号）；不是 → nil；是**非法或本阶段未实现**的写法 → fail()。
local function include_line_path(body)
  local s = string.gsub(body, "^[ \t\r]+", "")
  if string.sub(s, 1, 1) == "@" then
    s = string.gsub(s, "^@[ \t]*", "")
  end
  -- 关键字后**必须跟空白**：`include:` / `includes:` 因此不会被误判为指令
  local rest = string.match(s, "^include([ \t].*)$")
  if rest == nil then
    -- `import { keys }` 是部分引用（本端不实现）：显式拒绝，别静默当普通内容。
    if string.match(s, "^import[ \t]+{") then
      fail("E-FEATURE-001", "部分引用（{ keys }）本实现未启用")
    end
    return nil
  end
  local after = string.match(rest, "^[ \t]+(.*)$")
  if after == nil or after == "" then return nil end
  if string.sub(after, 1, 1) ~= '"' then
    fail("E-INCLUDE-012", "include 路径写法非法（未加引号）：" .. body)
  end
  -- 引号串（支持 \" 与 \\，与 Rust next_token 同口径）
  local i, n, buf = 2, #after, {}
  local closed = false
  while i <= n do
    local c = string.sub(after, i, i)
    if c == "\\" and i < n then
      buf[#buf + 1] = string.sub(after, i + 1, i + 1); i = i + 2
    elseif c == '"' then
      closed = true; i = i + 1; break
    else
      buf[#buf + 1] = c; i = i + 1
    end
  end
  if not closed then
    fail("E-INCLUDE-012", "include 路径写法非法（引号未闭合）：" .. body)
  end
  local path = table.concat(buf)
  -- 去行尾注释后看残余：非空即属**未实现**的形态，显式报错而不是静默丢弃
  local t = string.gsub(string.sub(after, i), "^[ \t\r]+", "")
  local extra = ""
  if t ~= "" and string.sub(t, 1, 1) ~= "#"
     and string.sub(t, 1, 2) ~= "//" and string.sub(t, 1, 2) ~= "--" then
    extra = t
  end
  if string.sub(path, 1, 3) == "re:" then
    fail("E-FEATURE-001", "正则 include（re:）需要特性 regex-include，本实现未启用")
  end
  if string.find(path, "*", 1, true) ~= nil then
    fail("E-FEATURE-001", "通配 include 需要特性 glob-include，本实现未启用")
  end
  if extra ~= "" then
    if extra == "as" or string.match(extra, "^as[ \t]") then
      fail("E-FEATURE-001", "命名空间 include（as）需要特性 namespace，本实现未启用")
    end
    if string.sub(extra, 1, 1) == "," then
      fail("E-FEATURE-001", "多目标 include 需要特性 multi-include，本实现未启用")
    end
    if string.sub(extra, 1, 1) == "{" then
      fail("E-FEATURE-001", "部分引用（{ keys }）本实现未启用")
    end
    fail("E-INCLUDE-012", "include 路径写法非法（含非法字符）：" .. body)
  end
  return path
end

-- 子文件的 `@version` / `@feature` 行：丢弃（与 Rust `expand_file_tokens` 同口径）。
-- 只认「`@` 后紧跟关键字且后随空白或行尾」，故 `version: 1` 这种普通键不会被误删。
local function is_meta_line(body)
  local s = string.gsub(body, "^[ \t\r]+", "")
  if string.sub(s, 1, 1) == "@" then
    s = string.gsub(s, "^@[ \t]*", "")
  end
  return s == "version" or string.match(s, "^version[ \t]") ~= nil
      or s == "feature" or string.match(s, "^feature[ \t]") ~= nil
end

-- 递归展开：把 include 行换成「被包含文件递归展开后」的文本。
--   stack     = 「根→当前」的文件链（只装**被包含**的文件；文档根不计层，与 Rust 同口径）
--   counters  = { expansions = 全局展开次数, dirs = 目录存在性缓存 }
--   is_child  = 是否为被包含的文件（是则剥掉其 @version/@feature 行）
local function expand_text(text, base, stack, counters, is_child)
  if #stack >= MAX_INCLUDE_DEPTH then
    fail("E-INCLUDE-004", "include 嵌套超过 " .. MAX_INCLUDE_DEPTH .. " 层")
  end
  local nbase = norm_path(base)
  if nbase == nil then
    fail("E-INCLUDE-010", "include 基准目录不可解析，无法做越界校验，已拒绝继续：" .. tostring(base))
  end
  counters.dirs = counters.dirs or {}
  local de = counters.dirs[nbase]
  if de == nil then
    de = dir_exists(nbase)
    counters.dirs[nbase] = de
  end
  if not de then
    -- fail-closed：解析不了基准目录就拒绝，绝不「比不了就放行」
    fail("E-INCLUDE-010", "include 基准目录不可解析，无法做越界校验，已拒绝继续：" .. tostring(base))
  end
  local fbase = fold_path(nbase)
  local out = {}
  local in_str, block = false, nil
  local lines = split_lines(text)
  for k = 1, #lines do
    local body, term = lines[k][1], lines[k][2]
    local skip = in_str or (block ~= nil)
    if (not skip) and is_child and is_meta_line(body) then
      -- 子文件的版本/特性指令行：丢弃（避免污染 token 流）
    else
      local path = nil
      if not skip then path = include_line_path(body) end
      if path ~= nil then
        -- include 门控：`@feature disable include` 后必须拒绝（与 Rust 同码 001）
        if not (_FEATURES and _FEATURES[1]) then
          fail("E-FEATURE-001", "include 特性未启用")
        end
        -- 目标：绝对路径直接用；相对路径相对**当前文件所在目录**解析
        local target
        if string.sub(path, 1, 1) == "/" or string.match(path, "^%a:") then
          target = norm_path(path)
        else
          target = norm_path(nbase .. "/" .. path)
        end
        if target == nil then
          fail("E-INCLUDE-001", "include 无法定位：" .. path)
        end
        -- ⚠️ 判定顺序照 Rust/C/C++：**先** canonicalize（本端用「能打开」近似）
        --    **再**比前缀，故「越界且不存在」报 E-INCLUDE-001 而不是 003。
        --    先打开再校验也避免「先读了沙箱外的文件再拒绝」。
        local fh = io.open(target, "rb")
        if fh == nil then
          fail("E-INCLUDE-001", "include 目标不存在或读不出来：" .. path)
        end
        local ftarget = fold_path(target)
        if not within(fbase, ftarget) then
          fh:close()
          fail("E-INCLUDE-003", "include 越界拒绝（目标不在基准目录内）：" .. path)
        end
        for si = 1, #stack do
          if stack[si] == ftarget then
            fh:close()
            fail("E-INCLUDE-002", "include 循环引用：" .. path)
          end
        end
        local data = fh:read("*a")
        fh:close()
        -- 子文件也可能带 **UTF-8 BOM**（记事本「另存为 UTF-8」）：它在**拼接后的文本中间**，
        -- `Sml.load` 开头那处的检查救不了它；而且不去掉的话，连它的第一行 `include "x"`
        -- 都认不出来（BOM 会粘在首词上）。与 Rust / C / C++ / JS 对齐。
        if data ~= nil and data:sub(1, 3) == "\239\187\191" then
          data = data:sub(4)
        end
        if data == nil then
          fail("E-INCLUDE-001", "include 目标读不出来：" .. path)
        end
        counters.expansions = counters.expansions + 1
        if counters.expansions > MAX_INCLUDE_EXPANSIONS then
          fail("E-LIMIT-003",
               "include 展开次数超过上限 " .. MAX_INCLUDE_EXPANSIONS .. "（疑似指数膨胀）")
        end
        -- 子文件的基准目录 = 它自己的所在目录（嵌套 include 相对**父文件**解析）
        local child_base = string.match(target, "^(.*)/[^/]*$")
        if child_base == nil then child_base = "." end
        if child_base == "" then child_base = "/" end
        stack[#stack + 1] = ftarget
        out[#out + 1] = expand_text(data, child_base, stack, counters, true)
        stack[#stack] = nil
        -- 保留一个换行，避免与后一行粘连
        if term == "\n" then out[#out + 1] = "\n" end
      else
        out[#out + 1] = body
        out[#out + 1] = term
      end
    end
    in_str, block = advance_lex_state(in_str, block, body)
  end
  return table.concat(out)
end

------------------------------------------------------------------------------
-- 公开：load（同时支持 Sml.load(text) 静态调用与实例调用）
--   Sml.load(text)         —— include 关闭（与改动前一致）
--   Sml.load(text, base)   —— include 开启，base 为沙箱根（W20 第二阶段）
------------------------------------------------------------------------------
-- 外置扩展注册期校验（与内置同名 / 空名 ⇒ E-EXT-002），fail-closed。
-- 注：Lua 的表天然去重 ⇒「重复注册」在这里构造不出来（后一个直接覆盖），
-- 故本端只查「与内置同名 / 空名」两条。返回 true 或 false, msg。
local function ext_validate(ext)
  local BUILTIN_DIRS = { contract = 1, is = 1, type = 1, version = 1, feature = 1,
                         ["when"] = 1, ["for"] = 1, weakbind = 1, weakdata = 1, weakdoc = 1 }
  local BUILTIN_TYPES = { str = 1, int = 1, num = 1, bool = 1, any = 1, enum = 1 }
  local BUILTIN_MODS = { optional = 1, required = 1, default = 1, min = 1, max = 1 }
  if ext.directives ~= nil then
    for name in pairs(ext.directives) do
      if type(name) ~= "string" or name == "" then
        return false, "E-EXT-002 扩展指令名不可为空"
      end
      if BUILTIN_DIRS[name] then
        return false, "E-EXT-002 不可注册与内置指令同名的扩展指令 `@" .. name .. "`"
      end
    end
  end
  if ext.types ~= nil then
    for name in pairs(ext.types) do
      if type(name) ~= "string" or name == "" then
        return false, "E-EXT-002 扩展类型名不可为空"
      end
      if BUILTIN_TYPES[name] then
        return false, "E-EXT-002 不可注册与内置类型同名的扩展类型 `" .. name .. "`"
      end
    end
  end
  if ext.modifiers ~= nil then
    for name in pairs(ext.modifiers) do
      if type(name) ~= "string" or name == "" then
        return false, "E-EXT-002 扩展修饰符名不可为空"
      end
      if BUILTIN_MODS[name] then
        return false, "E-EXT-002 不可注册与内置修饰符同名的扩展修饰符 `" .. name .. "`"
      end
    end
  end
  return true
end

function Sml.load(text, base, allow_top_scalar, ext)
  -- 外置扩展：注册期校验 + 本次 load 生效（下次不带 ext 的 load 会重置为 nil）。
  if ext ~= nil then
    local okE, eE = ext_validate(ext)
    if not okE then return nil, eE end
  end
  _EXT = ext
  -- 文件级规范化：去掉开头的 UTF-8 BOM（U+FEFF = \239\187\191）。
  -- BOM **不是空白** ⇒ 会被词法器吞进第一个单词 ⇒ 第一个键名变成 "\u{FEFF}x"（**静默**改键名）。
  -- 来源很常见：Windows 记事本「另存为 UTF-8」。与 Rust / JS / C / C++ 对齐。
  if type(text) == "string" and text:sub(1, 3) == "\239\187\191" then
    text = text:sub(4)
  end
  if type(text) ~= "string" then
    -- 与 C 的 `sml_parse(NULL)` 同一个格子：坏入参属「走到了不该走的分支」→ E-INTERNAL-001
    return nil, "E-INTERNAL-001 sml: 期望字符串入参，实得 " .. type(text)
  end
  if base ~= nil and type(base) ~= "string" then
    return nil, "E-INTERNAL-001 sml: base 参数须为字符串或 nil，实得 " .. type(base)
  end
  local src = text
  -- 预处理先于 include 展开：展开时要能看到 `@feature disable include`
  _FEATURES = scan_features_fixed(text)
  _LOOP_VARS = {}
  -- 旁路表路径栈每次 load 重置：上一次的残留会让新文档的路径带上旧前缀。
  _PATH = {}
  _ENTER_KEY = nil
  _WEAK_DOCS = {}   -- 文档级 weakdoc 名集合，判 E-PARSE-030 用；每次 load 重置
  if base ~= nil then
    -- include 在**词法之前**一次性展开：把 include 行换成被包含文件的文本。
    local ok0, expanded = pcall(expand_text, text, base, {}, { expansions = 0 }, false)
    if not ok0 then
      local m0 = tostring(expanded)
      if has_code(m0) then return nil, m0 end
      return nil, "E-PARSE-012 sml: include 展开失败: " .. m0
    end
    src = expanded
  end
  local ok, toks, lines = pcall(tokenize, src, _FEATURES[20] == true)
  _LINES = lines
  if not ok then
    -- 词法层 `fail()` 抛出的错**带码**，必须原样透出（与下面解析阶段同一个规矩）；
    -- 不带码的才是「没能给出更具体原因」→ E-PARSE-012 兜底。
    local m = tostring(toks)
    if has_code(m) then return nil, m end
    return nil, "E-PARSE-012 sml: 词法阶段异常: " .. m
  end
  local fragments = {}
  -- 契约表（`@contract` 定义 → `@is` 应用）：与解析器共用同一份，见上方 W20 一节。
  -- 须与 fragments 一样是**每次 load 新建**的局部表，否则跨文档会串味。
  local contracts = {}
  -- `@type` 声明的自定义类型（名 → 模式体）：与 contracts 一样每次 load 新建，
  -- 否则跨文档会串味（上一份文档的 `@type` 会漏进下一份）。
  _TYPES = {}
  local ok2, node = pcall(function()
    -- 顶层支持三种形态，与 dump 的输出对称：
    --   - `[ ... ]` 数组：dump 对数组输出顶层数组（如「历史记录」这类对象数组）。
    --     此前顶层只认键值块，导致能序列化却读不回。
    --   - `{ ... }` 顶层对象块
    --   - 键值块（传统形态）
    -- 注：顶层标量不可往返（SML 顶层需为容器），这是格式固有限制。
    -- 三个顶层入口一律从 depth = 0（文档根）开始，与 Sml 的「128 层」口径一致。
    -- 顶层数组门控：跳过开头的 `@` 指令行，看实质第一个 token。
    -- `@feature` 行在前时 `first` 是 `@`，直接判 `first == "["` 永远不成立。
    do
      local k = 1
      while toks[k] == "@" do
        local li = lines[k]
        k = k + 1
        while toks[k] ~= nil and lines[k] == li do k = k + 1 end
      end
      if toks[k] == "[" and not (_FEATURES and _FEATURES[5]) then
        fail("E-FEATURE-001", "`top-level-array`：当前文档已禁用该特性")
      end
    end
    local first = toks[1]
    _ENTER_KEY = nil
    if first == "[" then
      return (select(1, parse_array(toks, 2, fragments, contracts, 0)))
    elseif first == "{" then
      return (select(1, parse_block(toks, 2, "}", fragments, contracts, 0)))
    end
    -- A10（W16）：顶层只能是容器（键值块 / 对象块 / 数组），单个标量无法往返 ⇒ E-PARSE-008。
    --   判定：只有一个 token 且它不是 { 或 [（即裸词 / 引号串 / 数字）⇒ 报错。
    --   `hello world`（2 token）、`@version v1` + `42`（4 token）、空输入（0 token）均不触发。
    -- T9 收紧：判据 = 顶层第一个结构是「值型标量」（数字/引号串/bool/null；裸词标识符
    --   `server`/`a` 作块类型名/块名**不算**值型）、且其后紧跟块/数组/键值（与 Rust 同判据）。
    --   裸标量 = 单个词/串/数字（不是 { 或 [），且其后的 token 不是 { 或 :（否则 `42 { }`
    --   是名为 42 的块、`42: x` 是键值）。`server web { }`（标识符作类型名）、`hello world`
    --   （2 token）、`@version v1` + `42`（首结构是 @ 指令）、`42 { a: 1 }`（名为 42 的块）均不报。
    -- T9：判断 token 是否为「值型标量」（数字 / 引号串 / bool / null）。
    --   裸词标识符（如 `server`、`a`，作块类型名 / 块名）不算值型 —— 与 Rust/C++ 同判据。
    local function is_scalar_value(tok)
      if not tok then return false end
      if tok:sub(1, 1) == '"' then return true end  -- 引号串
      if tok == "true" or tok == "false" or tok == "null" then return true end
      if string.match(tok, "^%-?%d+%.?%d*$")
         or string.match(tok, "^%-?%.%d+$")
         or string.match(tok, "^%-?%d+%.?%d*[eE][+-]?%d+$") then
        return true
      end
      return false
    end
    local first_is_bare_scalar = (first and first ~= "{" and first ~= "[" and not first:match("^@"))
        and (toks[2] ~= "{" and toks[2] ~= ":")
    local only = (#toks == 1)
    local followed_by_container = (toks[2] == "[")
        or ((toks[2] ~= "{" and toks[2] ~= "}" and toks[2] ~= "[" and toks[2] ~= "]" and toks[2] ~= ":")
            and (toks[3] == "{" or toks[3] == ":"))
    -- T9：仅当首个结构是「值型标量」时，其后跟块/数组/键值才报；
    -- 裸词标识符（块类型名/块名）不算值型，`server web { }` 合法。
    local first_val = is_scalar_value(first)
    if first_is_bare_scalar and (only or (first_val and followed_by_container)) then
      -- `allow_top_scalar`：读回 canonical 文本时需要一个单标量入口（与 Rust
      -- `ParseOptions::allow_top_scalar` 同判据）。只放行**恰好一个** token；
      -- `42 a { }` 这类有歧义形态仍然报错。
      -- ｜ Opt-in single-scalar read-back; ambiguous forms still error.
      if allow_top_scalar and only then
        return coerce(first, fragments)
      end
      fail("E-PARSE-008", "顶层只能是容器（键值块 / 对象块 / 数组），单个标量无法往返：" .. tostring(first))
    end
    return (select(1, parse_block(toks, 1, nil, fragments, contracts, 0)))
  end)
  if not ok2 then
    -- 已经带码的（fail 抛出的）**原样透出**：它比外层包装具体得多。
    -- 不带码的才归 E-PARSE-012（解析阶段兜底）。看到这个码就是个信号：
    -- 那里上下文不足，应当单独改进，而不是靠扩大兜底范围把问题盖住。
    local m = tostring(node)
    if has_code(m) then return nil, m end
    return nil, "E-PARSE-012 sml: 解析失败: " .. m
  end
  return node, nil
end



-- `allow_head`：只有**键位置**（`Sml.dump` 的单键还原与顶层 typed block）才允许写块头
-- `Type name { … }`；值位置写了它回读必失败 —— 见下面对象分支的注释。
local function dump_value(v, indent, out, allow_head)
  indent = indent or 0
  local pad = string.rep("  ", indent)
  local t = type(v)
  if v == NULL then out[#out + 1] = "null"; return end
  if t == "table" then
    if is_array(v) then
      -- 数组（含空数组：靠 ARRAY_MT 标记与空对象区分；见 is_array）。
      -- 嵌套数组的元素若也是表，必须**递归**走 dump_value：元素本身是数组 → 输出 `[ … ]`，
      -- 是对象 → 输出 `{ … }`；绝不再用 dump_inline 把它当对象 `{ … }` 塞进去
      -- （原先那一格正是「嵌套数组被压成对象」的根因，导致 `m: [ [1,2] ]` 解成
      -- `{"m":[{"1":1,"2":2}]}` 这类错树）。
      out[#out+1] = "["
      for _, e in ipairs(v) do
        out[#out+1] = string.rep("  ", indent+1)
        if e == NULL then
          out[#out+1] = "null\n"
        elseif type(e) == "table" then
          dump_value(e, indent+1, out)
        elseif type(e) == "string" then
          -- ⚠️ 数组里的字符串**不能**裸写 `tostring(e)`：那绕过了 needs_quote/escape，
          -- 于是 `[ @version / @feature … ]` 回读时被当成指令（Rust 报 E-FEATURE-004），
          -- 带空格的串还会把元素切成好几个。与对象值位置走同一判据。
          if sml_needs_quote(e) then
            out[#out+1] = '"' .. sml_escape_str(e) .. '"\n'
          else
            out[#out+1] = e .. "\n"
          end
        else
          out[#out+1] = tostring(e) .. "\n"
        end
      end
      out[#out+1] = pad .. "]"
      return
    end
    -- 块/对象：**值位置一律写扁平对象**，`__type` / `__name` 作普通键原样写出。
    --
    -- 块头形式（`Type name { … }`）只在**键位置**成立（`Sml.dump` 的单键还原 / 顶层）。
    -- 改前这里无条件写块头，于是 `d: { S: S prod { } }` 回读时报 E-PARSE-006
    -- （值位置不能写裸块头），整份文档 dump 之后自己读不回来（台账 §4.5d）。
    -- 键按字典序：Rust 用 BTreeMap，`__name` < `__type` < 普通键。
    local ty = v.__type
    local keys = {}
    for k in pairs(v) do keys[#keys+1] = k end
    table.sort(keys, function(a, b) return tostring(a) < tostring(b) end)
    if #keys == 0 then
      out[#out+1] = "{}"
      return
    end
    if allow_head and ty then
      out[#out+1] = tostring(ty)
      if v.__name then out[#out+1] = " " .. tostring(v.__name) end
      out[#out+1] = " {"
      for _, k in ipairs(keys) do
        if k ~= "__type" and k ~= "__name" then
          out[#out+1] = "\n" .. pad .. "  " .. tostring(k) .. ": "
          dump_value(v[k], indent + 1, out)
        end
      end
    else
      out[#out+1] = "\n" .. pad .. "{"
      for _, k in ipairs(keys) do
        out[#out+1] = "\n" .. pad .. "  " .. tostring(k) .. ": "
        dump_value(v[k], indent + 1, out)
      end
    end
    out[#out+1] = "\n" .. pad .. "}"
  elseif t == "string" then
    -- 含空白、" 或 \ 必须加引号；加引号后还要转义串内 " 与 \（#12 / #17）
    if sml_needs_quote(v) then
      out[#out+1] = '"' .. sml_escape_str(v) .. '"'
    else
      out[#out+1] = v
    end
  elseif t == "boolean" then
    out[#out+1] = v and "true" or "false"
  elseif t == "nil" then
    out[#out+1] = "null"
  else
    out[#out+1] = tostring(v)
  end
end

function dump_inline(e, out)
  local parts = {}
  local keys = {}
  for k in pairs(e) do keys[#keys+1] = k end
  table.sort(keys, function(a, b) return tostring(a) < tostring(b) end)
  for _, k in ipairs(keys) do
    local val = e[k]
    do
      local s
      if type(val) == "string" and not sml_needs_quote(val) then s = tostring(k) .. ": " .. val
      elseif type(val) == "string" then s = tostring(k) .. ': "' .. sml_escape_str(val) .. '"'
      elseif type(val) == "table" then s = tostring(k) .. ": {..}"  -- 不嵌套内联
      else s = tostring(k) .. ": " .. tostring(val) end
      parts[#parts+1] = s
    end
  end
  out[#out+1] = table.concat(parts, ", ")
end

-- 判定是否为「纯数组表」：键全为连续整数 1..n 且无 __type。
-- 空数组靠 ARRAY_MT 标记识别（见 is_array），否则空表会被当成空对象。
local function is_array_table(v)
  if type(v) ~= "table" or v.__type ~= nil then return false end
  if getmetatable(v) == ARRAY_MT then return true end
  local n = 0
  for k in pairs(v) do
    if type(k) ~= "number" or k ~= math.floor(k) or k < 1 then return false end
    if k > n then n = k end
  end
  for i = 1, n do if v[i] == nil then return false end end
  return n > 0
end

------------------------------------------------------------------------------
-- 公开：带外置扩展的解析（与 Rust `sml::ext`、C `sml_parse_ext`、C++ `ParseOptions::ext` 对齐）
--
--   ext = {
--     directives = {
--       form   = function(arg, body) return nil end,              -- nil = 元数据块不进主树
--       emitme = function(arg, body) return { meta = 42 } end,    -- table = 合并进所在块
--       boom   = function(arg, body) return false, "原因" end,    -- false+消息 = E-EXT-008
--       legacy = { positional = true, call = function(arg, body) ... end },
--     },
--     types = {
--       image = function(v) return type(v) == "string" end,       -- true / false,消息
--     },
--   }
--
-- 不传 ext（或传 nil）时行为与 `Sml.load` 逐字一致。
------------------------------------------------------------------------------
function Sml.load_ext(text, ext, base)
  return Sml.load(text, base, nil, ext)
end

-- 同 `Sml.load_ext`，额外交出诊断列表（与 `Sml.parse_with_warnings` 同形状）。
function Sml.parse_ext(text, ext, base)
  _WARNINGS = {}
  local v, err = Sml.load(text, base, nil, ext)
  local w = _WARNINGS
  _WARNINGS = nil
  return v, err, w
end

function Sml.dump(v)
  -- 顶层数组直接走数组语法 `[ ... ]`，与 Rust/JS/C 实现对齐。
  -- 此前会退化成键值形式输出 `1: { ... }`，导致 dump 与 load 不对称。
  if is_array_table(v) then
    local out = { "[\n" }
    for _, e in ipairs(v) do
      out[#out+1] = "  "
      -- 顶层数组的元素若是表，必须递归：嵌套数组 → `[ … ]`、对象 → `{ … }`
      -- （不再用 dump_inline 把数组元素当对象压成 `{ … }`）。
      if e == NULL then
        out[#out+1] = "null\n"
      else
        dump_value(e, 1, out)
      end
    end
    out[#out+1] = "]\n"
    return table.concat(out)
  end
  local out = {}
  -- 形如 `{ User = { __type = "User", __name = "u1", … } }` 时，`User` 只是块头，
  -- 不能再包一层 `User:`（否则 dump 出来是 `User: User u1 {`，解析回来多一层）。
  -- Rust 的 `to_sml` / C 的 `sml_dump` 就是还原成 `User u1 { … }`。
  -- ｜ `{ Type = { __type = Type … } }` collapses back to `Type name { … }`.
  do
    local only_k, only_v, count = nil, nil, 0
    for k, val in pairs(v) do
      count = count + 1
      if count > 1 then break end
      only_k, only_v = k, val
    end
    if count == 1 and type(only_v) == "table" and only_v.__type == only_k then
      dump_value(only_v, 0, out, true)
      out[#out+1] = "\n"
      return table.concat(out)
    end
  end

  -- 顶层也可能是 typed block（用例 30 的根就是 `User u1 { … }`）：
  -- 输出 `Type name {` 块头，而不是把元数据丢掉。
  -- ｜ The root itself can be a typed block; keep its header.
  local ty = type(v) == "table" and v.__type or nil
  if ty then
    out[#out+1] = tostring(ty)
    if v.__name then out[#out+1] = " " .. tostring(v.__name) end
    out[#out+1] = " {\n"
  end
  do
    local keys = {}
    for k in pairs(v) do keys[#keys+1] = k end
    table.sort(keys, function(a, b) return tostring(a) < tostring(b) end)
    for _, k in ipairs(keys) do
      if k ~= "__type" and k ~= "__name" then
        out[#out+1] = tostring(k) .. ": "
        dump_value(v[k], 0, out)
        out[#out+1] = "\n"
      end
    end
  end
  if ty then out[#out+1] = "}\n" end
  return table.concat(out)
end

-- ===========================================================================
-- `.ambr` read-only decoder (T7 / N03) ｜ `.ambr` 只读解码器
--
-- Scope: 40 B header + 41 B segment table + `VALUE`/`STRTAB`; every other segment is
-- skipped by its `len`. `Sml.ambr_load_typed` additionally reads `TYPED` (0x70) and
-- `SCHEMA` (0x71) and renders the typed variables (D45). Compressed/encrypted
-- VALUE/STRTAB is refused, not guessed.
-- ｜ 主路径只解 VALUE/STRTAB；`ambr_load_typed` 另解 TYPED/SCHEMA；压缩/加密的段明确报错。
--
-- Returns `value, err` (never throws). Note: a top-level `null` decodes to `nil, nil`,
-- so always check the second return. `f64` needs LuaJIT's `ffi`; without it a Float node
-- fails with a clear message instead of a wrong value.
-- ｜ 返回 `value, err` 不抛错；顶层 null 是 `nil, nil`；f64 依赖 LuaJIT 的 ffi。
-- ===========================================================================
local _ambr_ffi = nil
do
  local ok, ffi = pcall(require, "ffi")
  if ok then _ambr_ffi = ffi end
end

local function _ambr_align(x, granule)
  return math.ceil(x / granule) * granule
end

-- Minimal byte reader over a Lua string (1-based positions). ｜ 最小字节读取器。
local function _ambr_reader(b)
  return { b = b, len = #b, pos = 1 }
end

local function _ambr_u8(r)
  if r.pos > r.len then return nil end
  local v = string.byte(r.b, r.pos)
  r.pos = r.pos + 1
  return v
end

local function _ambr_u32(r)
  if r.pos + 3 > r.len then return nil end
  local a, b, c, d = string.byte(r.b, r.pos, r.pos + 3)
  r.pos = r.pos + 4
  return a + b * 256 + c * 65536 + d * 16777216
end

local function _ambr_u64(r)
  local lo = _ambr_u32(r)
  if not lo then return nil end
  local hi = _ambr_u32(r)
  if not hi then return nil end
  return hi * 4294967296 + lo
end

-- uint64 varint + zigzag, exact on Lua 5.3+.
--
-- ⚠️ Both arithmetic tricks fail on i64 bounds:
--   * `v + (b % 128) * 2 ^ shift` — `^` always yields a float ⇒ precision dies above 2^53;
--   * `v + (b % 128) * mul` with `mul = mul * 128` — Lua's integer is **signed** and
--     multiplication wraps, so `mul` becomes mininteger at 2^63 and the sum is wrong.
-- The only correct form is bitwise (`|`, `<<`, logical `>>`), which is a **syntax error
-- on 5.1 / LuaJIT**. So the exact implementation is compiled from a string at load time;
-- if that fails we keep a float fallback that is exact only up to 2^53.
-- ｜ 位运算是唯一正确形式，但 5.1/LuaJIT 不认 —— 用字符串动态编译；失败则退回 float。
local _ambr_uint = nil
do
  local src = [[
    return {
      varint = function(u8, r)
        local v, shift = 0, 0
        for _ = 1, 10 do
          local byte = u8(r)
          if not byte then return nil end
          v = v | ((byte & 0x7f) << shift)
          if byte < 0x80 then return v end
          shift = shift + 7
        end
        return nil
      end,
      zigzag = function(z)
        local half = z >> 1
        if (z & 1) ~= 0 then return -half - 1 end
        return half
      end
    }
  ]]
  local chunk = (loadstring or load)(src)
  if chunk then _ambr_uint = chunk() end
end

local function _ambr_varint(r)
  if _ambr_uint then return _ambr_uint.varint(_ambr_u8, r) end

  -- float fallback (5.1 / LuaJIT): exact only up to 2^53.
  local v, mul = 0, 1
  for _ = 1, 10 do
    local byte = _ambr_u8(r)
    if not byte then return nil end
    v = v + (byte % 128) * mul
    if byte < 128 then return v end
    mul = mul * 128
  end
  return nil
end

local function _ambr_zigzag(z)
  if _ambr_uint then return _ambr_uint.zigzag(z) end
  local half = math.floor(z / 2)
  if z % 2 == 1 then return -half - 1 end
  return half
end

-- f64: `string.unpack` (Lua 5.3+) first — exact and no LuaJIT needed; fall back to
-- LuaJIT's `ffi`. `false` means "this runtime cannot read f64 exactly".
-- ｜ 优先 `string.unpack`（5.3+ 精确、不依赖 LuaJIT），否则用 ffi；false = 不支持。
local _ambr_unpack = string.unpack

local function _ambr_f64(r)
  if r.pos + 7 > r.len then return nil end
  local raw = string.sub(r.b, r.pos, r.pos + 7)
  r.pos = r.pos + 8
  if _ambr_unpack then
    local d = _ambr_unpack("<d", raw)
    return d
  end
  if not _ambr_ffi then return false end
  local d = _ambr_ffi.new("double[1]")
  _ambr_ffi.copy(d, raw, 8)
  return d[0]
end

-- Decode one node. `box.err` carries the first failure out. ｜ 解一个节点，错误写进 box.err。
local function _ambr_node(r, strtab, depth, box)
  if depth > 128 then box.err = "嵌套超过上限"; return nil end
  local tag = _ambr_u8(r)
  local _flags = _ambr_u8(r)
  local sub = _ambr_u32(r)
  if not tag or not _flags or not sub then box.err = "节点头越界"; return nil end
  local payload = r.pos
  local value

  if tag == 0 then
    value = nil
  elseif tag == 1 then
    value = false
  elseif tag == 2 then
    value = true
  elseif tag == 3 then
    local z = _ambr_varint(r)
    if not z then box.err = "整数截断"; return nil end
    value = _ambr_zigzag(z)
  elseif tag == 4 then
    local d = _ambr_f64(r)
    if d == false then box.err = "解 f64 需要 LuaJIT 的 ffi"; return nil end
    if d == nil then box.err = "浮点截断"; return nil end
    value = d
  elseif tag == 5 then
    local id = _ambr_varint(r)
    if not id or not strtab[id + 1] then box.err = "字符串 id 越界"; return nil end
    value = strtab[id + 1]
  elseif tag == 6 then
    local count = _ambr_varint(r)
    if not count then box.err = "数组截断"; return nil end
    if count > 1000000 then box.err = "数组元素数超过上限"; return nil end
    local arr = {}
    for i = 1, count do
      local item = _ambr_node(r, strtab, depth + 1, box)
      if box.err then return nil end
      arr[i] = item
    end
    value = arr
  elseif tag == 7 then
    local count = _ambr_varint(r)
    if not count then box.err = "对象截断"; return nil end
    if count > 1000000 then box.err = "对象字段数超过上限"; return nil end
    local obj = {}
    for _ = 1, count do
      local key_id = _ambr_varint(r)
      if not key_id or not strtab[key_id + 1] then box.err = "键 id 越界"; return nil end
      local key = strtab[key_id + 1]
      if obj[key] ~= nil then box.err = "对象里出现重复键"; return nil end
      local child = _ambr_node(r, strtab, depth + 1, box)
      if box.err then return nil end
      obj[key] = child
    end
    value = obj
  else
    box.err = "未定义的节点 tag"
    return nil
  end

  if (r.pos - payload) ~= sub then
    box.err = "subtree_len 与实际消费不符"
    return nil
  end
  return value
end

-- Walk the container and return the segment bodies we care about.
-- 走一遍容器，返回关心的段体。
-- 摘要算法分派（§20）：可用时按 manifest 的 `hash_id` 验段摘要，否则**明确跳过**。
-- ｜ Digest dispatch: verify with the algorithm named by `hash_id`, or skip explicitly.
local _ambr_ok_hash, _ambr_hash = pcall(require, "ambr_hash")
if _ambr_ok_hash then
  local ok_pack, _ambr_pack = pcall(require, "ambr_pack")
  if ok_pack and _ambr_pack.sha256 then _ambr_hash.set_sha256(_ambr_pack.sha256) end
end

local function _ambr_hash_by_id(hash_id)
  if not _ambr_ok_hash then return nil end
  return _ambr_hash.by_id(hash_id)
end

-- 从 MANIFEST(0x04) 段体读 `hash_id`；段体是自包含 canonical 编码。
-- ｜ Read `hash_id` from the self-contained canonical manifest body.
local function _ambr_manifest_hash_id(body)
  local r = _ambr_reader(body)
  local count = _ambr_varint(r)
  if not count or count > #body then return nil end
  local strtab = {}
  for i = 1, count do
    local n = _ambr_varint(r)
    if not n or r.pos + n - 1 > r.len then return nil end
    strtab[i] = string.sub(r.b, r.pos, r.pos + n - 1)
    r.pos = r.pos + n
  end
  local box = {}
  local tree = _ambr_node(r, strtab, 0, box)
  if box.err or type(tree) ~= "table" then return nil end
  local raw = tree["hash_id"]
  if raw == nil then return 0x30 end
  if type(raw) == "number" then
    if raw < 0 or raw > 255 then return nil end
    return math.floor(raw)
  end
  if type(raw) == "table" then return 0x3E end
  return nil
end

local function _ambr_walk(bytes)
  if type(bytes) ~= "string" or #bytes < 40 then
    return nil, "AMBR: 文件短于 40 B 头"
  end
  if string.sub(bytes, 1, 4) ~= "AMBR" then
    return nil, "AMBR: 不是 .ambr 文件（magic 不是 AMBR）"
  end
  local fmt = string.byte(bytes, 7)
  local hdr_len = string.byte(bytes, 8)
  local hr = _ambr_reader(string.sub(bytes, 1, 40))
  hr.pos = 9
  local table_off = _ambr_u64(hr)
  if not table_off then return nil, "AMBR: 头被截断" end
  hr.pos = 17
  local count = _ambr_u32(hr)
  if not count then return nil, "AMBR: 头被截断" end
  local flags = string.byte(bytes, 21) + string.byte(bytes, 22) * 256
  if fmt ~= 0 then return nil, "AMBR: 不支持的字节布局版本" end
  if hdr_len < 40 or table_off < hdr_len then
    return nil, "AMBR: 头部长度或段表偏移非法"
  end

  local granule = (flags % 2 == 1) and 4096 or 8
  local body_at = _ambr_align(table_off + count * 41, granule)
  local p = {}

  -- 引导顺序：先找 MANIFEST 取 hash_id，再用它验其余段（连 manifest 自己一起）。
  local hash_id = 0x30
  do
    local scan = body_at
    for i = 0, count - 1 do
      local o = table_off + i * 41 + 1
      if o + 40 > #bytes then break end
      local sid = string.byte(bytes, o)
      local scomp = string.byte(bytes, o + 1)
      local senc = string.byte(bytes, o + 2)
      local slen = string.byte(bytes, o + 5) + string.byte(bytes, o + 6) * 256 +
                   string.byte(bytes, o + 7) * 65536 + string.byte(bytes, o + 8) * 16777216
      if scan + slen > #bytes then break end
      if sid == 4 and scomp == 0 and senc == 0 then
        local found = _ambr_manifest_hash_id(string.sub(bytes, scan + 1, scan + slen))
        if found then hash_id = found end
        break
      end
      scan = _ambr_align(scan + slen, granule)
    end
  end
  local digest_fn = _ambr_hash_by_id(hash_id)
  p.hash_id = hash_id
  p.digest_skipped = (digest_fn == nil)

  for i = 0, count - 1 do
    local o = table_off + i * 41 + 1 -- 1-based
    if o + 40 > #bytes then return nil, "AMBR: 段表越界" end
    local id = string.byte(bytes, o)
    local comp = string.byte(bytes, o + 1)
    local enc = string.byte(bytes, o + 2)
    local len = string.byte(bytes, o + 5) + string.byte(bytes, o + 6) * 256 +
                string.byte(bytes, o + 7) * 65536 + string.byte(bytes, o + 8) * 16777216
    if body_at + len > #bytes then return nil, "AMBR: 段体长度越界" end
    if id == 1 or id == 2 then
      if comp ~= 0 or enc ~= 0 then
        return nil, "AMBR: VALUE/STRTAB 压缩或加密过，本解码器不解"
      end
      if digest_fn then
        local got = digest_fn(string.sub(bytes, body_at + 1, body_at + len))
        if got ~= string.sub(bytes, o + 9, o + 40) then
          return nil, "AMBR: 段摘要不符（段体被改动？）"
        end
      end
      if id == 1 then
        p.value = string.sub(bytes, body_at + 1, body_at + len)
      else
        p.strtab = string.sub(bytes, body_at + 1, body_at + len)
      end
    elseif id == 4 then
      if comp == 0 and enc == 0 and digest_fn then
        local got = digest_fn(string.sub(bytes, body_at + 1, body_at + len))
        if got ~= string.sub(bytes, o + 9, o + 40) then
          return nil, "AMBR: 段摘要不符（段体被改动？）"
        end
      end
    elseif id == 0x70 or id == 0x71 then
      if comp ~= 0 or enc ~= 0 then
        if id == 0x70 then p.typed_opaque = true else p.schema_opaque = true end
      elseif id == 0x70 then
        if digest_fn then
          local got = digest_fn(string.sub(bytes, body_at + 1, body_at + len))
          if got ~= string.sub(bytes, o + 9, o + 40) then
            return nil, "AMBR: 段摘要不符（段体被改动？）"
          end
        end
        p.typed = string.sub(bytes, body_at + 1, body_at + len)
      else
        if digest_fn then
          local got = digest_fn(string.sub(bytes, body_at + 1, body_at + len))
          if got ~= string.sub(bytes, o + 9, o + 40) then
            return nil, "AMBR: 段摘要不符（段体被改动？）"
          end
        end
        p.schema = string.sub(bytes, body_at + 1, body_at + len)
      end
    end
    body_at = _ambr_align(body_at + len, granule)
  end
  return p
end

-- 返回 `value, err, info`：`info = { hash_id, digest_skipped }` 让调用方知道
-- **摘要是否真的验过**（预留号 / 多级元组时 `digest_skipped = true`）。
-- ｜ Returns `value, err, info` so callers can see whether digests were actually verified.
function Sml.ambr_load(bytes)
  local p, werr = _ambr_walk(bytes)
  if not p then return nil, werr end
  if not p.value then return nil, "AMBR: 找不到 VALUE 段" end

  local strtab = {}
  if p.strtab then
    local r = _ambr_reader(p.strtab)
    while r.pos <= r.len do
      local n = _ambr_varint(r)
      if not n or r.pos + n - 1 > r.len then return nil, "AMBR: STRTAB 解析失败" end
      strtab[#strtab + 1] = string.sub(r.b, r.pos, r.pos + n - 1)
      r.pos = r.pos + n
    end
  end

  local r = _ambr_reader(p.value)
  local box = {}
  local v = _ambr_node(r, strtab, 0, box)
  if box.err then return nil, "AMBR: " .. box.err end
  if r.pos ~= r.len + 1 then return nil, "AMBR: VALUE 段读完仍有剩余字节" end
  return v, nil, { hash_id = p.hash_id, digest_skipped = p.digest_skipped }
end

-- ===========================================================================
-- SCHEMA（0x71）+ TYPED（0x70）动态渲染（D45 / §25.8）
-- ===========================================================================

local _AMBR_PRIMS = {
  bool = true, u8 = true, u16 = true, u32 = true, u64 = true,
  i8 = true, i16 = true, i32 = true, i64 = true,
  f32 = true, f64 = true, str = true, bytes = true,
}

-- u64 的 type_id 按 16 位小写十六进制返回，避免 >2^53 时的数值精度问题。
local function _ambr_u64_hex(r)
  local lo = _ambr_u32(r)
  if not lo then return nil end
  local hi = _ambr_u32(r)
  if not hi then return nil end
  return string.format("%04x%04x%04x%04x",
    math.floor(hi / 65536), hi % 65536, math.floor(lo / 65536), lo % 65536)
end

local function _ambr_f32(r)
  if r.pos + 3 > r.len then return nil end
  local raw = string.sub(r.b, r.pos, r.pos + 3)
  r.pos = r.pos + 4
  if _ambr_unpack then return _ambr_unpack("<f", raw) end
  if not _ambr_ffi then return false end
  local f = _ambr_ffi.new("float[1]")
  _ambr_ffi.copy(f, raw, 4)
  return f[0]
end

local function _ambr_hex(s)
  return (s:gsub(".", function(c) return string.format("%02x", string.byte(c)) end))
end

local function _ambr_parse_ty(v, box)
  if type(v) == "string" then
    if _AMBR_PRIMS[v] then return { kind = v } end
    box.err = "SCHEMA 里有未知 ty"
    return nil
  end
  if type(v) ~= "table" then
    box.err = "SCHEMA 的 ty 必须是字符串或对象"
    return nil
  end
  if v.vec ~= nil then
    local inner = _ambr_parse_ty(v.vec, box)
    if not inner then return nil end
    return { kind = "vec", inner = inner }
  end
  if v.opt ~= nil then
    local inner = _ambr_parse_ty(v.opt, box)
    if not inner then return nil end
    return { kind = "opt", inner = inner }
  end
  if v.type ~= nil then
    if type(v.type) ~= "string" or #v.type ~= 16 or not v.type:match("^[0-9a-f]+$") then
      box.err = "SCHEMA 的 type 引用非法"
      return nil
    end
    return { kind = "named", id = v.type }
  end
  box.err = "SCHEMA 的 ty 对象缺 vec/opt/type"
  return nil
end

local function _ambr_parse_schema(schema, box)
  if type(schema) ~= "table" then
    box.err = "SCHEMA 必须是对象"
    return nil
  end
  if schema.schema_version ~= 1 then
    box.err = "schema_version 只支持 1"
    return nil
  end
  if type(schema.types) ~= "table" then
    box.err = "SCHEMA 缺 types"
    return nil
  end
  local types = {}
  for _, tv in ipairs(schema.types) do
    if type(tv) ~= "table" then
      box.err = "SCHEMA 的 types[] 必须是对象"
      return nil
    end
    local id = tv.id
    if type(id) ~= "string" or #id ~= 16 or not id:match("^[0-9a-f]+$") then
      box.err = "SCHEMA 的 type id 非法"
      return nil
    end
    if types[id] then
      box.err = "SCHEMA 的 type id 重复"
      return nil
    end
    if tv.kind ~= nil and tv.kind ~= "struct" then
      box.err = "v1 只支持 kind: struct"
      return nil
    end
    if type(tv.fields) ~= "table" then
      box.err = "SCHEMA 的 type 缺 fields"
      return nil
    end
    local fields = {}
    local last = -1
    for _, f in ipairs(tv.fields) do
      if type(f) ~= "table" or type(f.id) ~= "number" or f.id <= last then
        box.err = "SCHEMA 的 fields 必须按 id 严格升序"
        return nil
      end
      last = f.id
      if type(f.name) ~= "string" then
        box.err = "SCHEMA 的 field 缺 name"
        return nil
      end
      local ty = _ambr_parse_ty(f.ty, box)
      if not ty then return nil end
      fields[#fields + 1] = { name = f.name, ty = ty }
    end
    types[id] = { name = tv.name, fields = fields }
  end
  return types
end

local _ambr_decode_typed
local function _ambr_decode_struct(r, td, types, depth, box)
  if depth > 128 then box.err = "TYPED 嵌套超过上限"; return nil end
  local o = {}
  for i = 1, #td.fields do
    local f = td.fields[i]
    local v = _ambr_decode_typed(r, f.ty, types, depth + 1, box)
    if box.err then return nil end
    o[f.name] = v
  end
  return o
end

_ambr_decode_typed = function(r, ty, types, depth, box)
  if depth > 128 then box.err = "TYPED 嵌套超过上限"; return nil end
  local k = ty.kind
  if k == "bool" then
    local z = _ambr_varint(r)
    if not z then box.err = "TYPED 载荷截断"; return nil end
    if z ~= 0 and z ~= 1 then box.err = "布尔的 tag 只能是 0/1"; return nil end
    return z == 1
  elseif k == "u8" or k == "u16" or k == "u32" then
    local max = (k == "u8") and 255 or ((k == "u16") and 65535 or 4294967295)
    local z = _ambr_varint(r)
    if not z then box.err = "TYPED 载荷截断"; return nil end
    if z > max then box.err = "整数超出目标类型范围"; return nil end
    return z
  elseif k == "u64" then
    local z = _ambr_varint(r)
    if not z then box.err = "TYPED 载荷截断"; return nil end
    return z
  elseif k == "i8" or k == "i16" or k == "i32" or k == "i64" then
    local z = _ambr_varint(r)
    if not z then box.err = "TYPED 载荷截断"; return nil end
    local n = _ambr_zigzag(z)
    local lim = (k == "i8") and 127 or ((k == "i16") and 32767 or
                ((k == "i32") and 2147483647 or 9223372036854775807))
    if n > lim or n < -lim - 1 then box.err = "整数超出目标类型范围"; return nil end
    return n
  elseif k == "f32" then
    local f = _ambr_f32(r)
    if f == false then box.err = "解 f32 需要 string.unpack 或 LuaJIT 的 ffi"; return nil end
    if f == nil then box.err = "TYPED 载荷截断"; return nil end
    return f
  elseif k == "f64" then
    local d = _ambr_f64(r)
    if d == false then box.err = "解 f64 需要 LuaJIT 的 ffi"; return nil end
    if d == nil then box.err = "TYPED 载荷截断"; return nil end
    return d
  elseif k == "str" then
    local n = _ambr_varint(r)
    if not n or r.pos + n - 1 > r.len then box.err = "字符串长度越界"; return nil end
    local s = string.sub(r.b, r.pos, r.pos + n - 1)
    r.pos = r.pos + n
    return s
  elseif k == "bytes" then
    local n = _ambr_varint(r)
    if not n or r.pos + n - 1 > r.len then box.err = "字节长度越界"; return nil end
    local s = string.sub(r.b, r.pos, r.pos + n - 1)
    r.pos = r.pos + n
    return _ambr_hex(s)
  elseif k == "vec" then
    local count = _ambr_varint(r)
    if not count or count > 1000000 then box.err = "数组元素数越界"; return nil end
    local a = {}
    for i = 1, count do
      local item = _ambr_decode_typed(r, ty.inner, types, depth + 1, box)
      if box.err then return nil end
      a[i] = item
    end
    return a
  elseif k == "opt" then
    local tag = _ambr_varint(r)
    if tag == 0 then return nil end
    if tag == 1 then return _ambr_decode_typed(r, ty.inner, types, depth + 1, box) end
    box.err = "Option 的 tag 只能是 0/1"
    return nil
  elseif k == "named" then
    local td = types[ty.id]
    if not td then box.err = "SCHEMA 里没有这个 type_id"; return nil end
    return _ambr_decode_struct(r, td, types, depth + 1, box)
  end
  box.err = "未知 ty"
  return nil
end

function Sml.ambr_load_typed(bytes)
  local p, werr = _ambr_walk(bytes)
  if not p then return nil, werr end
  if p.typed_opaque or p.schema_opaque then
    return nil, "AMBR: TYPED/SCHEMA 压缩或加密过，本解码器不解"
  end
  if not p.typed then return {} end
  if not p.schema then
    return nil, "AMBR: 没有 SCHEMA 段（0x71），无法按名渲染 TYPED"
  end

  local box = {}
  local sr = _ambr_reader(p.schema)
  local count = _ambr_varint(sr)
  if not count or count > 1000000 then return nil, "AMBR: L0 字符串个数非法" end
  local sst = {}
  for i = 1, count do
    local n = _ambr_varint(sr)
    if not n or sr.pos + n - 1 > sr.len then return nil, "AMBR: L0 字符串长度越界" end
    sst[i] = string.sub(sr.b, sr.pos, sr.pos + n - 1)
    sr.pos = sr.pos + n
  end
  local schema = _ambr_node(sr, sst, 0, box)
  if box.err then return nil, "AMBR: " .. box.err end
  if sr.pos ~= sr.len + 1 then return nil, "AMBR: SCHEMA 段读完仍有剩余字节" end

  local types = _ambr_parse_schema(schema, box)
  if not types then return nil, "AMBR: " .. box.err end

  local tr = _ambr_reader(p.typed)
  local n = _ambr_varint(tr)
  if not n or n > 1000000 then return nil, "AMBR: TYPED 条目数非法" end
  local ents = {}
  for i = 1, n do
    local id = _ambr_varint(tr)
    local type_id = _ambr_u64_hex(tr)
    local off = _ambr_u32(tr)
    local len = _ambr_u32(tr)
    if not id or id == 0 or not type_id or not off or not len then
      return nil, "AMBR: TYPED 目录被截断"
    end
    ents[i] = { id = id, type_id = type_id, off = off, len = len }
  end
  local base = tr.pos

  local out = {}
  for i = 1, #ents do
    local e = ents[i]
    local td = types[e.type_id]
    if not td then return nil, "AMBR: SCHEMA 里没有这个 type_id" end
    local start = base + e.off
    if start + e.len - 1 > #p.typed then return nil, "AMBR: TYPED 载荷越界" end
    local er = _ambr_reader(string.sub(p.typed, start, start + e.len - 1))
    local val = _ambr_decode_struct(er, td, types, 0, box)
    if box.err then return nil, "AMBR: " .. box.err end
    if er.pos ~= er.len + 1 then return nil, "AMBR: TYPED 载荷解完仍有剩余字节" end
    out[i] = { id = e.id, name = td.name, value = val }
  end
  return out
end

-- 同 `Sml.load`，额外交出诊断列表（`W-PARSE-001` 等）。
-- 诊断**不改变返回值**，只提示「可能不是你想写的」。
-- Same as `Sml.load`, plus a diagnostics list; the value is untouched.
function Sml.parse_with_warnings(text, base)
  _WARNINGS = {}
  local v, err = Sml.load(text, base)
  local w = _WARNINGS
  _WARNINGS = nil
  return v, err, w
end

-- 同 `Sml.parse_with_warnings`，外加宿主注入的内置契约表，并交出弱绑定旁路表。
-- 内置表形状（与 `docs/swsml/spec/weakbind.md` §6.2 的字段同义）：
--   { tls = { fields = {
--       host = { type = "str", required = true },
--       port = { type = "int", min = 1, max = 65535 },
--       mode = { type = "enum", values = { "strict", "loose" } } } } }
-- 软校验**只读**：不填默认值、不删改键，值树逐字节不变。
-- 返回 v, err, warnings, weak_binds（后两者恒为表，空表即「没有」）。
-- Same as parse_with_warnings plus a host-injected builtin table; also returns
-- the weak-binding side table. The soft check never mutates the value.
function Sml.parse_with_builtins(text, builtins, base)
  _WARNINGS = {}
  _WEAK_BINDS = {}
  _BUILTIN = builtins
  local v, err = Sml.load(text, base)
  local w = _WARNINGS
  local wb = _WEAK_BINDS
  _WARNINGS = nil
  _WEAK_BINDS = nil
  _BUILTIN = nil
  return v, err, w, wb
end

return Sml
