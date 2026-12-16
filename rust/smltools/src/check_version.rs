// SPDX-License-Identifier: MulanPSL-2.0
//! `smltools --check-version` 的最小机械检查（I-16）：只核对版本号形状与成员对齐，不做门槛判定。
//!
//! 刻意不依赖 `toml` crate（本 crate 的 TOML 支持受 feature 门控，默认构建必须能跑）：
//! 只认 `[workspace]` / `[workspace.package]` / `[package]` 三段与 `members` / `version` /
//! `version.workspace` / `publish` 四行，其余一律忽略。

use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// 全部通过，携带 workspace 版本。
    Ok(String),
    /// 逐行违规说明。
    Problems(Vec<String>),
    /// 向上 3 层内没有含 `[workspace]` 的 `Cargo.toml`。
    NoWorkspace,
}

/// 从 `start` 起（含自身）向上最多 3 层找含 `[workspace]` 段的 `Cargo.toml`。
pub fn find_workspace(start: &Path) -> Option<PathBuf> {
    let mut dir = Some(start);
    for _ in 0..=3 {
        let here = dir?;
        let candidate = here.join("Cargo.toml");
        if let Ok(text) = std::fs::read_to_string(&candidate) {
            if has_section(&text, "workspace") {
                return Some(candidate);
            }
        }
        dir = here.parent();
    }
    None
}

/// 跑一遍检查；`start` 通常是当前目录。
pub fn check(start: &Path) -> Outcome {
    let Some(path) = find_workspace(start) else {
        return Outcome::NoWorkspace;
    };
    let root = path.parent().unwrap_or(Path::new("."));
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) => return Outcome::Problems(vec![format!("{}: 读取失败：{e}", path.display())]),
    };
    let Some(version) = parse_manifest(&text).workspace_version else {
        return Outcome::Problems(vec![format!(
            "{}: [workspace.package].version 缺失",
            path.display()
        )]);
    };
    let mut problems = Vec::new();
    if !valid_version(&version) {
        problems.push(format!(
            "workspace 版本 `{version}` 不是 `X.Y.Z` 或 `X.Y.Z-(dev|alpha|beta|rc).N`"
        ));
    }
    let members = parse_manifest(&text).members;
    for member in members {
        let cargo = root.join(&member).join("Cargo.toml");
        let Ok(member_text) = std::fs::read_to_string(&cargo) else {
            problems.push(format!("成员 {member}: 读不到 {}", cargo.display()));
            continue;
        };
        let info = parse_manifest(&member_text);
        if info.publish_false {
            continue;
        }
        if info.package_version_workspace
            || info.package_version.as_deref() == Some(version.as_str())
        {
            continue;
        }
        match info.package_version {
            Some(v) => problems.push(format!(
                "成员 {member}: 版本 `{v}` 既不是 version.workspace = true，也不等于 workspace 版本 `{version}`"
            )),
            None => problems.push(format!(
                "成员 {member}: [package] 缺 version / version.workspace = true"
            )),
        }
    }
    if problems.is_empty() {
        Outcome::Ok(version)
    } else {
        Outcome::Problems(problems)
    }
}

#[derive(Default, Debug, PartialEq, Eq)]
struct Manifest {
    members: Vec<String>,
    workspace_version: Option<String>,
    package_version: Option<String>,
    package_version_workspace: bool,
    publish_false: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Section {
    None,
    Workspace,
    WorkspacePackage,
    Package,
}

fn parse_manifest(text: &str) -> Manifest {
    let mut out = Manifest::default();
    let mut section = Section::None;
    let mut in_members = false;
    for raw in text.lines() {
        let line = strip_comment(raw).trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = match line.trim_start_matches('[').trim_end_matches(']').trim() {
                "workspace" => Section::Workspace,
                "workspace.package" => Section::WorkspacePackage,
                "package" => Section::Package,
                _ => Section::None,
            };
            in_members = false;
            continue;
        }
        if in_members {
            out.members.extend(quoted_values(line));
            if line.contains(']') {
                in_members = false;
            }
            continue;
        }
        let (key, value) = match line.split_once('=') {
            Some((k, v)) => (k.trim(), v.trim()),
            None => continue,
        };
        match (section, key) {
            (Section::Workspace, "members") => {
                out.members.extend(quoted_values(value));
                in_members = !value.contains(']');
            }
            (Section::WorkspacePackage, "version") => {
                out.workspace_version = quoted_values(value).into_iter().next();
            }
            (Section::Package, "version.workspace") => {
                out.package_version_workspace = value == "true";
            }
            (Section::Package, "version") => {
                out.package_version = quoted_values(value).into_iter().next();
            }
            (Section::Package, "publish") => {
                out.publish_false = value == "false";
            }
            _ => {}
        }
    }
    out
}

