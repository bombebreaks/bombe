// SPDX-License-Identifier: AGPL-3.0-only
//! The order in which a puzzle's blocks are searched: a keyed permutation of the block indices
//! [0, 2^bits), so the order is fixed by a public seed, cannot be cherry-picked, and anyone can
//! recompute which block step i covered.
//!
//! Construction (version 1, part of the verifiable record; changing it changes every ledger):
//! - h = ceil(bits / 2); the Feistel network permutes [0, 2^(2h)), split as L = v >> h,
//!   R = v & (2^h - 1).
//! - round key K_r = SHA-256("bombe/block-order/v1" || r as one byte || seed as UTF-8), r = 0..7.
//! - round function F_r(x) = u32 little-endian of the first 4 bytes of SHA-256(K_r || x as 4
//!   bytes little-endian), masked to h bits.
//! - each of the 8 rounds maps (L, R) to (R, L xor F_r(R)); the output is (L << h) | R.
//! - when bits is odd, 2^(2h) = 2^(bits+1): cycle walking (re-encrypt until the value is below
//!   2^bits) turns the permutation of the larger domain into one of [0, 2^bits).
//! - bits = 0 (a single block) maps 0 to 0.

use sha2::{Digest, Sha256};

pub const ROUNDS: usize = 8;
pub const MAX_ORDER_BITS: u32 = 63;

pub struct BlockOrder {
    bits: u32,
    half: u32,
    keys: [[u8; 32]; ROUNDS],
}

impl BlockOrder {
    pub fn new(seed: &str, bits: u32) -> BlockOrder {
        assert!(bits <= MAX_ORDER_BITS);
        let keys = std::array::from_fn(|r| {
            let mut h = Sha256::new();
            h.update(b"bombe/block-order/v1");
            h.update([r as u8]);
            h.update(seed.as_bytes());
            h.finalize().into()
        });
        BlockOrder {
            bits,
            half: bits.div_ceil(2),
            keys,
        }
    }

    /// Number of blocks, 2^bits.
    pub fn len(&self) -> u64 {
        1u64 << self.bits
    }

    pub fn is_empty(&self) -> bool {
        false
    }

    fn round(&self, r: usize, x: u64) -> u64 {
        let mut h = Sha256::new();
        h.update(self.keys[r]);
        h.update((x as u32).to_le_bytes());
        let d = h.finalize();
        u32::from_le_bytes(d[..4].try_into().unwrap()) as u64 & ((1u64 << self.half) - 1)
    }

    fn encrypt(&self, v: u64) -> u64 {
        let mask = (1u64 << self.half) - 1;
        let (mut l, mut r) = (v >> self.half, v & mask);
        for k in 0..ROUNDS {
            (l, r) = (r, l ^ self.round(k, r));
        }
        (l << self.half) | r
    }

    /// The block searched at step `step` (0-based).
    pub fn block(&self, step: u64) -> u64 {
        assert!(step < self.len(), "step {step} is past the last block");
        if self.bits == 0 {
            return 0;
        }
        let mut v = step;
        loop {
            v = self.encrypt(v);
            if v < self.len() {
                return v;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_a_permutation_for_every_small_width() {
        for bits in 0..=16 {
            let o = BlockOrder::new("test-seed", bits);
            let mut seen = vec![false; o.len() as usize];
            for step in 0..o.len() {
                let b = o.block(step) as usize;
                assert!(!seen[b], "bits {bits}: block {b} visited twice");
                seen[b] = true;
            }
        }
    }

    #[test]
    fn depends_on_seed_and_is_stable() {
        let a = BlockOrder::new("a", 30);
        let b = BlockOrder::new("b", 30);
        let first: Vec<u64> = (0..8).map(|s| a.block(s)).collect();
        assert_ne!(first, (0..8).map(|s| b.block(s)).collect::<Vec<_>>());
        assert_eq!(
            first,
            (0..8)
                .map(|s| BlockOrder::new("a", 30).block(s))
                .collect::<Vec<_>>()
        );
        assert!(first.iter().all(|&x| x < 1 << 30));
        // Pinned so any change to the construction shows up as a failing test, not a silent
        // break of every published ledger.
        assert_eq!(BlockOrder::new("bombe-v1", 30).block(0), PINNED_STEP0);
    }

    const PINNED_STEP0: u64 = 646_528_987;
}
