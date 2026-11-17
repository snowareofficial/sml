// SPDX-License-Identifier: MulanPSL-2.0
//! smldb：`.ambr` 之上的文档数据库层（T8，随 v5 开放；`publish = false`）。
//!
//! 当前后端 = **Turso**（`libsql` 嵌入式 core）；原文 `.ambr` 整块进 `docs.body` BLOB，
//! 元数据与标签进索引表（表结构见 [`schema`]）。第一刀只做 path 精确取回、标签反查、删除；
//! FTS / CSS 选择器 / Sidecar / CLI 未做。
//!
//! **后端可切换是设计约束**：[`Backend`] 是预留的切换接口，当前只有 [`TursoBackend`] 一个实现。
//! 将来接 PostgreSQL 时**加一个 `Backend` 实现 + `open_postgres` 入口**即可，
//! `Store` 的公开方法与调用方不变。不为未来后端写空实现或适配器层。
//! ⚠️ `Store` 现有 CRUD 是**第一刀最小集，不是定稿 API**（规范 §13 / §14 与 §7 仍未定）。

pub mod schema;

use std::fmt;
use std::path::Path;

use libsql::{params, Connection};

use schema::{sql, DOC_TAGS_DDL, DOCS_DDL, INDEXES_DDL};

/// 文档 id（第一刀用 Turso rowid；接口层只当不透明整数）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct DocId(pub i64);

/// 文档元数据（对应 `docs` 表除 `body` / `content` 外的列）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Meta {
    /// 文档路径（唯一键）。
    pub path: String,
    pub title: String,
    /// RFC3339 风格时间戳；第一刀只存字符串，不解析时间语义。
    pub created: String,
    pub modified: String,
    /// 标签（入库前去重排序；`docs.tags` 只展示，筛选走 `doc_tags`）。
    pub tags: Vec<String>,
}

/// 取回的文档：**拥有** `.ambr` 字节（§5.6），不借后端的缓冲。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Doc {
    bytes: Vec<u8>,
}

impl Doc {
    /// 从 `.ambr` 字节构造并当场校验容器（验段摘要）；坏字节不进库。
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

/// **预留的后端切换接口**。签名只涉及本 crate 的 `Meta` / `Doc` / `DocId`，
/// 不泄漏任何具体 SDK 类型；当前仅 [`TursoBackend`] 实现。
///
/// `Store<B>` 是静态分发，不需要 `dyn Backend`；future 的 `Send` 由具体实现保证
/// （Turso 的连接与 Rows 都是 `Send`），故这里允许 `async fn in trait`。
#[allow(async_fn_in_trait)]
pub trait Backend {
    async fn insert(&self, meta: &Meta, doc: &Doc) -> Result<DocId>;
    async fn get(&self, id: DocId) -> Result<Option<Doc>>;
    async fn get_by_path(&self, path: &str) -> Result<Option<Doc>>;
    async fn meta(&self, id: DocId) -> Result<Option<Meta>>;
    async fn list(&self) -> Result<Vec<Meta>>;
    async fn find_by_tag(&self, tag: &str) -> Result<Vec<DocId>>;
    async fn delete(&self, id: DocId) -> Result<bool>;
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

    pub async fn insert(&self, meta: &Meta, doc: &Doc) -> Result<DocId> {
        self.backend.insert(meta, doc).await
    }

    pub async fn get(&self, id: DocId) -> Result<Option<Doc>> {
        self.backend.get(id).await
    }

    pub async fn get_by_path(&self, path: &str) -> Result<Option<Doc>> {
        self.backend.get_by_path(path).await
    }

    pub async fn meta(&self, id: DocId) -> Result<Option<Meta>> {
        self.backend.meta(id).await
    }

    pub async fn list(&self) -> Result<Vec<Meta>> {
        self.backend.list().await
    }

    pub async fn find_by_tag(&self, tag: &str) -> Result<Vec<DocId>> {
        self.backend.find_by_tag(tag).await
    }

    pub async fn delete(&self, id: DocId) -> Result<bool> {
        self.backend.delete(id).await
    }
}

/// Turso（`libsql` core）后端：当前**唯一**实现。
pub struct TursoBackend {
    conn: Connection,
}

impl Backend for TursoBackend {
    async fn insert(&self, meta: &Meta, doc: &Doc) -> Result<DocId> {
        if meta.path.is_empty() {
            return Err(Error::BadInput("文档路径不可为空".into()));
        }
        if self.get_by_path(&meta.path).await?.is_some() {
            return Err(Error::DuplicatePath(meta.path.clone()));
        }
        let tags = normalize_tags(&meta.tags);
        self.conn.execute(
            sql::INSERT_DOC,
            params![
                meta.path.clone(),
                meta.title.clone(),
                meta.created.clone(),
                meta.modified.clone(),
                tags.join(","),
                doc.bytes.clone()
            ],
        ).await?;
        let id = self.conn.last_insert_rowid();
        for tag in tags {
            self.conn.execute(sql::INSERT_TAG, params![id, tag]).await?;
        }
        Ok(DocId(id))
    }

    async fn get(&self, id: DocId) -> Result<Option<Doc>> {
        let mut rows = self.conn.query(sql::BODY_BY_ID, params![id.0]).await?;
        match rows.next().await? {
            Some(row) => Ok(Some(Doc::from_ambr(row.get::<Vec<u8>>(0)?)?)),
            None => Ok(None),
        }
    }

    async fn get_by_path(&self, path: &str) -> Result<Option<Doc>> {
        let mut rows = self.conn
            .query(sql::BODY_BY_PATH, params![path.to_string()])
            .await?;
        match rows.next().await? {
            Some(row) => Ok(Some(Doc::from_ambr(row.get::<Vec<u8>>(0)?)?)),
            None => Ok(None),
        }
    }

    async fn meta(&self, id: DocId) -> Result<Option<Meta>> {
        let mut rows = self.conn.query(sql::META_BY_ID, params![id.0]).await?;
        match rows.next().await? {
            Some(row) => Ok(Some(Meta {
                path: row.get(0)?,
                title: row.get(1)?,
                created: row.get(2)?,
                modified: row.get(3)?,
                tags: split_tags(&row.get::<String>(4)?),
            })),
            None => Ok(None),
        }
    }

    async fn list(&self) -> Result<Vec<Meta>> {
        let mut rows = self.conn.query(sql::LIST_META, ()).await?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().await? {
            out.push(Meta {
                path: row.get(0)?,
                title: row.get(1)?,
                created: row.get(2)?,
                modified: row.get(3)?,
                tags: split_tags(&row.get::<String>(4)?),
            });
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

    async fn delete(&self, id: DocId) -> Result<bool> {
        let n = self.conn.execute(sql::DELETE_BY_ID, params![id.0]).await?;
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
