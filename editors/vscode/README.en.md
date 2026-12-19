# SML — VSCode Extension

Provides editing support for [SML](../../README.md) (SNOWARE Markup Language).

## Features

| Feature | Description |
|---|---|
| **Syntax highlighting** | keys, strings, numbers, bool/null, comments, directives, fragments, contract keywords, types, modifiers |
| **Diagnostics** | real-time parse with errors located to exact line/column (red squiggles + Problems panel) |
| **Completion** | directives, contract keywords, types, modifiers, literals, contract names, fragment names, in-document keys |
| **Hover** | ① hover `@contract` / `@is` / `loose` / `include` for explanations and examples; ② **hover a contract name to see the instance after the contract is applied** — defaults really filled in by the parser, not a copy of the declaration |
| **Go to definition** | `@is Server` → `@contract Server`; `&base` → `@base { }` (F12 / Ctrl+click / right-click "Go to Definition" — all three use the same provider) |
| **Hover on block names** | put the cursor on a block name (`primary {`, or the **block-level type annotation** `Server primary {`): shows the **path** (`database.primary`), the contract it applies, and the **structure after the contract filled in defaults**; blocks without a contract still show their structure. The annotation form needs `@feature enable typed-block` and is **implemented by all five ends** (`__type` / `__name` metadata matches cell by cell) |
| **Hover a field** | cursor on a field inside a contract declaration (`port: int default 5432 min 1 max 65535`), **or** on a key in the data area that belongs to a contract → type / enum / default / range / required-or-optional + the **trailing `#` description** + the current value (saying whether it was written explicitly or filled from the default) |
| **Go to definition** | `@is Server` → `@contract Server`; `&base` → `@base { }`; `Contract block {` → `@contract Contract`; **a data key → its field declaration in the contract** (F12 / Ctrl+click) |
| **include / import navigation** | cursor on the **path** in `include "conf.d/db.sml"` / `import "a.sml"`: **F12 jumps to the included file**; **hover** shows the resolved path (✓ found / ✗ not found) plus that file's **top-level keys**; **completion** lists the workspace `.sml` files (relative to the current document). **Namespaces** (`as db`): hover the **alias** to see **which keys that namespace actually holds** (a real parse, not a copy of the included file's top-level keys) and F12 to jump to the included file; hover a **reference** such as `db.host` to learn which file it comes from and **what kind of definition** it is (fragment / contract / key) — F12 jumps straight there |
| **Special colors** | select a word → right-click "应用特殊颜色" (apply special color): pick a color and it is written into the workspace **`HL-cfg.sml`** (travels with the repo, hand-editable). By default it applies **only to syntax units** (contract / fragment / type / key / directive) so comments and strings with the same text are not recolored; choose "按普通词着色" (`unit: text`) to color every occurrence. **Namespace prefixes are recognised too**: references like `@is ui.base.Service`, `ui.base.net.region:` and `&ui.base.base` are coloured as well (previously only definitions inside the included file were) |
| **Spotlight highlight** | select a word → right-click "SML: 特别高亮选中词（当前工作区）": lights up **every occurrence in the workspace** (status bar shows N matches / M files; click it or re-run on the same word to clear) |
| **Formatting** | reformat per SML spec (parse → serialize); no change if parse fails |
| **Current standard** | Editions (`50 "camelia" dev` / codename / `v1`–`v4`), all 20 features (including namespaced `type.featag` / `lex.ident` / `type.weak`), featag (`!name` / `name[value]` / `-> target` / `from-featag`), the weak\* family and `.smlex` profiles: highlighting, completion, hover, profile discovery and `hints` word lists. See the boundary below |
| **SMLite (`.smlite`)** | A separate pure-data language mode: its own highlighting, diagnostics and basic completion; no SML contracts / directives / document features. See below |
| **SMLite block-tree view (blockly)** | A read-only tree of blocks, open only for `.smlite`: drill down level by level, two horizontal modes, view forks, editor-cache-level persistence, double-click to jump to source, SVG / PNG export. See below |

## SMLite (`.smlite`) support

`.smlite` is a **language mode independent of SML** (`languageId = smlite`) matching the
Rust `smlite` crate (the pure-data subset). It does not reuse `js/sml.mjs`, nor the SML
providers / diagnostic collection / commands — the two languages do not interfere.

