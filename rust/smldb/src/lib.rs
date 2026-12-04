// SPDX-License-Identifier: MulanPSL-2.0
//! smldb：文档 / 对象数据库层（T8，随 v5 开放；`publish = false`）。
//!
//! 当前后端 = **Turso**（`libsql` 嵌入式 core）；任意格式的文档字节进 `docs.body` BLOB，
//! 元数据与标签进索引表（表结构见 [`schema`]）。L1 = 路径即键、`Store` 当 `HashMap<path, Doc>`；
//! FTS / CSS 选择器 / Sidecar / CLI 未做。
//!
//! **后端可切换是设计约束**：[`Backend`] 是预留的切换接口，当前只有 [`TursoBackend`] 一个实现。
//! 将来接 PostgreSQL 时**加一个 `Backend` 实现 + `open_postgres` 入口**即可，
//! `Store` 的公开方法与调用方不变。不为未来后端写空实现或适配器层。
//! ⚠️ `Store` 现有 L1 API 是规范 §14.3 的草案实现，产品定位 / 选择器 / 加密仍未定。

pub mod schema;

use std::fmt;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use libsql::{params, Connection, Row};

use schema::{sql, DOC_TAGS_DDL, DOCS_DDL, INDEXES_DDL};

/// 文档 id（后端 rowid；接口层只当不透明整数）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct DocId(pub i64);

/// 文档元数据（不含 `path` —— 路径是键，不是属性）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Meta {
    /// 文档格式（`"swl"` / `"ambr"` / 其它；由路径扩展名推断，可显式覆盖）。
    pub format: String,
    /// 文档字节数。
    pub size: u64,
    /// 内容摘要（SHA-256），是内容寻址 / 去重 / 秒传的锚点。
    pub hash: [u8; 32],
    /// 标题（默认取路径最后一段）。
    pub title: String,
    /// 标签（入库前去重排序；筛选走 `doc_tags`）。
    pub tags: Vec<String>,
    /// RFC3339 UTC 时间戳；第一刀只存字符串，不解析时间语义。
    pub created: String,
    pub modified: String,
}

impl Meta {
    /// 按文档内容与路径生成一份默认元数据。
    pub fn for_doc(path: &str, doc: &Doc) -> Self {
        let mut m = Self::default();
        m.fill_defaults(path, doc);
        m
    }

    /// 只补空字段 / 零值，调用方显式给的元数据优先。
    fn fill_defaults(&mut self, path: &str, doc: &Doc) {
        if self.format.is_empty() {
            self.format = format_from_path(path);
        }
        if self.size == 0 {
            self.size = doc.bytes().len() as u64;
        }
        if self.hash == [0u8; 32] {
            self.hash = amberice::sha256::digest(doc.bytes());
        }
        if self.title.is_empty() {
            self.title = path.rsplit('/').next().unwrap_or(path).to_string();
        }
        if self.created.is_empty() {
            self.created = now_rfc3339();
        }
        if self.modified.is_empty() {
            self.modified = self.created.clone();
        }
    }
}

/// `list()` 结果：路径 + 元数据，**不含文档字节**。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub path: String,
    pub meta: Meta,
}

/// 文档 = 任意字节，不解释格式；格式放 [`Meta::format`]。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Doc {
    bytes: Vec<u8>,
}

impl Doc {
    /// 通用入口：任意字节，直接拥有。
    pub fn new(bytes: impl Into<Vec<u8>>) -> Self {
        Self { bytes: bytes.into() }
    }

    /// 便捷入口：校验 `.ambr` 容器后再构造。
    pub fn from_ambr(bytes: impl Into<Vec<u8>>) -> Result<Self> {
        let bytes = bytes.into();
        validate_ambr(&bytes)?;
        Ok(Self { bytes })
    }

    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }
}

/// 校验一段字节是可打开的 `.ambr` 容器。
pub fn validate_ambr(bytes: &[u8]) -> Result<()> {
    amberice::Store::open(bytes)
        .map(|_| ())
        .map_err(|e| Error::InvalidAmbr(e.to_string()))
}

/// 路径规则：非空、不以 `/` 首尾、按 `/` 分段、拒 `.` / `..` / 控制字符；Unicode 与空格可用。
pub fn validate_path(path: &str) -> Result<()> {
    if path.is_empty() {
        return Err(Error::BadInput("文档路径不可为空".into()));
    }
    if path.starts_with('/') || path.ends_with('/') {
        return Err(Error::BadInput(format!("路径不能以 / 开头或结尾：{path:?}")));
    }
    for seg in path.split('/') {
        if seg.is_empty() {
            return Err(Error::BadInput(format!("路径含空段：{path:?}")));
        }
        if seg == "." || seg == ".." {
            return Err(Error::BadInput(format!("路径段不能是 . 或 ..：{path:?}")));
        }
        if seg.chars().any(char::is_control) {
            return Err(Error::BadInput(format!("路径含控制字符：{path:?}")));
        }
    }
    Ok(())
}

