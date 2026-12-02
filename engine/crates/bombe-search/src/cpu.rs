// SPDX-License-Identifier: AGPL-3.0-only
//! The CPU backend: the reference implementation of the group algorithm. Every other backend
//! must report the same keys checked and the same shares for the same job.
//!
//! # The group algorithm and its key index arithmetic
//!
//! A block of 2^B keys starting at key F is split into 2^LL lanes of len = 2^(B - LL) keys;
//! lane l covers keys [s, s + len) with s = F + l * len. A lane is walked in groups of
//! g = 2m + 1 keys (m even, a fixed constant of the backend):
//!
//! - group k (k = 0, 1, ..., ceil(len / g) - 1) covers lane offsets [k*g, k*g + g), i.e. keys
//!   s + k*g + d for d = 0..g-1, around the centre key c_k = s + k*g + m with point C_k = c_k * G;
//! - table T_j = j * G (affine) for j = 1..m, and the step S = g * G (affine), are precomputed;
//! - per group, ONE batch inversion of the m + 1 differences dx_j = T_j.x - C.x (j = 1..m) and
//!   dx_{m+1} = S.x - C.x gives inv_j = 1 / dx_j;
//! - C + T_j uses lambda = (T_j.y - C.y) * inv_j and is the key c_k + j (lane offset
//!   k*g + m + j); C - T_j adds the point (T_j.x, -T_j.y) with the same inv_j and is the key
//!   c_k - j (offset k*g + m - j); C itself is the key c_k (offset k*g + m);
//! - then C_{k+1} = C_k + S with inv_{m+1}, i.e. c_{k+1} = c_k + g.
//!
//! Masking: a point is hashed and reported only when its lane offset is below len; the last
//! group of a lane usually runs past the end and those keys belong to the next lane (or to no
//! block). So every key of [s, s + len) is reported exactly once and nothing else is.
//!
//! Why no point is ever doubled or at infinity: c_k >= s + m >= m + 1 > j, so C != +-T_j for
//! keys far below the group order (all puzzle ranges). C == S only when c_0 = g, i.e. a lane
//! starting at key s = m + 1; with m even, m + 1 is odd, and every lane start of a puzzle >= #2
//! is even (2^(n-1) + multiples of a power of two >= 2), while puzzle #1 has one lane starting at
//! key 1. `walk_lane` asserts the condition anyway.

use crate::{Backend, BlockJob, BlockResult, SecretKey};
use bombe_core::{batch_invert, hash160, leading_zero_bits, mul_g, Affine, Fe, U256};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::Mutex;

/// m for production runs: 1025-key groups make the one inversion per group cheap.
pub const DEFAULT_HALF_GROUP: usize = 512;

pub struct CpuBackend {
    threads: usize,
    m: usize,
    /// table[j - 1] = j * G for j = 1..m.
    table: Vec<Affine>,
    /// (2m + 1) * G.
    step: Affine,
    lanes_log: Option<u32>,
}

impl CpuBackend {
    pub fn new(threads: usize, m: usize) -> CpuBackend {
        assert!(m >= 2 && m % 2 == 0, "m must be even and at least 2");
        let table = (1..=m as u64)
            .map(|j| mul_g(&U256::from_u64(j)).unwrap())
            .collect();
        let step = mul_g(&U256::from_u64(2 * m as u64 + 1)).unwrap();
        CpuBackend {
            threads: threads.max(1),
            m,
            table,
            step,
            lanes_log: None,
        }
    }

    /// Fixes the lane split (tests use it to force many lanes and short tails).
    pub fn with_lanes_log(mut self, lanes_log: u32) -> CpuBackend {
        self.lanes_log = Some(lanes_log);
        self
    }

    pub fn half_group(&self) -> usize {
        self.m
    }

    /// log2 of the lane count for a 2^bits block. Lanes stay at least 2 keys long (so lane
    /// starts keep the parity argument above) and, by default, at least one group long.
    fn lanes_log(&self, bits: u32) -> u32 {
        let cap = bits.saturating_sub(1);
        let want = match self.lanes_log {
            Some(l) => l,
            None => {
                let g = 2 * self.m as u64 + 1;
                let fit = bits.saturating_sub(64 - (g - 1).leading_zeros());
                fit.min((self.threads.next_power_of_two() * 8).trailing_zeros())
            }
        };
        want.min(cap)
    }

