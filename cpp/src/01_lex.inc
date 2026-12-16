

/* 内部特性位（与 c/sml_rs.h / Rust 第 20 位同值）；本实现不 include sml_rs.h。 */
#ifndef SML_F_QUOTES
#define SML_F_QUOTES (1u << 20)
#endif

// 引号族结构扫描：与 Rust `sml_lex::scan_string_at` 同判据；词法与 @feature 预扫共用。
struct StrScan {
    int kind;  // 0 double / 1 single / 2 tripleDouble / 3 tripleSingle
    size_t content, ce, end;
    bool closed, has_escapes, interpolates;
};

static StrScan scan_string_at_cpp(const std::string& text, size_t start) {
    char q = text[start];
    StrScan r{0, start + 1, start + 1, start + 1, false, true, true};
    bool triple = (start + 2 < text.size()) && text[start + 1] == q && text[start + 2] == q;
    r.kind = (q == '"') ? (triple ? 2 : 0) : (triple ? 3 : 1);
    r.content = start + (triple ? 3 : 1);
    r.has_escapes = (r.kind != 3);
    r.interpolates = (r.kind == 0 || r.kind == 2);
    size_t i = r.content;
    while (i < text.size()) {
        bool closes = triple
            ? (text[i] == q && i + 2 < text.size() && text[i + 1] == q && text[i + 2] == q)
            : (text[i] == q);
        if (closes) {
            r.ce = i;
            r.end = i + (triple ? 3 : 1);
            r.closed = true;
            return r;
        }
        if (r.has_escapes && text[i] == '\\' && i + 1 < text.size()) { i += 2; continue; }
        i++;
    }
    r.ce = r.end = text.size();
    r.closed = false;
    return r;
}

// 单引号串只认两个反斜杠转义与单引号转义；三单引号串原样。二者都不插值。
static std::string unescape_single_cpp(const std::string& raw) {
    std::string out;
    for (size_t i = 0; i < raw.size(); i++) {
        if (raw[i] == '\\' && i + 1 < raw.size() &&
            (raw[i + 1] == '\\' || raw[i + 1] == '\'')) {
            out.push_back(raw[i + 1]);
            i++;
        } else {
            out.push_back(raw[i]);
        }
    }
    return out;
}

