use std::{env, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=assets/atlas.rc");
    println!("cargo:rerun-if-changed=assets/atlas.ico");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let dir = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let msvc = env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");
    let output = dir.join(if msvc { "atlas.res" } else { "atlas.o" });
    let mut compiler = Command::new(if msvc { "rc.exe" } else { "windres" });
    if msvc {
        compiler
            .args(["/nologo", "/fo"])
            .arg(&output)
            .arg("atlas.rc");
    } else {
        compiler
            .args(["-i", "atlas.rc", "-O", "coff", "-o"])
            .arg(&output);
    }
    match compiler.current_dir("assets").status() {
        Ok(status) if status.success() => {
            println!("cargo:rustc-link-arg-bin=atlas-viewer={}", output.display())
        }
        _ => println!(
            "cargo:warning=Windows resource compiler unavailable; using the in-window Atlas icon."
        ),
    }
}
