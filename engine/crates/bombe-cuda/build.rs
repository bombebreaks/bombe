// SPDX-License-Identifier: AGPL-3.0-only
//
// Compiles kernels/search.cu with nvcc into a fatbin for sm_86 (RTX 3090) and sm_89 (RTX 4090),
// plus compute_86 PTX the driver can JIT for any newer card (PTX only JITs upward). Only runs
// when the `cuda` feature is on, so the workspace builds on a machine without nvcc:
// with the feature off this is a no-op and the crate is empty. Needs CUDA >= 11.8 (sm_89, and
// unsigned __int128 in device code).

use std::env;
use std::path::Path;
use std::process::Command;

// Half the group width, even. It is compiled into the kernel with -DGROUP_M and handed to the
// host (which sizes the j*G table and the per-thread scratch from it) through BOMBE_GROUP_M.
// host_check.cpp compiles search.cu without -D and so runs its `#define GROUP_M` fallback;
// main() refuses to build unless that fallback equals this value.
const GROUP_M: u32 = 512;

fn main() {
    // The whole folder: the lab may add kernels/params.h, and the embedded kernel must follow it.
    println!("cargo:rerun-if-changed=kernels");
    println!("cargo:rerun-if-changed=build.rs");

    // Checked before the feature test so every build, with or without the cuda feature, enforces
    // it: a fallback that drifted would make gpu-check's host check test a group width the GPU
    // does not run.
    let src = std::fs::read_to_string("kernels/search.cu").expect("read kernels/search.cu");
    // Exactly one `#define GROUP_M`, so a commented-out or #if 0 copy cannot stand in for the
    // fallback. This pins the fallback host_check tests against accidental drift; it cannot stop a
    // deliberate override (another spelling, or params.h). A kernel built for another width than
    // the host's table fails the GPU selftest.
    assert!(
        src.matches("#define GROUP_M").count() == 1 && src.lines().any(|l| l.trim() == format!("#define GROUP_M {GROUP_M}")),
        "kernels/search.cu must define GROUP_M once, as the line `#define GROUP_M {GROUP_M}` (build.rs's GROUP_M)"
    );

    if env::var_os("CARGO_FEATURE_CUDA").is_none() {
        return; // feature off: nothing to build, no nvcc needed
    }

    println!("cargo:rustc-env=BOMBE_GROUP_M={GROUP_M}");

    let out_dir = env::var("OUT_DIR").expect("OUT_DIR");
    let fatbin = Path::new(&out_dir).join("search.fatbin");

    let status = Command::new("nvcc")
        .args(["-O3", "--fatbin"])
        .args(["-gencode", "arch=compute_86,code=sm_86"])
        .args(["-gencode", "arch=compute_89,code=sm_89"])
        .args(["-gencode", "arch=compute_86,code=compute_86"]) // PTX the driver JITs for any newer card
        .arg(format!("-DGROUP_M={GROUP_M}"))
        .arg("kernels/search.cu")
        .arg("-o")
        .arg(&fatbin)
        .status()
        .expect("failed to run nvcc; install the CUDA toolkit on the GPU host");

    assert!(status.success(), "nvcc failed to compile kernels/search.cu");
    println!("cargo:rustc-env=BOMBE_FATBIN={}", fatbin.display());
}