    /// Walks the lane [start, start + len), calling `f(offset, compressed)` for every key, offset
    /// relative to `start`. Stops between groups once `stop` is set. Returns keys visited.
    pub fn walk_lane<F: FnMut(u64, &[u8; 33])>(
        &self,
        start: &U256,
        len: u64,
        stop: &AtomicBool,
        mut f: F,
    ) -> u64 {
        let m = self.m as u64;
        let g = 2 * m + 1;
        assert!(
            *start != U256::from_u64(m + 1),
            "a lane may not start at key m + 1"
        );
        assert!(!start.is_zero());
        let mut c = mul_g(&start.plus(m)).expect("centre is a non-zero key");
        let mut dx = vec![Fe::ZERO; self.m + 1];
        let mut prefix = Vec::with_capacity(self.m + 1);
        let mut visited = 0;
        let mut base = 0u64; // lane offset of the group's first key, k * g
        while base < len && !stop.load(Relaxed) {
            for (d, t) in dx.iter_mut().zip(&self.table) {
                *d = t.x - c.x;
            }
            dx[self.m] = self.step.x - c.x;
            batch_invert(&mut dx, &mut prefix);

            let centre = base + m;
            if centre < len {
                f(centre, &c.compress());
                visited += 1;
            }
            for j in 1..=m {
                let (t, inv) = (&self.table[j as usize - 1], dx[j as usize - 1]);
                if centre + j < len {
                    f(centre + j, &c.add_with_inv(t, inv).compress());
                    visited += 1;
                }
                if centre - j < len {
                    f(centre - j, &c.add_with_inv(&t.neg(), inv).compress());
                    visited += 1;
                }
            }
            base += g;
            if base < len {
                c = c.add_with_inv(&self.step, dx[self.m]);
            }
        }
        visited
    }

    /// Visits every key of [first, first + 2^bits) once across all lanes and threads, calling
    /// `f(offset, compressed)` with the offset from `first`. Returns keys visited.
    pub fn visit_block<F: Fn(u64, &[u8; 33]) + Sync>(
        &self,
        first: &U256,
        bits: u32,
        stop: &AtomicBool,
        f: &F,
    ) -> u64 {
        assert!(bits <= 62);
        let ll = self.lanes_log(bits);
        let lanes = 1u64 << ll;
        let len = 1u64 << (bits - ll);
        let next = AtomicU64::new(0);
        let total = AtomicU64::new(0);
        std::thread::scope(|s| {
            for _ in 0..self.threads.min(lanes as usize) {
                s.spawn(|| loop {
                    let l = next.fetch_add(1, Relaxed);
                    if l >= lanes || stop.load(Relaxed) {
                        break;
                    }
                    let off = l * len;
                    let n = self.walk_lane(&first.plus(off), len, stop, |o, p| f(off + o, p));
                    total.fetch_add(n, Relaxed);
                });
            }
        });
        total.into_inner()
    }
}

