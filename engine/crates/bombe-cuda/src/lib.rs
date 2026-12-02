// SPDX-License-Identifier: AGPL-3.0-only
//! The CUDA backend. Built with the `cuda` feature on a host with nvcc; everywhere else this
//! crate builds without CUDA and `backend()` reports that the backend is not available.
//!
//! The kernel (`kernels/search.cu`, compiled by `build.rs`) covers exactly the same keys and
//! reports exactly the same shares as `bombe_search::cpu::CpuBackend` for every `BlockJob`, so
//! `bombe_search::cross_check` passes. The host here splits a block into lanes, runs the kernel,
//! and collects the shares and any match; the group width lives entirely in the kernel and does
//! not have to match the CPU's (it changes only the batch-inversion width, never the results).

use bombe_search::Backend;

/// The CUDA backend, or why it is not available.
pub fn backend() -> Result<Box<dyn Backend>, String> {
    #[cfg(feature = "cuda")]
    {
        Ok(Box::new(gpu::CudaBackend::new()?))
    }
    #[cfg(not(feature = "cuda"))]
    {
        Err("CUDA backend not available: built without the `cuda` feature (needs nvcc)".into())
    }
}

/// The most thread blocks one launch uses; `grid_cap` fits the grid to the GPU below that.
#[cfg(any(test, feature = "cuda"))]
pub(crate) const MAX_GRID: u32 = 512;

/// Thread blocks per launch for a GPU that holds `resident` of them at once: as many full waves as
/// fit in MAX_GRID (one partial wave of MAX_GRID when the GPU holds more). A launch whose last wave
/// is only partly full leaves SMs idle at the end of every launch (one launch per search block):
/// 512 blocks on a 3090 (82 SMs x 2 at 126 registers = 164 at once) run as 164, 164, 164 and 20.
/// With 512 the GPU fell from its 350 W cap to about 235 W for the last ~2 min of a 2^40 block, and
/// a 40 s bench of 2^32 jobs (one run per size) gained 8-9% at 164, 328, 492 or 656 blocks. At 492
/// the same 2^40 block of #42 took 874 s instead of 952 s (+8.8%), with the same shares.
/// Known limit: lanes are equal, so a launch takes ceil(lanes / threads) lane rounds and only its
/// last round can be part-empty: 160 of 164 slots busy on a 3090, 16 of 340 on a 5090 (~7% idle
/// there; the 5090's 4,063 Mkeys/s on a 2^40 block, at grid 340, includes that loss). Shorter
/// lanes (a lower lanes_log cap) would shrink it, but the selftest's plants and the host check
/// assume 2^20-key lanes: change them together and measure on a 5090.
#[cfg(any(test, feature = "cuda"))]
pub(crate) const fn grid_cap(resident: u32) -> u32 {
    if resident == 0 {
        1
    } else if resident >= MAX_GRID {
        MAX_GRID
    } else {
        resident * (MAX_GRID / resident)
    }
}

/// log2 of the lane count for a 2^bits block: up to 2^20 lanes to flood the GPU, but lanes stay
/// at least 2^12 keys long (several 2*GROUP_M+1 groups plus a masked tail) and at least 2 keys,
/// so lane starts stay even (no lane begins at key GROUP_M+1, the one start the group walk
/// forbids). The 4096-key floor matters for the selftest's 2^20-key CPU cross-check: with 2-key
/// lanes it would only ever test offsets centre-GROUP_M and centre-GROUP_M+1, never the centre,
/// C + j*G or the step. The kernel emulation test and `search_block` share this rule.
#[cfg(any(test, feature = "cuda"))]
pub(crate) const fn lanes_log(bits: u32) -> u32 {
    let l = bits.saturating_sub(12);
    if l < 20 {
        l
    } else {
        20
    }
}

#[cfg(feature = "cuda")]
mod gpu {
    use super::{grid_cap, lanes_log, MAX_GRID};
    use bombe_core::{key_hash160, mul_g, U256};
    use bombe_search::{Backend, BlockJob, BlockResult, SecretKey};
    use cudarc::driver::{
        sys, CudaContext, CudaFunction, CudaSlice, CudaStream, LaunchConfig, PushKernelArg,
    };
    use cudarc::nvrtc::Ptx;
    use std::io::Write;
    use std::sync::Arc;

