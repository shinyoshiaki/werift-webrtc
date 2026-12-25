//! Links the scriptc archive built by `npm run native:build`.

use std::path::PathBuf;
use std::{env, process};

fn main() {
    println!("cargo::rerun-if-env-changed=WERIFT_NATIVE_LIB_DIR");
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
        },
        PathBuf::from,
    );
    let archive = dir.join("libwerift_native.a");
    if !archive.exists() {
        println!(
            "cargo::error={} not found; run `npm run native:build{}` first",
            archive.display(),
            if name == "host" {
                String::new()
            } else {
                format!(" -- --target {name}")
            },
        );
        process::exit(1);
    }
    println!("cargo::rerun-if-changed={}", archive.display());
    println!("cargo::rustc-link-search=native={}", dir.display());
    println!("cargo::rustc-link-lib=static=werift_native");
    println!("cargo::rustc-link-lib=m");
}
