//! 真实执行的 Turso 表结构（`docs/amberice/spec/smldb.md` §5.3 的骨架）。
//!
//! BLOB 整存原文、不拆行；`path` 唯一；筛选标签走 `doc_tags`，`docs.tags` 只展示。
//! FTS5 暂不建表：D13 要求 `.ambr` 先提供 `extract_text()`，当前还没有。

/// `docs` 主表。
pub const DOCS_DDL: &str = "\
CREATE TABLE IF NOT EXISTS docs (
    id         INTEGER PRIMARY KEY,
    path       TEXT NOT NULL UNIQUE,
    title      TEXT NOT NULL,
    created    TEXT NOT NULL,
    modified   TEXT NOT NULL,
    tags       TEXT NOT NULL,
    content    TEXT NOT NULL,
    body       BLOB NOT NULL
)";

/// `doc_tags` 关联表。
pub const DOC_TAGS_DDL: &str = "\
CREATE TABLE IF NOT EXISTS doc_tags (
    doc_id INTEGER NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    tag    TEXT NOT NULL,
    PRIMARY KEY (doc_id, tag)
)";

/// 索引（时间倒序、标签反查）。
pub const INDEXES_DDL: &[&str] = &[
    "CREATE INDEX IF NOT EXISTS ix_created ON docs(created)",
    "CREATE INDEX IF NOT EXISTS ix_modified ON docs(modified)",
    "CREATE INDEX IF NOT EXISTS ix_tag ON doc_tags(tag)",
    "CREATE INDEX IF NOT EXISTS ix_tag_doc ON doc_tags(tag, doc_id)",
];

/// CRUD 语句集中在此，是**后端切换的唯一改动面**。
///
/// 当前方言 = Turso（`?` 占位符、`INTEGER PRIMARY KEY` 自增值）。
/// 将来接 PostgreSQL 时改这里的占位符（`$1`…）与类型词，并在 `Store::open` 旁
/// 加一个并列入口（如 `open_postgres`），**不改任何公开方法签名**：
/// `insert` / `get_by_path` / `find_by_tag` / `delete` 的语义与返回值与后端无关。
pub(crate) mod sql {
    pub const INSERT_DOC: &str = "\
INSERT INTO docs (path, title, created, modified, tags, content, body)
VALUES (?, ?, ?, ?, ?, '', ?)";

    pub const INSERT_TAG: &str = "INSERT INTO doc_tags (doc_id, tag) VALUES (?, ?)";

    pub const BODY_BY_PATH: &str = "SELECT body FROM docs WHERE path = ?";

    pub const BODY_BY_ID: &str = "SELECT body FROM docs WHERE id = ?";

    pub const META_BY_ID: &str =
        "SELECT path, title, created, modified, tags FROM docs WHERE id = ?";

    pub const LIST_META: &str =
        "SELECT path, title, created, modified, tags FROM docs ORDER BY path";

    pub const IDS_BY_TAG: &str = "\
SELECT d.id FROM docs d JOIN doc_tags t ON t.doc_id = d.id
WHERE t.tag = ? ORDER BY d.id";

    pub const DELETE_BY_ID: &str = "DELETE FROM docs WHERE id = ?";

    /// 开库时一次性执行（`PRAGMA` 是 Turso/SQLite 方言；换后端时替换为等价设置）。
    pub const OPEN_PRAGMA: &str = "PRAGMA foreign_keys = ON;";
}