impl Backend for CpuBackend {
    fn name(&self) -> &'static str {
        "cpu"
    }

    fn search_block(&self, job: &BlockJob) -> Result<BlockResult, String> {
        let stop = AtomicBool::new(false);
        let shares = Mutex::new(Vec::new());
        let found = Mutex::new(None);
        let keys_checked = self.visit_block(&job.first_key, job.bits, &stop, &|o, p| {
            let h = hash160(p);
            if h == job.target {
                *found.lock().unwrap() = Some(job.first_key.plus(o));
                stop.store(true, Relaxed);
            } else if leading_zero_bits(&h) >= job.share_bits {
                shares.lock().unwrap().push(job.first_key.plus(o));
            }
        });
        let mut shares = shares.into_inner().unwrap();
        shares.sort();
        Ok(BlockResult {
            keys_checked,
            shares,
            found: found.into_inner().unwrap().map(SecretKey),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::order::BlockOrder;
    use k256::elliptic_curve::sec1::ToEncodedPoint;
    use k256::elliptic_curve::PrimeField;
    use k256::{ProjectivePoint, Scalar};

    fn oracle(k: &U256) -> [u8; 33] {
        let s = Scalar::from_repr(k.to_be_bytes().into()).unwrap();
        (ProjectivePoint::GENERATOR * s)
            .to_affine()
            .to_encoded_point(true)
            .as_bytes()
            .try_into()
            .unwrap()
    }

    /// Every offset of every lane visited exactly once, with the right point, for many lengths
    /// around the group size, several m and several starts.
    #[test]
    fn lane_covers_every_key_exactly_once() {
        let stop = AtomicBool::new(false);
        for m in [2usize, 4, 6, 16] {
            let b = CpuBackend::new(1, m);
            let g = 2 * m as u64 + 1;
            for start in [1u64, 2, 4, 1000, 1 << 40] {
                if start == m as u64 + 1 {
                    continue;
                }
                for len in [1, 2, 3, g - 1, g, g + 1, 2 * g - 1, 2 * g, 3 * g + 2, 100] {
                    let s = U256::from_u64(start);
                    let mut count = vec![0u32; len as usize];
                    let n = b.walk_lane(&s, len, &stop, |o, p| {
                        count[o as usize] += 1;
                        assert_eq!(*p, oracle(&s.plus(o)), "m {m} start {start} offset {o}");
                    });
                    assert_eq!(n, len);
                    assert!(
                        count.iter().all(|&c| c == 1),
                        "m {m} start {start} len {len}: {count:?}"
                    );
                }
            }
        }
    }

    #[test]
    #[should_panic(expected = "m + 1")]
    fn lane_start_at_m_plus_1_is_refused() {
        let b = CpuBackend::new(1, 4);
        b.walk_lane(&U256::from_u64(5), 20, &AtomicBool::new(false), |_, _| {});
    }

    /// A whole puzzle range, cut into blocks visited in Feistel order and blocks cut into lanes
    /// across threads: every key once, points correct.
    #[test]
    fn puzzle_range_covered_exactly_once_across_blocks_and_lanes() {
        let stop = AtomicBool::new(false);
        for (n, block_bits, lanes_log, m) in [
            (12u32, 5u32, 2u32, 4usize),
            (13, 6, 5, 2),
            (11, 10, 3, 6),
            (2, 1, 0, 2),
            (1, 0, 0, 2),
        ] {
            let b = CpuBackend::new(4, m).with_lanes_log(lanes_log);
            let start = U256::pow2(n - 1);
            let size = 1usize << (n - 1);
            let count: Vec<AtomicU64> = (0..size).map(|_| AtomicU64::new(0)).collect();
            let order = BlockOrder::new("cover", n - 1 - block_bits);
            for step in 0..order.len() {
                let first = start.plus(order.block(step) << block_bits);
                let visited = b.visit_block(&first, block_bits, &stop, &|o, p| {
                    let k = first.plus(o);
                    assert_eq!(*p, oracle(&k));
                    let idx = k.checked_sub(&start).unwrap().to_u64().unwrap() as usize;
                    count[idx].fetch_add(1, Relaxed);
                });
                assert_eq!(visited, 1 << block_bits);
            }
            assert!(count.iter().all(|c| c.load(Relaxed) == 1), "puzzle {n}");
        }
    }

    #[test]
    fn shares_are_exactly_the_low_hash_keys() {
        // Brute-force the expected share set with the oracle, then compare.
        let first = U256::pow2(30).plus(12345 << 1);
        let (bits, share_bits) = (12u32, 4u32);
        let mut want = Vec::new();
        for o in 0..1u64 << bits {
            let k = first.plus(o);
            if leading_zero_bits(&hash160(&oracle(&k))) >= share_bits {
                want.push(k);
            }
        }
        for (threads, m) in [(1, 2), (3, 6), (8, DEFAULT_HALF_GROUP)] {
            let job = BlockJob {
                first_key: first,
                bits,
                target: [0xff; 20],
                share_bits,
            };
            let r = CpuBackend::new(threads, m).search_block(&job).unwrap();
            assert_eq!(r.keys_checked, 1 << bits);
            assert_eq!(r.shares, want);
            assert!(r.found.is_none());
        }
        assert!(!want.is_empty());
    }

    #[test]
    fn finds_a_planted_target_and_stops() {
        let first = U256::pow2(40);
        // Block and lane edges too: 16 lanes of 4096 keys, so 4095 and 4096 straddle a lane.
        for off in [0u64, 3000, 4095, 4096, (1 << 16) - 1] {
            let key = first.plus(off);
            let target = hash160(&oracle(&key));
            let job = BlockJob {
                first_key: first,
                bits: 16,
                target,
                share_bits: 100,
            };
            let r = CpuBackend::new(4, 8)
                .with_lanes_log(4)
                .search_block(&job)
                .unwrap();
            assert_eq!(*r.found.unwrap().expose(), key, "offset {off}");
        }
    }

    /// The default lane split for every block size up to #71's: lanes tile the block, are at
    /// least 2 keys long (the parity argument), and at least one group long once the block is.
    #[test]
    fn default_lane_split_is_sound() {
        for (threads, m) in [
            (1usize, 2usize),
            (3, 6),
            (16, DEFAULT_HALF_GROUP),
            (128, DEFAULT_HALF_GROUP),
        ] {
            let b = CpuBackend::new(threads, m);
            let g = 2 * m as u64 + 1;
            for bits in 0..=40u32 {
                let ll = b.lanes_log(bits);
                let len = 1u64 << (bits - ll);
                assert_eq!(len << ll, 1u64 << bits);
                assert!(bits == 0 || len >= 2, "threads {threads} m {m} bits {bits}");
                assert!(
                    1u64 << bits < g || len >= g,
                    "threads {threads} m {m} bits {bits}"
                );
            }
        }
    }

    /// Near the group order a centre meets -j*G, an x-difference is zero and the batch
    /// inversion would poison the group. No puzzle comes near, but it must fail loudly, not
    /// skip keys.
    #[test]
    #[should_panic(expected = "zero element")]
    fn a_zero_x_difference_fails_closed() {
        let n = U256::from_hex("FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141")
            .unwrap();
        let m = 4u64;
        // Centre key n - 2, so C = -2G = -T_2.
        let start = n.checked_sub(&U256::from_u64(m + 2)).unwrap();
        CpuBackend::new(1, m as usize).walk_lane(&start, 5, &AtomicBool::new(false), |_, _| {});
    }
}