/// 前缀规则：`""` = 全部；否则形如 `"2026/"`，可按 [`validate_path`] 校验去掉尾 `/` 后的部分。
pub fn validate_prefix(prefix: &str) -> Result<()> {
    if prefix.is_empty() {
        return Ok(());
    }
    if prefix.starts_with('/') || prefix.chars().any(char::is_control) {
        return Err(Error::BadInput(format!("非法前缀：{prefix:?}")));
    }
    let trimmed = prefix.strip_suffix('/').unwrap_or(prefix);
    if trimmed.is_empty() || trimmed.ends_with('/') {
        return Err(Error::BadInput(format!("非法前缀：{prefix:?}")));
    }
    validate_path(trimmed)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    InvalidAmbr(String),
    DuplicatePath(String),
    NotFound(String),
    BadInput(String),
    Db(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidAmbr(s) => write!(f, "非法 .ambr 文档：{s}"),
            Self::DuplicatePath(s) => write!(f, "文档路径已存在：{s}"),
            Self::NotFound(s) => write!(f, "文档不存在：{s}"),
            Self::BadInput(s) => write!(f, "输入不合法：{s}"),
            Self::Db(s) => write!(f, "数据库后端错误：{s}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<libsql::Error> for Error {
    fn from(e: libsql::Error) -> Self {
        Self::Db(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// **预留的后端切换接口**。签名只涉及本 crate 的 `Meta` / `Doc` / `Entry` / `DocId`，
/// 不泄漏任何具体 SDK 类型；当前仅 [`TursoBackend`] 实现。
///
/// `Store<B>` 是静态分发，不需要 `dyn Backend`；future 的 `Send` 由具体实现保证。
#[allow(async_fn_in_trait)]
pub trait Backend {
    async fn insert(&self, path: &str, meta: &Meta, doc: &Doc) -> Result<DocId>;
    async fn get(&self, path: &str) -> Result<Option<Doc>>;
    async fn get_id(&self, id: DocId) -> Result<Option<Doc>>;
    async fn meta(&self, path: &str) -> Result<Option<Meta>>;
    async fn list(&self, prefix: &str) -> Result<Vec<Entry>>;
    async fn find_by_tag(&self, tag: &str) -> Result<Vec<DocId>>;
    async fn delete(&self, path: &str) -> Result<bool>;
}

/// 唯一入口：`Store<B>` 把 [`Backend`] 的实现藏起来，调用方只看到同一套方法。
/// 默认类型参数保持 `Store::open(path)` 的写法不变；将来 PostgreSQL 入口返回
/// `Store<PostgresBackend>`，调用方代码无需改。
pub struct Store<B: Backend = TursoBackend> {
    backend: B,
}

impl Store<TursoBackend> {
    /// 打开（或新建）本地 Turso 数据库并建表。
    pub async fn open(path: impl AsRef<Path>) -> Result<Self> {
        let db = libsql::Builder::new_local(path).build().await?;
        let conn = db.connect()?;
        let mut ddl = String::from(sql::OPEN_PRAGMA);
        for stmt in [DOCS_DDL, DOC_TAGS_DDL].iter().copied().chain(INDEXES_DDL.iter().copied()) {
            ddl.push_str(stmt);
            ddl.push(';');
        }
        conn.execute_batch(&ddl).await?;
        Ok(Self { backend: TursoBackend { conn } })
    }
}

impl<B: Backend> Store<B> {
    /// 从已构造的后端建 Store（给未来的 `open_postgres` 等入口用）。
    pub fn from_backend(backend: B) -> Self {
        Self { backend }
    }

    /// 插入文档，元数据取默认值（格式、大小、摘要、标题、时间）。
    pub async fn insert(&self, path: &str, doc: &Doc) -> Result<DocId> {
        let meta = Meta::for_doc(path, doc);
        self.insert_with(path, doc, &meta).await
    }

    /// 插入文档并带元数据；空字段由库补齐，显式字段优先。
    pub async fn insert_with(&self, path: &str, doc: &Doc, meta: &Meta) -> Result<DocId> {
        validate_path(path)?;
        let mut meta = meta.clone();
        meta.fill_defaults(path, doc);
        self.backend.insert(path, &meta, doc).await
    }

    pub async fn get(&self, path: &str) -> Result<Option<Doc>> {
        validate_path(path)?;
        self.backend.get(path).await
    }

    pub async fn get_id(&self, id: DocId) -> Result<Option<Doc>> {
        self.backend.get_id(id).await
    }

    pub async fn meta(&self, path: &str) -> Result<Option<Meta>> {
        validate_path(path)?;
        self.backend.meta(path).await
    }

    /// 前缀列元数据，不读 BLOB（`""` = 全部）。
    pub async fn list(&self, prefix: &str) -> Result<Vec<Entry>> {
        validate_prefix(prefix)?;
        self.backend.list(prefix).await
    }

    pub async fn find_by_tag(&self, tag: &str) -> Result<Vec<DocId>> {
        self.backend.find_by_tag(tag).await
    }

    pub async fn delete(&self, path: &str) -> Result<bool> {
        validate_path(path)?;
        self.backend.delete(path).await
    }
}

/// Turso（`libsql` core）后端：当前**唯一**实现。
pub struct TursoBackend {
    conn: Connection,
}

impl Backend for TursoBackend {
    async fn insert(&self, path: &str, meta: &Meta, doc: &Doc) -> Result<DocId> {
        if self.get(path).await?.is_some() {
            return Err(Error::DuplicatePath(path.to_string()));
        }
        let tags = normalize_tags(&meta.tags);
        self.conn.execute(
            sql::INSERT_DOC,
            params![
                path.to_string(),
                meta.format.clone(),
                meta.size as i64,
                meta.hash.to_vec(),
                meta.title.clone(),
                meta.created.clone(),
                meta.modified.clone(),
                tags.join(","),
                doc.bytes().to_vec()
            ],
        ).await?;
        let id = self.conn.last_insert_rowid();
        for tag in tags {
            self.conn.execute(sql::INSERT_TAG, params![id, tag]).await?;
        }
        Ok(DocId(id))
    }

    async fn get(&self, path: &str) -> Result<Option<Doc>> {
        let mut rows = self.conn
            .query(sql::BODY_BY_PATH, params![path.to_string()])
            .await?;
        match rows.next().await? {
            Some(row) => Ok(Some(Doc::new(row.get::<Vec<u8>>(0)?))),
            None => Ok(None),
        }
    }

    async fn get_id(&self, id: DocId) -> Result<Option<Doc>> {
        let mut rows = self.conn.query(sql::BODY_BY_ID, params![id.0]).await?;
        match rows.next().await? {
            Some(row) => Ok(Some(Doc::new(row.get::<Vec<u8>>(0)?))),
            None => Ok(None),
        }
    }

    async fn meta(&self, path: &str) -> Result<Option<Meta>> {
        let mut rows = self.conn.query(sql::META_BY_PATH, params![path.to_string()]).await?;
        match rows.next().await? {
            Some(row) => Ok(Some(row_to_meta(&row)?)),
            None => Ok(None),
        }
    }

    async fn list(&self, prefix: &str) -> Result<Vec<Entry>> {
        let p = prefix.to_string();
        let mut rows = self.conn
            .query(sql::LIST_META, params![p.clone(), p.clone(), p])
            .await?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().await? {
            out.push(Entry { path: row.get(0)?, meta: row_to_meta_at(&row, 1)? });
        }
        Ok(out)
    }

    async fn find_by_tag(&self, tag: &str) -> Result<Vec<DocId>> {
        let mut rows = self.conn
            .query(sql::IDS_BY_TAG, params![tag.to_string()])
            .await?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().await? {
            out.push(DocId(row.get::<i64>(0)?));
        }
        Ok(out)
    }

    async fn delete(&self, path: &str) -> Result<bool> {
        let n = self.conn.execute(sql::DELETE_BY_PATH, params![path.to_string()]).await?;
        Ok(n > 0)
    }
}

/// 标签入库规整：去重 + 排序，空标签丢弃。
pub fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut out: Vec<String> = tags.iter().filter(|t| !t.is_empty()).cloned().collect();
    out.sort();
    out.dedup();
    out
}

fn split_tags(s: &str) -> Vec<String> {
    s.split(',').filter(|t| !t.is_empty()).map(str::to_string).collect()
}

fn row_to_meta(row: &Row) -> Result<Meta> {
    row_to_meta_at(row, 0)
}

/// 从 `off` 列开始读 `format, size, hash, title, created, modified, tags`。
fn row_to_meta_at(row: &Row, off: i32) -> Result<Meta> {
    let hash: Vec<u8> = row.get(off + 2)?;
    let hash: [u8; 32] = hash.try_into().map_err(|v: Vec<u8>| {
        Error::Db(format!("摘要长度应为 32 字节，实得 {}", v.len()))
    })?;
    Ok(Meta {
        format: row.get(off)?,
        size: row.get::<i64>(off + 1)? as u64,
        hash,
        title: row.get(off + 3)?,
        created: row.get(off + 4)?,
        modified: row.get(off + 5)?,
        tags: split_tags(&row.get::<String>(off + 6)?),
    })
}

fn format_from_path(path: &str) -> String {
    let last = path.rsplit('/').next().unwrap_or(path);
    match last.rsplit_once('.') {
        Some((_, ext)) if !ext.is_empty() => ext.to_ascii_lowercase(),
        _ => "bin".to_string(),
    }
}

/// RFC3339 UTC（秒精度），不引 `chrono`；用 SystemTime 的 Unix 秒做 civil-from-days。
fn now_rfc3339() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        sod / 3600,
        (sod % 3600) / 60,
        sod % 60
    )
}

/// Howard Hinnant 的 days→civil 算法；输入是从 1970-01-01 起的天数。
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + if m <= 2 { 1 } else { 0 }, m, d)
}