- **Supported**: implicit top-level objects (`key: value`, top-level `key { ... }`), explicit
  `{ }`, arrays, bare words, quoted strings (`\\ " \n \t \r \0 \uXXXX`), `#` line comments,
  optional commas; `true` / `false` / `null`, exact i64 integers, floats; depth limit 128.
- **Editor features**: a dedicated TextMate grammar (comments / strings / numbers / keywords /
  keys / bare words / punctuation), a separate diagnostic collection (`smlite.diagnostics.enabled`,
  on by default), and basic completion (`true` / `false` / `null` + keys already in the document
  + simple `key:` / `{ }` / `[ ]` snippets).
- **Differences from SML**: no `@` directives, contracts, fragments, `include`, featag, weak
  declarations or `.smlex` document features; duplicate keys are **last-wins at the first
  position** (SML promotes them to an array); explicit `{ }` requires `key: value` — only a
  top-level implicit object allows `key { ... }` without a colon.
- **Known limits**: no hover, go-to-definition, formatting, special colors or self-check;
  diagnostics report only the first error, with a stable `kind` and byte position; line/column
  is converted from the UTF-8 byte offset to VS Code's UTF-16 columns, so documents with
  Chinese / emoji match Rust's `ParseError::pos` semantics.
- **Cross-check**: `rust/smlite/tests/fixtures/smlite-cases.json` (41 cases) is read by both the
  Rust integration test and `scripts/_verify_smlite.mjs`, comparing value, error `kind`, byte
  position and line/column case by case.

## SMLite block-tree view (blockly)

A read-only tree of blocks, open only for `.smlite`. Right-click "SMLite: Open Block Tree View" (`editorLangId == smlite`) or use the same command from the Command Palette; on a non-smlite document it only shows a hint and creates no panel.

- **Document binding**: opening binds the current `.smlite` document; switching the active editor does **not** change the document. Re-running the command on the same document reveals the existing panel; different documents get separate panels.
- **Layout and interaction**: column 0 holds the root object's direct children; column n shows only the direct children of the item selected in column n-1. Column widths are `180 × 0.8^n` px with a 10 px gap, and blocks fill the column height by strict equal division. Single-click selects: the chosen block is highlighted, the other blocks in the same column are dimmed (state only, nodes are never removed), and deeper columns are cleared. Double-click jumps to the source position (object keys jump to the key start; array elements and the root jump to the value start). Items with no children create no further column.
- **Two modes**: `LrScroll` (default) keeps fixed sizes and scrolls horizontally when content overflows; `FullScreen` scales the whole tree to exactly fit the panel width (`k = panelWidth / contentWidth`, with the base layout height set to `panelHeight / k` before applying `scale(k)`), with **no minimum-width fallback**.
- **View fork**: copies the current view state into a new tab; the new view continues independently while the original stays unchanged.
- **Persistence**: per-view state is saved in the Webview via `getState` / `setState` for the session; across VS Code restarts it is rebuilt by `registerWebviewPanelSerializer` plus `onWebviewPanel:smlite.blockly`. **State is discarded when the panel is closed**; there are no conversational checkpoints or history.
- **Export**: the "Export SVG" and "Export PNG" toolbar buttons export only the current active tab's tree, at a fixed **2×** with no prompt. The SVG contains only `<defs>` and the tree `<g>`, with inline styles and system font fallback; it keeps `data-path` / `data-depth` and excludes the toolbar, tabs and status bar. PNG is produced via canvas and guarded by an 8192 px limit. Both buttons are disabled when there is no tree.
- **Coverage**: only the smlite pure-data tree. A scalar root becomes a single root block (`path=[]`, no child columns); an empty object or array draws no blocks. A parse failure clears the tree and reports `kind` plus the byte offset; the tree re-renders automatically once the document is valid again.

Known limitations: read-only; smlite only; deep columns may become extremely narrow with no minimum-width fallback; PNG is capped at 8192 px; a parse failure clears the tree; if the bound document was deleted, the serializer only reports an error inside the view; no conversational checkpoints or history.

## Scope of the current-standard support

The extension **only offers editing hints**; it does not decide what the parser accepts:

| Syntax | Editor side | Parser side |
|---|---|---|
| `@version 50 "camelia" dev` / `"camelia"` / `v1`–`v4` | highlighting + completion + hover (Dev items carry a warning) | `v1`–`v4` are usable; `50 "camelia"` is still `Dev` and its feature set **is not enabled yet** — all five ends report `E-FEATURE-004` |
| `@feature enable type.featag` / `lex.ident` / `type.weak`, plus the 17 flat legacy names | full completion, checked item-by-item against `rust/sml-feature/src/lib.rs::FEATURES` | 20 feature bits; every new bit is opt-in |
| `@weakbind` / `@weakdata` / `@weakdoc` | highlighting + completion + hover + excluded from fragment names | All five ends; needs `@feature enable type.weak` |
| `@requires` | highlighting + completion + hover | All five ends, same code and meaning: a listed feature is off ⇒ `E-CONTRACT-018`; once on, the contract applies as usual |
| featag `!name` / `name[value]` / `-> target` / `from-featag` / `__featags` | highlighting + declared-name completion + modifier | All five ends (S2–S8: region / declaration / use-site validation / targets / `from-featag` / `!any`); needs `type.featag` |
| `.smlex` profiles (`.smlex/profiles/*.smlex`) | file association + top-level field completion + three-namespace discovery + `hints` candidates + `@weakdoc` hover | Tool side (`--lint` / `--resolve-profiles`); the library is not involved |

**Do not put 5.0 in a real document**: `@version 50 "camelia" dev` is the standard's
development-phase spelling, but the 5.0 feature set is not enabled yet — all five ends report
`E-FEATURE-004` ("edition still in development, not enabled").
The `50` / `"camelia"` completion items exist only to register the syntax; their detail and hover
text say they will error, and the default `@version` snippet offers `v1`–`v4` only.

**Profiles are never attached automatically**: an `applies_to` hit is only a hint, and `hints`
apply solely to documents with an explicit `@weakdoc` (`docs/swsml/spec/smlex.md` §3.1).
`checks` / `emit` belong to the tool side and are not interpreted here.

**The syntax surface is aligned across all five ends**: featag (S2–S8), the weak\* family,
`typed-block` / `block-name`, `@when` / `@for`, contract mixins and bare blocks in array position
are all implemented everywhere — see `docs/swsml/ref/grammar-divergences.md` for the per-item
measurements. The one thing you cannot copy across is the `正则:` (regex) escape hatch in `@type`:
only Rust carries that restricted regex engine, and the other four **reject it loudly**
(`E-CONTRACT-013`) instead of silently matching nothing.

## What the colour marking is for (writing DSLs / doing analysis)

"Special colors" is not cosmetic — it turns **syntactic roles into a visible convention**.
Groups in `HL-cfg.sml` can be scoped with `unit`, so colouring is decided by **syntactic position**
rather than by literal text match:

```sml
contracts { words: [ Service Endpoint ]  color: "#4ec9b0"  unit: contract }
fragments { words: [ net timeout_policy ] color: "#c586c0"  unit: fragment }
keys      { words: [ host port ratio ]   color: "#9cdcfe"  unit: key }
sensitive { words: [ public internal secret ] color: "#ff9f43" bold: true }  # no unit ⇒ plain word match
```

Why this beats keyword highlighting: a TextMate grammar can only colour by **lexical** shape —
`Service` looks identical in `@contract Service {` and in `value: Service`. `unit` keys off the
**syntactic slot**, so:

- when you write a **DSL** (using SML as your own rules/config language) you can tell
  **definitions** (`@contract` / `@frag`), **references** (`@is X` / `&x`) and **data**
  (`key: value`) apart at a glance — no need to parse someone else's dialect file first;
- for **analysis / review** it turns "the words you care about" into a review view: colour contract
  field names to see which contract governs a block, colour fragment names to see where
  dependencies come from, colour sensitive/risk terms and cross-check them with the spotlight
  highlight (one is static, the other is temporary and follows the word you select);
- **namespace prefixes count**: references introduced through `as ns`
  (`@is ui.base.Service`, `ui.base.net.region:`, `&ui.base.base`) are coloured too — otherwise the
  marking would silently stop working as soon as a document is split into modules.

`HL-cfg.sml` lives in the workspace and can be committed, so the **visual convention travels with
the repository** — colleagues and CI see the same colours (the extension only reads the file).

## Install (from source)

