// SPDX-License-Identifier: MulanPSL-2.0
//! `--check-version` 的最小机械检查（I-16）：从当前目录向上找 workspace、校验版本形状与成员对齐。
//!
//! 只做机械核对，**不实现任何发布门槛判定**。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn tmp(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("smlver_{}_{}", tag, std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).expect("创建临时目录");
    p
}

fn write(p: &Path, body: &str) {
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).expect("创建父目录");
    }
    std::fs::write(p, body).expect("写文件");
}

fn run(cwd: &Path) -> (String, String, i32) {
    let out = Command::new(env!("CARGO_BIN_EXE_smltools"))
        .arg("--check-version")
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("spawn smltools");
    (
        String::from_utf8_lossy(&out.stdout).to_string(),
        String::from_utf8_lossy(&out.stderr).to_string(),
        out.status.code().unwrap_or(-1),
    )
}

fn workspace_root(dir: &Path, version: &str, members: &str) -> PathBuf {
    let rust = dir.join("rust");
    write(
        &rust.join("Cargo.toml"),
        &format!(
            "[workspace]\nmembers = [{members}]\n[workspace.package]\nversion = \"{version}\"\n"
        ),
    );
    rust
}

#[test]
fn ok_when_members_inherit_workspace_version() {
    let dir = tmp("ok");
    let rust = workspace_root(&dir, "1.2.3-dev.0", "\"a\", \"b\"");
    write(
        &rust.join("a/Cargo.toml"),
        "[package]\nname = \"a\"\nversion.workspace = true\n",
    );
    write(
        &rust.join("b/Cargo.toml"),
        "[package]\nname = \"b\"\nversion = \"1.2.3-dev.0\"\npublish = false\n",
    );
    // 从更深一层调用也要能找到（向上 3 层）
    let deep = rust.join("a");
    let (stdout, stderr, code) = run(&deep);
    assert_eq!(code, 0, "stderr={stderr}");
    assert!(
        stdout.contains("version check: OK (1.2.3-dev.0)"),
        "stdout={stdout}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn bad_version_suffix_is_reported() {
    let dir = tmp("bad_suffix");
    let rust = workspace_root(&dir, "1.2.3-nightly.1", "\"a\"");
    write(
        &rust.join("a/Cargo.toml"),
        "[package]\nversion.workspace = true\n",
    );
    let (_, stderr, code) = run(&rust);
    assert_eq!(code, 1, "stderr={stderr}");
    assert!(stderr.contains("nightly"), "stderr={stderr}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn member_version_mismatch_is_reported() {
    let dir = tmp("member_mismatch");
    let rust = workspace_root(&dir, "1.2.3", "\"a\"");
    write(
        &rust.join("a/Cargo.toml"),
        "[package]\nname = \"a\"\nversion = \"9.9.9\"\n",
    );
    let (_, stderr, code) = run(&rust);
    assert_eq!(code, 1, "stderr={stderr}");
    assert!(stderr.contains("成员 a:"), "stderr={stderr}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn missing_workspace_is_e_cli_003() {
    let dir = tmp("no_workspace");
    let (_, stderr, code) = run(&dir);
    assert_eq!(code, 1, "stderr={stderr}");
    assert!(stderr.contains("E-CLI-003"), "stderr={stderr}");
    let _ = std::fs::remove_dir_all(&dir);
}
