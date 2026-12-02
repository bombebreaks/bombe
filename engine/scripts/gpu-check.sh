#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Run on the rented GPU host (not on a machine that holds keys) to prove the CUDA backend before a
# long run.
# It stops at the first failure. In order: toolchain, the kernel's code run on the host CPU, build,
# selftest (the GPU must find keys planted where a 2^40 block's lanes end, then #30..#40, and report
# the same keys and shares as the CPU on 2^20-key lanes, at 38 share bits, on four 2^20-key jobs
# and on one 2^30-key job that runs the grid-stride path), and a short benchmark.
set -euo pipefail

cd "$(dirname "$0")/.."

echo "== toolchain =="
command -v nvcc >/dev/null || { echo "nvcc not found: install the CUDA toolkit"; exit 1; }
command -v cargo >/dev/null || { echo "cargo not found: install Rust"; exit 1; }
command -v c++ >/dev/null || { echo "c++ not found: install a C++ compiler (nvcc needs one too)"; exit 1; }
nvcc --version | tail -1
nvidia-smi --query-gpu=name,compute_cap,memory.total --format=csv,noheader || true

echo "== kernel code on the host CPU (no GPU needed) =="
host_check="$(mktemp)"
c++ -std=c++17 -O2 -o "$host_check" crates/bombe-cuda/kernels/host_check.cpp
"$host_check"
rm -f "$host_check"

echo "== build (--features cuda) =="
cargo build --release --features cuda

BOMBE=target/release/bombe

echo "== selftest (GPU: planted keys, #30..#40, keys and shares equal to the CPU reference) =="
"$BOMBE" selftest --backend cuda

# Runs on #71's real target: a match writes the key to a 0600 file, prints only its path, and
# exits 42, which stops this script like any other failure.
echo "== benchmark (60 s on a #71-sized target) =="
"$BOMBE" bench --backend cuda --seconds 60

echo "== all GPU checks passed =="