The extension is not on the Marketplace; build and install locally. Use **npx**
to call `vsce` without a global install:

```bash
cd editors/vscode

npm run package          # sync parser + package (recommended; equivalent to the two steps below)
# or manually:
#   python scripts/sync-parser.py
#   npx --yes @vscode/vsce package

code --install-extension sml-lang-0.4.3.vsix
```

One command to package and install (overwrites the old version):

```bash
npm run install-local
```

Or install manually: VSCode → `Extensions` → `...` → `Install from VSIX`, and
select the generated `.vsix`.

> **This `.vsix` is VS Code only**: VSIX is a VS Code-specific package format — **Zed
> cannot install it** (Zed uses `extension.toml` + a Tree-sitter grammar, i.e. a
> different stack, kept under `editors/zed/`). Zed users: see the
> [Zed extension README](../zed/README.md).

> **Why `npm run package` and not just `vsce package`**:
> Before packaging, `scripts/sync-parser.py` copies the repo's `js/sml.mjs`
> into `src/vendor/`. The VSIX only contains files inside the extension
> directory; if the bridge imported the out-of-tree `../../../js/sml.mjs`
> directly, that module **would not be bundled**, and the extension would fail
> on other machines because the module is missing.

For development without packaging: open `editors/vscode` in VSCode and press `F5`
to launch the extension host for debugging — `.vscode/launch.json` already has the
`extensionHost` configuration (plus a "disable other extensions" variant for hunting
conflicts). Opening the **repository root** works too: the root `.vscode/launch.json`
points at `editors/vscode`, so `F5` launches the same extension.

## Why not LSP

SML has a small grammar and a zero-dependency parser (`js/sml.mjs`) that can be
imported directly, so in-process calls are lighter — no install, no port
coordination. The cost is being limited to VSCode.

If other editors need support later, wrap `src/sml-parse.mjs` in an LSP server
and reuse it; the extension's core logic needs no rewrite (see
[TODO.md](../../TODO.md)).

## Spotlight highlight (temporary searchlight)

Put the cursor on a word (or select text **within one line**) → right-click →
"**SML: 特别高亮选中词（当前工作区）**":

- Every occurrence of that word **across the workspace** is highlighted; the scope comes from
  `sml.specialHighlight.include` (default `**/*.sml`, honouring `files.exclude`).
- The status bar shows `N matches / M files`; hitting a cap is reported as **truncated**.
  Clear it by **clicking the status bar**, **re-running the command on the same word**, or
  right-click → "SML: 清除特别高亮" (shown only while a highlight is active).
- Editing a highlighted file re-scans **that file only** (fast) — never the whole workspace.

⚠️ Deliberate: ① **literal** matching (selecting `(`, `*`, `[` searches for those characters,
not a regex); ② **no semantic filtering** — matches inside comments/strings light up too
(predictability is the point); ③ only **visible editors** can be decorated, so other files count
towards the totals and get painted from the cache when opened.

> Not to be confused with the `HL-cfg.sml` mechanism (`sml.reloadHighlight` /
> `sml.setHighlightMode`), which is **static** keyword colouring; the spotlight is **temporary**.

## Known limitations

- ~~**Contract validation does not run**~~: this note is **outdated** (corrected
  2026-09-18). The JS implementation **does support** contracts (`@contract` /
  `@is` / default fill-in / strict vs `loose` / `[T]` array types), so semantic
  errors such as type mismatch, enum out-of-range and undeclared fields are
  reported together with syntax errors. The historic gap was that the `[T]`
  shorthand was unimplemented (writing `tags: [str] optional` per the docs used to
  produce a false error); fixed — see [CHANGELOG](../../CHANGELOG.md).
