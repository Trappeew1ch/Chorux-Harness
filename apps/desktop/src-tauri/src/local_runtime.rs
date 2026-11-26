use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

const VERIFY_KEY: &str = include_str!(concat!(env!("OUT_DIR"), "/runtime-public-key.pem"));

pub fn verified_payload(data_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    if !cfg!(target_os = "macos") || VERIFY_KEY.is_empty() {
        return None;
    }
    let root = data_dir.join("runtime");
    if !root.exists() {
        return None;
    }
    if verify(&root).is_none() {
        eprintln!("[Chorux] Local runtime verification failed. Using the bundled version.");
        return None;
    }
    Some((root.join("chorux-server"), root.join("ui")))
}

fn verify(root: &Path) -> Option<()> {
    let manifest = root.join("runtime.json");
    let signature = root.join("runtime.sig");
    if !fs::symlink_metadata(root).ok()?.is_dir()
        || !fs::symlink_metadata(&manifest).ok()?.is_file()
        || !fs::symlink_metadata(&signature).ok()?.is_file()
        || fs::metadata(&manifest).ok()?.len() > 256_000
    {
        return None;
    }
    let mut verifier = Command::new("/usr/bin/openssl")
        .args(["dgst", "-sha256", "-verify", "/dev/stdin", "-signature"])
        .arg(signature)
        .arg(&manifest)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut key_input = verifier.stdin.take()?;
    let key_written = key_input.write_all(VERIFY_KEY.as_bytes());
    drop(key_input);
    if !verifier.wait().ok()?.success() || key_written.is_err() {
        return None;
    }

    let mut hashes: BTreeMap<String, String> = serde_json::from_slice(&fs::read(manifest).ok()?).ok()?;
    if !hashes.contains_key("chorux-server") || !hashes.contains_key("ui/index.html") || hashes.len() > 2048 {
        return None;
    }
    verify_files(root, root, &mut hashes)?;
    hashes.is_empty().then_some(())
}

fn verify_files(root: &Path, directory: &Path, hashes: &mut BTreeMap<String, String>) -> Option<()> {
    for entry in fs::read_dir(directory).ok()? {
        let entry = entry.ok()?;
        let path = entry.path();
        let relative = path.strip_prefix(root).ok()?;
        if !relative.components().all(|part| matches!(part, Component::Normal(_))) {
            return None;
        }
        let name = relative.to_str()?;
        let kind = entry.file_type().ok()?;
        if name == "runtime.json" || name == "runtime.sig" {
            if !kind.is_file() {
                return None;
            }
        } else if kind.is_dir() && (name == "ui" || name.starts_with("ui/")) {
            verify_files(root, &path, hashes)?;
        } else if kind.is_file() && (name == "chorux-server" || name.starts_with("ui/")) {
            let expected = hashes.remove(name)?;
            let digest = Command::new("/usr/bin/openssl")
                .args(["dgst", "-sha256", "-r"])
                .arg(path)
                .output()
                .ok()?;
            if !digest.status.success()
                || std::str::from_utf8(&digest.stdout).ok()?.split_whitespace().next()? != expected
            {
                return None;
            }
        } else {
            return None;
        }
    }
    Some(())
}
