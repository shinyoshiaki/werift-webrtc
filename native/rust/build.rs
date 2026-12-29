//! Links the scriptc archive built by `npm run native:build`.

use std::path::PathBuf;
use std::{env, process};

fn main() {
    println!("cargo::rerun-if-env-changed=WERIFT_NATIVE_LIB_DIR");
    let sctp = env::var_os("CARGO_FEATURE_SCTP").is_some();
    let target = env::var("TARGET").unwrap();
    let name = if target == env::var("HOST").unwrap() {
        "host"
    } else {
        target.as_str()
    };
    let dir = env::var_os("WERIFT_NATIVE_LIB_DIR").map_or_else(
        || {
            PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap())
                .join("../build")
                .join(name)
                .join(if sctp { "sctp" } else { "" })
        },
        PathBuf::from,
    );
    let archive = dir.join("libwerift_native.a");
    if !archive.exists() {
        let mut arguments = String::new();
        if name != "host" {
            arguments += &format!(" --target {name}");
        }
        if sctp {
            arguments += " --with-sctp";
        }
        if !arguments.is_empty() {
            arguments.insert_str(0, " --");
        }
        println!(
            "cargo::error={} not found; run `npm run native:build{arguments}` first",
            archive.display(),
        );
        process::exit(1);
    }
    println!("cargo::rerun-if-changed={}", archive.display());
    println!("cargo::rustc-link-search=native={}", dir.display());
    println!("cargo::rustc-link-lib=static=werift_native");
    println!("cargo::rustc-link-lib=m");
}