    /// Half the group width; must equal GROUP_M in the kernel. build.rs sets both from one constant.
    const GROUP_M: u64 = match u64::from_str_radix(env!("BOMBE_GROUP_M"), 10) {
        Ok(v) => v,
        Err(_) => panic!("BOMBE_GROUP_M is not a number"),
    };
    /// Share buffer capacity. With share_bits = block_bits - 4 a finished block has about 16
    /// shares, so this is generous; the host errors (never silently drops) if it is exceeded.
    const SHARE_CAP: u32 = 1 << 20;
    /// The kernel's `__launch_bounds__(256, 2)` names the same width: a wider launch fails.
    const BLOCK_DIM: u32 = 256;
    // The selftest's 2^30-key cross-check job (bombe-cli) proves the grid-stride loop every real
    // block takes only while it has more lanes than the launch has threads, so a launch this wide
    // fails the build instead of quietly turning that job into one lane per thread.
    const _: () = assert!(
        (BLOCK_DIM as u64) * (MAX_GRID as u64) < 1 << lanes_log(30),
        "raise the selftest's grid-stride job with the launch size"
    );

    /// The kernel, compiled by build.rs, inside this binary. Loading it from build.rs's OUT_DIR at
    /// run time would tie a copied binary (the agent's promote step) to whatever the build tree
    /// holds later, so a lab build would silently change the kernel the 24/7 search runs.
    static FATBIN: &[u8] = include_bytes!(env!("BOMBE_FATBIN"));

    pub struct CudaBackend {
        stream: Arc<CudaStream>,
        func: CudaFunction,
        /// (GROUP_M + 1) affine points flattened as 8 limbs each: j*G for j=1..GROUP_M, then the
        /// step (2*GROUP_M+1)*G. Uploaded once; a block job only uploads its own small inputs.
        table: CudaSlice<u64>,
        /// Thread blocks per launch (see `grid_cap`).
        grid_cap: u32,
    }

    impl CudaBackend {
        pub fn new() -> Result<CudaBackend, String> {
            let ctx = CudaContext::new(0).map_err(|e| format!("CUDA init: {e}"))?;
            let stream = ctx.default_stream();
            let module = ctx
                .load_module(Ptx::from_binary(FATBIN.to_vec()))
                .map_err(|e| format!("load kernel: {e}"))?;
            let func = module
                .load_function("bombe_search_lanes")
                .map_err(|e| format!("load function: {e}"))?;

            // Build j*G (j = 1..GROUP_M) and the step (2*GROUP_M+1)*G on the CPU reference, then
            // upload. table[i] = (i+1)*G for i < GROUP_M; table[GROUP_M] = step.
            let mut flat = Vec::with_capacity((GROUP_M as usize + 1) * 8);
            let mut push = |k: u64| {
                let p = mul_g(&U256::from_u64(k)).expect("table point is non-zero");
                flat.extend_from_slice(&p.x.limbs());
                flat.extend_from_slice(&p.y.limbs());
            };
            for j in 1..=GROUP_M {
                push(j);
            }
            push(2 * GROUP_M + 1);
            let table = stream
                .clone_htod(&flat)
                .map_err(|e| format!("upload table: {e}"))?;

            let sms = ctx
                .attribute(sys::CUdevice_attribute::CU_DEVICE_ATTRIBUTE_MULTIPROCESSOR_COUNT)
                .map_err(|e| format!("SM count: {e}"))?;
            let per_sm = func
                .occupancy_max_active_blocks_per_multiprocessor(BLOCK_DIM, 0, None)
                .map_err(|e| format!("occupancy: {e}"))?;
            if per_sm == 0 {
                return Err(format!(
                    "the kernel cannot run blocks of {BLOCK_DIM} threads on this GPU (occupancy 0)"
                ));
            }
            let resident = (sms.max(1) as u32).saturating_mul(per_sm);
            let grid_cap = grid_cap(resident);
            // stderr, once: the agent reads the first "<n> Mkeys/s" of a run, never this line.
            let _ = writeln!(std::io::stderr(), "cuda: {sms} SMs x {per_sm} blocks of {BLOCK_DIM} = {resident} at once, grid {grid_cap}");

            Ok(CudaBackend {
                stream,
                func,
                table,
                grid_cap,
            })
        }
    }

    impl Backend for CudaBackend {
        fn name(&self) -> &'static str {
            "cuda"
        }

        fn search_block(&self, job: &BlockJob) -> Result<BlockResult, String> {
            self.run(job, lanes_log(job.bits), false)
        }

