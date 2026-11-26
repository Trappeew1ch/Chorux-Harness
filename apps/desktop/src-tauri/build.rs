use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=CHORUX_RUNTIME_VERIFY_KEY");
    let public_key = env::var_os("CHORUX_RUNTIME_VERIFY_KEY").map_or_else(String::new, |path| {
        println!("cargo:rerun-if-changed={}", path.to_string_lossy());
        fs::read_to_string(path).expect("read local runtime verification key")
    });
    let output = PathBuf::from(env::var_os("OUT_DIR").expect("build output directory"));
    fs::write(output.join("runtime-public-key.pem"), public_key).expect("write verification key");
    tauri_build::build()
}