fn has_section(text: &str, name: &str) -> bool {
    text.lines().any(|l| {
        let l = strip_comment(l).trim();
        l == format!("[{name}]")
    })
}

fn strip_comment(line: &str) -> &str {
    let mut quote = None;
    for (i, ch) in line.char_indices() {
        match (quote, ch) {
            (Some(q), c) if c == q => quote = None,
            (None, '"') | (None, '\'') => quote = Some(ch),
            (None, '#') => return &line[..i],
            _ => {}
        }
    }
    line
}

fn quoted_values(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            let q = bytes[i];
            i += 1;
            let start = i;
            while i < bytes.len() && bytes[i] != q {
                i += 1;
            }
            out.push(s[start..i].to_string());
        }
        i += 1;
    }
    out
}

fn all_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// `^\d+\.\d+\.\d+(-(dev|alpha|beta|rc)\.\d+)?$`，不用正则以避免新增依赖。
fn valid_version(v: &str) -> bool {
    let (core, suffix) = match v.split_once('-') {
        Some((a, b)) => (a, Some(b)),
        None => (v, None),
    };
    let mut parts = core.split('.');
    let (Some(a), Some(b), Some(c), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    if !all_digits(a) || !all_digits(b) || !all_digits(c) {
        return false;
    }
    match suffix {
        None => true,
        Some(s) => {
            let Some((kind, n)) = s.split_once('.') else {
                return false;
            };
            matches!(kind, "dev" | "alpha" | "beta" | "rc") && all_digits(n)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_shapes() {
        for ok in ["0.6.9", "0.6.9-dev.0", "1.2.3-alpha.12", "2.0.0-rc.1"] {
            assert!(valid_version(ok), "`{ok}` 应合法");
        }
        for bad in [
            "",
            "0.6",
            "0.6.9.1",
            "x.y.z",
            "0.6.9-dev",
            "0.6.9-nightly.1",
            "0.6.9-dev.",
            "0.6.9-dev.0.1",
            "v0.6.9",
            "0.6.9-",
        ] {
            assert!(!valid_version(bad), "`{bad}` 应被拒");
        }
    }

    #[test]
    fn parses_sections_and_multiline_members() {
        let src = "[workspace]\nmembers = [\n  \"a\", # 注释里的 \"b\" 不算\n  \"c\",\n]\n\
                   [workspace.package]\nversion = \"1.2.3-beta.4\"\n\
                   [package]\nversion.workspace = true\npublish = false\n";
        let m = parse_manifest(src);
        assert_eq!(m.members, vec!["a", "c"]);
        assert_eq!(m.workspace_version.as_deref(), Some("1.2.3-beta.4"));
        assert!(m.package_version_workspace);
        assert!(m.publish_false);
    }

    #[test]
    fn section_boundaries_are_respected() {
        let src = "[workspace.package]\nversion = \"1.0.0\"\n[package]\nversion = \"9.9.9\"\n";
        let m = parse_manifest(src);
        assert_eq!(m.workspace_version.as_deref(), Some("1.0.0"));
        assert_eq!(m.package_version.as_deref(), Some("9.9.9"));
    }
}