static std::vector<Token> tokenize(const std::string& text, std::string* err, unsigned features = 0) {
    std::vector<Token> toks;
    size_t i = 0, n = text.size();
    size_t line = 1;
    while (i < n) {
        char c = text[i];
        char c2 = (i + 1 < n) ? text[i+1] : '\0';

        if (c == '\n') { line++; i++; continue; }
        if (is_space(c)) { i++; continue; }

        // comments
        if (c == '#') { while (i < n && text[i] != '\n') i++; continue; }
        if (c == '-' && c2 == '-') { while (i < n && text[i] != '\n') i++; continue; }
        if (c == '/' && c2 == '/') { while (i < n && text[i] != '\n') i++; continue; }
        if (c == '/' && c2 == '*') {
            i += 2;
            bool closed = false;
            while (i + 1 < n && !(text[i] == '*' && text[i+1] == '/')) {
                if (text[i] == '\n') line++;
                i++;
            }
            if (i + 1 < n) { i += 2; closed = true; }
            if (!closed) { if (err) *err = code_prefix(SML_E_LEX_002,
                             "sml: 未闭合的块注释 /* ... */（遇到文件结尾）"); return toks; }
            continue;
        }
        if (c == '_' && c2 == '*') {
            i += 2;
            bool closed = false;
            while (i + 1 < n && !(text[i] == '*' && text[i+1] == '_')) {
                if (text[i] == '\n') line++;
                i++;
            }
            if (i + 1 < n) { i += 2; closed = true; }
            if (!closed) { if (err) *err = code_prefix(SML_E_LEX_003,
                             "sml: 未闭合的块注释 _* ... *_（遇到文件结尾）"); return toks; }
            continue;
        }

        if (c == '$' && i + 1 < n && text[i + 1] == '{') {
            // `${var}` 整体作为一个 Word（`@for` 插值）：否则 `{` / `}` 会被当结构记号切开，
            // 键名位置也认不出 `${`（`${h}_port` 会散成 `${h`、`}`、`_port`）。
            // Keep `${var}` as one Word so it survives structural splitting.
            size_t close = text.find('}', i + 2);
            if (close != std::string::npos) {
                toks.emplace_back(Token::T::Word, text.substr(i, close - i + 1), line);
                i = close + 1;
                continue;
            }
        }
        // 引号族：结构扫描与 @feature 预扫共用 scan_string_at_cpp。
        if (c == '"' || (c == '\'' && (features & SML_F_QUOTES))) {
            StrScan sc = scan_string_at_cpp(text, i);
            std::string raw = text.substr(sc.content, sc.ce - sc.content);
            bool plain = (sc.kind == 1 || sc.kind == 3);
            std::string val;
            if (sc.kind == 1) {
                val = unescape_single_cpp(raw);
            } else if (sc.kind == 3) {
                val = raw;
            } else {
                size_t j = sc.content;
                while (j < sc.ce) {
                    char cc = text[j];
                    if (cc == '"') { val.push_back(cc); j++; continue; }
                    if (cc != '\\') { val.push_back(cc); if (cc == '\n') line++; j++; continue; }
                    if (j + 1 >= sc.ce) {
                        if (err) *err = code_prefix(SML_E_LEX_006,
                            "sml: 字符串中的转义符后遇到文件结束");
                        return toks;
                    }
                    char e = text[j + 1];
                    if (e == 'n') val.push_back('\n');
                    else if (e == 't') val.push_back('\t');
                    else if (e == 'r') val.push_back('\r');
                    else if (e == '0') val.push_back('\0');
                    else if (e == '\\') val.push_back('\\');
                    else if (e == '"') val.push_back('"');
                    else if (e == 'u') {
                        val.push_back('\\'); val.push_back('u');
                        j += 2;
                        while (j < sc.ce && text[j] != '"') {
                            char h = text[j];
                            if (h == '}' || is_xdigit_((unsigned char)h) ||
                                (h >= 'A' && h <= 'F') || (h >= 'a' && h <= 'f')) {
                                val.push_back(h); j++;
                            } else break;
                        }
                        continue;
                    } else {
                        if (err) *err = code_prefix(SML_E_LEX_004,
                            std::string("sml: 字符串含未知转义符 \\") + e +
                            "（仅支持 \\n \\t \\r \\0 \\\" \\\\ \\uXXXX）");
                        return toks;
                    }
                    j += 2;
                }
            }
            if (!sc.closed) {
                if (sc.interpolates && !raw.empty() && raw.back() == '\\') {
                    if (err) *err = code_prefix(SML_E_LEX_006,
                        "sml: 字符串中的转义符后遇到文件结束");
                } else if (err) {
                    *err = code_prefix(SML_E_LEX_001, "sml: unterminated quoted string");
                }
                return toks;
            }
            toks.emplace_back(Token::T::Word,
                plain ? (std::string(1, '\1') + val) : ("\"" + val + "\""), line);
            i = sc.end;
            continue;
        }
        switch (c) {
            case '{': toks.emplace_back(Token::T::LBrace, "{", line); i++; continue;
            case '}': toks.emplace_back(Token::T::RBrace, "}", line); i++; continue;
            case '[': toks.emplace_back(Token::T::LBracket, "[", line); i++; continue;
            case ']': toks.emplace_back(Token::T::RBracket, "]", line); i++; continue;
            case ',': toks.emplace_back(Token::T::Comma, ",", line); i++; continue;
            case ':': toks.emplace_back(Token::T::Colon, ":", line); i++; continue;
            case '@': {
                // 孤立 `@`：其后紧跟空白 / 行尾 ⇒ 没有指令名或片段名。
                // 与 Rust 的 `Tok::BareAt` 同判据（sml-lex/src/lib.rs 的 `'@'` 分支）。
                const char n2 = (i + 1 < n) ? text[i + 1] : '\0';
                const bool bare = (n2 == '\0' || n2 == ' ' || n2 == '\t' || n2 == '\n' || n2 == '\r');
                toks.emplace_back(bare ? Token::T::BareAt : Token::T::At, "@", line);
                i++; continue;
            }
            /* ⚠️ `$` **不再**切出独立 token：Rust 的词法器不把 `$` 当特殊字符，
               `$env.NAME` 整个是一个**裸词**（`coerce_word` 里早有 `$env.` 分支，
               见 sml-lex/src/lib.rs 的 coerce_word 与 "$env 内联" 的既有注释）。
               改前这里发 Token::T::Dollar，于是值位置的 `k: $env.X` 被切成
               `$` + `env.X` 两个 token：值退化成 null，而 `env.X` 掉到**键位置变出一个新键**
               —— 实测 examples/secrets.sml 得到 `resendApiKey: null` 与凭空多出的
               `env.RESEND_API_KEY` 键（Rust 是 `resendApiKey: ""`）。
               删掉这一支后，下面的裸词循环会把 `$env.X` 整体读成一个词，与 Rust 同构。 */

            default: break;
        }

        // bare word: read until whitespace or structural char
        // Note: '@','$' handled above as separate tokens ONLY at word start;
        // inside a word they are ordinary characters.
        std::string buf;
        while (i < n) {
            char cc = text[i];
            if (is_space(cc)) break;
            if (cc == '{' || cc == '}' || cc == '[' || cc == ']' ||
                cc == ',' || cc == ':' || cc == '#') break;
            if (cc == '/' && i+1 < n && (text[i+1]=='/' || text[i+1]=='*')) break;
            if (cc == '-' && i+1 < n && text[i+1]=='-') break;
            if (cc == '_' && i+1 < n && text[i+1]=='*') break;
            // 引号族开启后 `'` 不再是裸词字符：`it's` 的落单撇号必须落到引号分支报 E-LEX-001。
            if (cc == '\'' && (features & SML_F_QUOTES)) break;
            buf.push_back(cc);
            i++;
        }
        if (!buf.empty()) toks.emplace_back(Token::T::Word, buf, line);
    }
    return toks;
}

// ===========================================================================
// coerce  (mirrors Rust coerce / coerce_word)
// ===========================================================================
static bool looks_like_int(const std::string& t) {
    if (t.empty()) return false;
    size_t s = 0;
    if (t[0]=='+'||t[0]=='-') s=1;
    if (s>=t.size()) return false;
    bool any=false;
    for (size_t k=s;k<t.size();k++){ if(!is_digit(t[k])) return false; any=true; }
    return any;
}
static bool looks_like_float(const std::string& t) {
    // matches Rust float regex
    // ^[+-]?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$
    std::string s = t;
    size_t i=0;
    if (!s.empty() && (s[0]=='+'||s[0]=='-')) i=1;
    if (i>=s.size()) return false;
    bool has_dot=false, has_digit=false, has_e=false;
    for (; i<s.size(); i++){
        char c=s[i];
        if (is_digit(c)) has_digit=true;
        else if (c=='.') { if(has_dot||has_e) return false; has_dot=true; }
        else if (c=='e'||c=='E') { if(!has_digit||has_e) return false; has_e=true; has_digit=false; }
        else if ((c=='+'||c=='-') && has_e && (i+1<s.size()) && is_digit(s[i+1])) { /* ok */ }
        else return false;
    }
    return has_digit && (has_dot || has_e);
}
