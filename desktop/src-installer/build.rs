use std::fs;
use std::path::Path;

fn extract_json_string(raw: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let idx = raw.find(&needle)?;
    let after_key = &raw[idx + needle.len()..];
    let colon = after_key.find(':')?;
    let after_colon = after_key[colon + 1..].trim_start();
    let rest = after_colon.strip_prefix('"')?;
    let end = rest.find('"')?;
    let value = rest[..end].trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

fn main() {
    let ver_path = Path::new("../../app-version.json");
    println!("cargo:rerun-if-changed={}", ver_path.display());
    let app_version = fs::read_to_string(ver_path)
        .ok()
        .and_then(|raw| extract_json_string(&raw, "version"))
        .unwrap_or_else(|| std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.2.0".into()));
    println!("cargo:rustc-env=KILLFIELD_APP_VERSION={app_version}");
    tauri_build::build()
}