        fn search_block_lanes(
            &self,
            job: &BlockJob,
            lane_bits: u32,
        ) -> Result<BlockResult, String> {
            if lane_bits == 0 || lane_bits > job.bits {
                return Err(format!(
                    "cuda backend: lanes of 2^{lane_bits} keys in a 2^{} block",
                    job.bits
                ));
            }
            self.run(job, job.bits - lane_bits, true)
        }
    }

    impl CudaBackend {
        /// The block as 2^ll lanes, on the whole launch or (`one_thread`) on a single GPU thread,
        /// which then walks lane i in grid-stride round i.
        fn run(&self, job: &BlockJob, ll: u32, one_thread: bool) -> Result<BlockResult, String> {
            let bits = job.bits;
            if bits == 0 || bits > 62 {
                return Err(format!("cuda backend: unsupported block size 2^{bits}"));
            }
            // About 2^(bits - share_bits) shares: keep that far below SHARE_CAP and the u32 counter.
            if bits.saturating_sub(job.share_bits) >= 20 {
                return Err(format!(
                    "cuda backend: share_bits {} is too low for a 2^{bits} block",
                    job.share_bits
                ));
            }
            let lanes: u64 = 1 << ll;
            let len: u64 = 1 << (bits - ll);

            // Every puzzle block starts on an even key and len is a power of two >= 2, so every
            // lane start is even and never equals GROUP_M+1 (odd): the group walk's bad case.
            if job.first_key.0[0] & 1 != 0 || len % 2 != 0 {
                return Err("cuda backend: a lane could start at GROUP_M+1 (odd start)".into());
            }

            let (grid, block) = if one_thread {
                (1, 1)
            } else {
                (
                    lanes
                        .div_ceil(BLOCK_DIM as u64)
                        .clamp(1, self.grid_cap as u64) as u32,
                    BLOCK_DIM,
                )
            };
            let total_threads = grid as u64 * block as u64;

            let s = &self.stream;
            let first_key: [u64; 4] = job.first_key.0;
            let first_key_dev = s.clone_htod(&first_key).map_err(up)?;
            let target_dev = s.clone_htod(&job.target).map_err(up)?;
            let mut scratch = s
                .alloc_zeros::<u64>((total_threads * (GROUP_M + 1) * 4) as usize)
                .map_err(up)?;
            let mut shares_out = s.alloc_zeros::<u64>(SHARE_CAP as usize * 4).map_err(up)?;
            let mut share_count = s.alloc_zeros::<u32>(1).map_err(up)?;
            let mut found_key = s.alloc_zeros::<u64>(4).map_err(up)?;
            let mut found_flag = s.alloc_zeros::<u32>(1).map_err(up)?;
            let mut keys_done = s.alloc_zeros::<u64>(1).map_err(up)?;

            let (share_bits, cap) = (job.share_bits, SHARE_CAP);
            let cfg = LaunchConfig {
                grid_dim: (grid, 1, 1),
                block_dim: (block, 1, 1),
                shared_mem_bytes: 0,
            };
            {
                let mut b = s.launch_builder(&self.func);
                b.arg(&first_key_dev)
                    .arg(&len)
                    .arg(&lanes)
                    .arg(&self.table)
                    .arg(&target_dev)
                    .arg(&share_bits)
                    .arg(&mut scratch)
                    .arg(&mut shares_out)
                    .arg(&cap)
                    .arg(&mut share_count)
                    .arg(&mut found_key)
                    .arg(&mut found_flag)
                    .arg(&mut keys_done);
                unsafe { b.launch(cfg) }.map_err(|e| format!("kernel launch: {e}"))?;
            }
            s.synchronize().map_err(up)?;

            let flag = s.clone_dtoh(&found_flag).map_err(up)?[0];
            if flag & 1 != 0 {
                let k = s.clone_dtoh(&found_key).map_err(up)?;
                let k = U256([k[0], k[1], k[2], k[3]]);
                // The match decides the 0600 key file and exit code 42; never take the GPU's word
                // for it. The error names no key: if the kernel were off by one, k is a near miss.
                if key_hash160(&k) != Some(job.target) {
                    return Err(
                        "cuda backend: reported a match whose key does not hash to the target"
                            .into(),
                    );
                }
                // Returned before any other read: an error after this would end the process with
                // the key only in memory. The block stopped early, and every caller returns on a
                // match without reading the count or the shares.
                return Ok(BlockResult {
                    keys_checked: 0,
                    shares: Vec::new(),
                    found: Some(SecretKey(k)),
                });
            }
            if flag & 2 != 0 {
                return Err("cuda backend: an x-difference was zero (a centre met +-j*G), keys would be skipped".into());
            }
            let count = s.clone_dtoh(&share_count).map_err(up)?[0];
            if count > cap {
                return Err(format!(
                    "cuda backend: {count} shares exceeded the {cap} buffer"
                ));
            }
            // The kernel's own count of keys hashed, not 2^bits taken on trust: a kernel that hashes
            // more or fewer keys than the block holds fails here, on every block. Which keys they
            // are is for the selftest's cross-checks and planted keys.
            let done = s.clone_dtoh(&keys_done).map_err(up)?[0];
            if done != 1u64 << bits {
                return Err(format!(
                    "cuda backend: hashed {done} keys of a 2^{bits} block"
                ));
            }

            let raw = if count == 0 {
                Vec::new()
            } else {
                s.clone_dtoh(&shares_out.slice(..count as usize * 4))
                    .map_err(up)?
            };
            let mut shares: Vec<U256> = raw
                .chunks_exact(4)
                .map(|c| U256([c[0], c[1], c[2], c[3]]))
                .collect();
            shares.sort();
            Ok(BlockResult {
                keys_checked: done,
                shares,
                found: None,
            })
        }
    }

    fn up(e: cudarc::driver::DriverError) -> String {
        format!("cuda: {e}")
    }
}