- The diagnostic text is the parser's own message (no code suffix in the editor):
  look up the condition on [/errors/](https://sml.swebase.cn/errors/) by keyword, or
  use `parseSafe()` in your own tooling, which does return a stable `code`.
- On parse failure only the **first** error is reported (the parser stops at the
  first error); fix it and re-trigger to see later errors.
- Completion is based on text scanning (regex), not full semantic analysis.
- "Hover shows the expanded contract result" covers **top-level** annotated blocks only; when no
  instance can be found the hover says so explicitly ("no expandable instance found") and shows the
  declaration alone — it never guesses.
  ⚠️ **Precondition (the usual reason people think it is broken)**: the expansion half requires the
  **whole document** to validate (syntax **and** contracts — `contractInstance` calls
  `parseSafe(text)` internally). If the document has *any* error, the hover shows the declaration
  only, plus the "no expandable instance found" note. **Check the Problems panel first.**
  ⚠️ Also mind the syntax: put `@is` **inside** the block (on the line after `web {`).
  Writing `web @is Server { }` is **not valid SML** (Rust: `E-PARSE-012`; JS: "stray closing brace").
- "Go to definition" also only resolves **same-name definitions** (document-level names) — no scope
  analysis.
- ⚠️ **The parser warnings added this round do not show up in the editor**: editor diagnostics go
  through `parseSafe` in `js/sml.mjs`, not the Rust library, so `W-PARSE-001` (duplicate key promoted
  to an array — no value lost) and `W-PARSE-002` (fragment expansion overwrites a parent key — the
  parent value is lost) from the Rust `parse_with_warnings` API are **not surfaced here this round**.
  For line-numbered results use `smltools --lint` (prints `path:line: level: message [code]`).

## File structure

```
editors/vscode/
├── package.json                      # extension manifest (language/grammar/config contributions)
├── language-configuration.json       # SML comments, brackets, indentation, folding
├── language-configuration.smlite.json # SMLite config (# comment and {} / [] only)
├── syntaxes/
│   ├── sml.tmLanguage.json           # SML TextMate grammar (highlighting, declarative)
│   └── smlite.tmLanguage.json        # SMLite TextMate grammar
├── media/
│   ├── blockly-layout.mjs            # Pure block-tree layout / column derivation / export geometry
│   ├── blockly.js                    # Webview rendering and interaction (ESM)
│   └── blockly.html                  # Webview template (CSP nonce + text placeholders)
└── src/
    ├── extension.js                  # SML diagnostics / completion / hover / formatting + SMLite / blockly hookup
    ├── sml-parse.mjs                 # SML bridge layer: reuses ../../../js/sml.mjs
    ├── smlite.js                     # SMLite diagnostics / completion
    ├── smlite-parse.mjs              # SMLite JS port (aligned with rust/smlite/src/parse.rs)
    ├── blockly-core.mjs              # Block-tree view state machine (pure functions)
    └── blockly.js                    # Block-tree panel management / message routing / export writing
```

The bridge layer reuses the repo's JS implementation so the **extension and the
language implementation behave identically**: the position where the extension
reports an error is exactly where the parser really reports it.

## Internationalisation (i18n)

Runtime UI strings use VS Code's built-in localisation:

- **Chinese is the source language.** Every user-facing string is wrapped in `L(...)`:

  ```javascript
  const L = vscode.l10n && typeof vscode.l10n.t === "function"
    ? vscode.l10n.t.bind(vscode.l10n)
    : (message, ...args) => /* fallback: interpolate {0}/{1}… placeholders */;
  ```

  `vscode.l10n.t` auto-loads `./l10n/bundle.l10n.<locale>.json` for the active
  locale; when unavailable it falls back to the Chinese source text (so Chinese is
  always shown).

- **English translations** live in `l10n/bundle.l10n.en.json`: the key is the
  **runtime** Chinese string (with **real newlines**, not the `\n` literal in the
  source), the value is the English translation. Positional placeholders `{0}/{1}`
  match those in the source.

- **`vendor/sml.mjs` (the bundled generated parser) is out of translation scope** —
  its internal error messages stay as-is.

To add a language or change a string:

0. `package.json` must declare `"l10n": "./l10n"` at the top level — without it the
   extension host never loads the bundle, `vscode.l10n.t()` always returns the source
   string (Chinese on an English UI) and nothing reports an error. `.vscodeignore`
   must not exclude `l10n/` either.
1. Wrap any user-visible string in source with `L("中文")`; interpolate with
   `L("已切换为「{0}」", name)`.
2. Add a `key = translation` entry in the matching `l10n/bundle.l10n.<locale>.json`.
3. The key must **match the runtime string character-for-character** (a `\n` literal
   in the source becomes a real newline at runtime, so copying the source text as the
   key will not match — the #1 cause of missing translations). Verify with
   `node scripts/_check_l10n.mjs`; it should print `MISSING in bundle: 0` and
   `bundle keys not in source (unused): 0`.
