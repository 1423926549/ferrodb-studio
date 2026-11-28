fn main() {
    println!("cargo:rerun-if-changed=tauri.conf.json");
    tauri_build::build();

    // Link tauri-build's ComCtl32 v6 manifest resource into integration test targets
    // on Windows GNU so TaskDialogIndirect (rfd) resolves cleanly at test startup.
    #[cfg(target_os = "windows")]
    {
        if let Ok(out_dir) = std::env::var("OUT_DIR") {
            let res_lib = std::path::PathBuf::from(&out_dir).join("libresource.a");
            if res_lib.exists() {
                println!("cargo:rustc-link-arg-tests={}", res_lib.display());
            }
        }
        copy_webview2_loader_for_gnu();
    }
}

#[cfg(target_os = "windows")]
fn copy_webview2_loader_for_gnu() {
    use std::path::{Path, PathBuf};

    let target = std::env::var("TARGET").unwrap_or_default();
    if !target.contains("gnu") {
        return;
    }

    let out_dir = match std::env::var("OUT_DIR") {
        Ok(v) => PathBuf::from(v),
        Err(_) => return,
    };

    // Walk up from target/<triple>/<profile>/build/<crate>/out -> target/<triple>/<profile> or target/<profile>
    let mut profile_dir: Option<PathBuf> = None;
    let mut cur: Option<&Path> = Some(out_dir.as_path());
    while let Some(p) = cur {
        if p.file_name().and_then(|n| n.to_str()) == Some("build") {
            profile_dir = p.parent().map(|x| x.to_path_buf());
            break;
        }
        cur = p.parent();
    }

    let Some(profile_dir) = profile_dir else {
        return;
    };

    // Look for WebView2Loader.dll in profile_dir or sibling build outputs
    let dest = profile_dir.join("WebView2Loader.dll");
    if dest.exists() {
        return;
    }

    let mut search_roots = vec![profile_dir.join("build")];
    if let Ok(cargo_home) = std::env::var("CARGO_HOME") {
        search_roots.push(PathBuf::from(cargo_home).join("registry").join("src"));
    }

    for root in search_roots {
        if let Some(found) = find_file_recursive(&root, "WebView2Loader.dll", 5) {
            let _ = std::fs::copy(found, &dest);
            break;
        }
    }
}

#[cfg(target_os = "windows")]
fn find_file_recursive(dir: &std::path::Path, target_name: &str, depth: usize) -> Option<std::path::PathBuf> {
    if depth == 0 || !dir.is_dir() {
        return None;
    }
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() && p.file_name().and_then(|n| n.to_str()) == Some(target_name) {
            // Prefer x64 binary if inside arch directories
            let s = p.to_string_lossy();
            if s.contains("x86") && !s.contains("x86_64") && !s.contains("x64") {
                continue;
            }
            return Some(p);
        }
        if p.is_dir() {
            if let Some(found) = find_file_recursive(&p, target_name, depth - 1) {
                return Some(found);
            }
        }
    }
    None
}