#[cfg(test)]
mod tests {
    use super::lanes_log;

    /// Mirrors the kernel's per-lane offset production (the same `base`/`centre`/`j` loops and
    /// the same `< len` masks) over the host's lane split, and checks it visits every key offset
    /// of a 2^bits block exactly once. This is the off-by-one guard: it runs on any machine (no
    /// GPU) and proves the index arithmetic the kernel cannot be tested with here. The group width
    /// `m` only sets the inversion width, so small even m exercise the same tail masking as the
    /// real GROUP_M.
    fn emulate(bits: u32, m: u64) -> Vec<u8> {
        let ll = lanes_log(bits);
        let lanes: u64 = 1 << ll;
        let len: u64 = 1 << (bits - ll);
        let g = 2 * m + 1;
        let mut seen = vec![0u8; 1usize << bits];
        for lane in 0..lanes {
            let s_off = lane * len; // global offset of this lane's first key
            let mut base = 0u64;
            while base < len {
                let centre = base + m; // centre >= m >= j, so centre - j never underflows
                let mut emit = |local: u64| {
                    if local < len {
                        seen[(s_off + local) as usize] += 1;
                    }
                };
                emit(centre);
                for j in 1..=m {
                    emit(centre + j);
                    emit(centre - j);
                }
                base += g;
            }
        }
        seen
    }

    #[test]
    fn kernel_index_math_covers_every_key_once() {
        for bits in [1u32, 2, 3, 4, 6, 8, 10, 13, 14, 16] {
            for m in [2u64, 4, 6, 8] {
                let seen = emulate(bits, m);
                assert!(
                    seen.iter().all(|&c| c == 1),
                    "bits {bits} m {m}: not an exact cover: {:?}",
                    seen.iter()
                        .enumerate()
                        .filter(|(_, &c)| c != 1)
                        .take(8)
                        .collect::<Vec<_>>()
                );
            }
        }
    }

    #[test]
    fn grid_cap_is_whole_waves_within_max_grid() {
        use super::{grid_cap, MAX_GRID};
        for (resident, want) in [
            (0, 1),
            (1, 512),
            (82, 492),
            (164, 492),
            (256, 512),
            (257, 257),
            (340, 340),
            (511, 511),
            (512, 512),
            (600, 512),
        ] {
            assert_eq!(grid_cap(resident), want, "resident {resident}");
        }
        for r in 1..=1100u32 {
            let g = grid_cap(r);
            assert!(
                (1..=MAX_GRID).contains(&g) && (r >= MAX_GRID || g % r == 0),
                "resident {r}: grid {g}"
            );
        }
    }

    #[test]
    fn lane_split_keeps_lanes_even_length() {
        // len = 2^(bits - ll) must be >= 2 so lane starts stay even (the GROUP_M+1 guard).
        for bits in 1..=40u32 {
            let ll = lanes_log(bits);
            assert!(ll < bits, "bits {bits}: lanes would be a single key");
            assert!(bits - ll >= 1, "bits {bits}: len < 2");
        }
    }
}
