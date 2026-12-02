// SPDX-License-Identifier: AGPL-3.0-only
//! Arithmetic and data for the Bombe engine: our own secp256k1 field and point code (the bit-exact
//! reference the CUDA kernel is checked against), hash160, P2PKH address decoding, a 256-bit key
//! type and the Bitcoin puzzle table.

pub mod field;
pub mod point;

use ripemd::Ripemd160;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fmt;

pub use field::{batch_invert, Fe};
pub use point::{mul_g, Affine, Jacobian, G};

/// An unsigned 256-bit integer, four little-endian u64 limbs. Keys, ranges and block starts.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct U256(pub [u64; 4]);

impl U256 {
    pub const ZERO: U256 = U256([0; 4]);
    pub const ONE: U256 = U256([1, 0, 0, 0]);

    pub const fn from_u64(v: u64) -> U256 {
        U256([v, 0, 0, 0])
    }

    pub const fn from_u128(v: u128) -> U256 {
        U256([v as u64, (v >> 64) as u64, 0, 0])
    }

    /// 2^bits, bits < 256.
    pub fn pow2(bits: u32) -> U256 {
        assert!(bits < 256);
        let mut l = [0u64; 4];
        l[(bits / 64) as usize] = 1u64 << (bits % 64);
        U256(l)
    }

    pub fn is_zero(&self) -> bool {
        self.0 == [0; 4]
    }

    pub fn bit(&self, i: u32) -> bool {
        (self.0[(i / 64) as usize] >> (i % 64)) & 1 == 1
    }

    /// Number of significant bits (0 for zero).
    pub fn bit_len(&self) -> u32 {
        for i in (0..4).rev() {
            if self.0[i] != 0 {
                return 64 * i as u32 + 64 - self.0[i].leading_zeros();
            }
        }
        0
    }

    pub fn checked_add(&self, o: &U256) -> Option<U256> {
        let mut r = [0u64; 4];
        let mut carry = false;
        for (i, limb) in r.iter_mut().enumerate() {
            let (v1, c1) = self.0[i].overflowing_add(o.0[i]);
            let (v2, c2) = v1.overflowing_add(carry as u64);
            *limb = v2;
            carry = c1 || c2;
        }
        (!carry).then_some(U256(r))
    }

    pub fn checked_sub(&self, o: &U256) -> Option<U256> {
        let mut r = [0u64; 4];
        let mut borrow = false;
        for (i, limb) in r.iter_mut().enumerate() {
            let (v1, b1) = self.0[i].overflowing_sub(o.0[i]);
            let (v2, b2) = v1.overflowing_sub(borrow as u64);
            *limb = v2;
            borrow = b1 || b2;
        }
        (!borrow).then_some(U256(r))
    }

    /// self + v; panics on overflow past 2^256, which no puzzle range comes near.
    pub fn plus(&self, v: u64) -> U256 {
        self.checked_add(&U256::from_u64(v)).expect("U256 overflow")
    }

    /// The low 64 bits when the value fits, else None.
    pub fn to_u64(&self) -> Option<u64> {
        (self.0[1] == 0 && self.0[2] == 0 && self.0[3] == 0).then_some(self.0[0])
    }

    pub fn to_be_bytes(&self) -> [u8; 32] {
        let mut b = [0u8; 32];
        for i in 0..4 {
            b[24 - 8 * i..32 - 8 * i].copy_from_slice(&self.0[i].to_be_bytes());
        }
        b
    }

    /// Up to 64 hex digits, optional 0x prefix.
    pub fn from_hex(s: &str) -> Result<U256, String> {
        let h = s.strip_prefix("0x").unwrap_or(s);
        if h.is_empty() || h.len() > 64 || !h.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(format!("not a 256-bit hex number: {s:?}"));
        }
        let padded = format!("{h:0>64}");
        let mut l = [0u64; 4];
        for (i, limb) in l.iter_mut().enumerate() {
            let at = 64 - 16 * (i + 1);
            *limb = u64::from_str_radix(&padded[at..at + 16], 16).unwrap();
        }
        Ok(U256(l))
    }

    /// 64 lowercase hex digits.
    pub fn to_hex(&self) -> String {
        hex(&self.to_be_bytes())
    }
}

impl Ord for U256 {
    fn cmp(&self, o: &Self) -> Ordering {
        for i in (0..4).rev() {
            match self.0[i].cmp(&o.0[i]) {
                Ordering::Equal => continue,
                other => return other,
            }
        }
        Ordering::Equal
    }
}
impl PartialOrd for U256 {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}

impl fmt::Display for U256 {
    /// 0x-prefixed hex without leading zeros.
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        let h = self.to_hex();
        let t = h.trim_start_matches('0');
        write!(f, "0x{}", if t.is_empty() { "0" } else { t })
    }
}
impl fmt::Debug for U256 {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// RIPEMD-160(SHA-256(data)): what a P2PKH address commits to.
pub fn hash160(data: &[u8]) -> [u8; 20] {
    Ripemd160::digest(Sha256::digest(data)).into()
}

pub fn leading_zero_bits(h: &[u8; 20]) -> u32 {
    let mut n = 0;
    for b in h {
        if *b == 0 {
            n += 8;
        } else {
            return n + b.leading_zeros();
        }
    }
    n
}

/// The hash160 inside a mainnet P2PKH address (version byte 0x00), checksum verified.
pub fn address_hash160(addr: &str) -> Result<[u8; 20], String> {
    let v = bs58::decode(addr)
        .with_check(Some(0x00))
        .into_vec()
        .map_err(|e| format!("bad P2PKH address {addr:?}: {e}"))?;
    match v.len() {
        21 => Ok(v[1..].try_into().unwrap()),
        _ => Err(format!(
            "bad P2PKH address {addr:?}: payload is {} bytes",
            v.len()
        )),
    }
}

/// Compressed public key hash160 of a key, the value the search compares.
pub fn key_hash160(k: &U256) -> Option<[u8; 20]> {
    mul_g(k).map(|p| hash160(&p.compress()))
}

#[derive(Deserialize, Clone, Debug, PartialEq)]
pub struct Puzzle {
    pub n: u32,
    pub address: String,
    pub sats: u64,
    pub solved: bool,
}

impl Puzzle {
    pub fn hash160(&self) -> Result<[u8; 20], String> {
        address_hash160(&self.address)
    }

    /// First key of the range [2^(n-1), 2^n).
    pub fn range_start(&self) -> U256 {
        U256::pow2(self.n - 1)
    }

    /// A key may be printed only for a puzzle that is solved AND empty. A stale table can only
    /// err towards secrecy: puzzles go from open to solved, never back.
    pub fn key_is_public(&self) -> bool {
        self.solved && self.sats == 0
    }
}

/// Snapshot of the on-chain table, copied from site/src/data/puzzles.json so the engine builds on
/// its own on a GPU host. Addresses never change; `--table` loads a fresher snapshot.
pub const BUILTIN_TABLE: &str = include_str!("../../../data/puzzles.json");

pub fn load_table(json: &str) -> Result<Vec<Puzzle>, String> {
    #[derive(Deserialize)]
    struct Table {
        puzzles: Vec<Puzzle>,
    }
    let t: Table = serde_json::from_str(json).map_err(|e| format!("puzzle table: {e}"))?;
    for (i, p) in t.puzzles.iter().enumerate() {
        if p.n as usize != i + 1 {
            return Err(format!(
                "puzzle table: entry {i} is #{}, expected #{}",
                p.n,
                i + 1
            ));
        }
    }
    Ok(t.puzzles)
}

pub fn find_puzzle(table: &[Puzzle], n: u32) -> Result<&Puzzle, String> {
    table
        .iter()
        .find(|p| p.n == n)
        .ok_or(format!("no puzzle #{n} in the table"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash160_of_g_is_puzzle_1() {
        let t = load_table(BUILTIN_TABLE).unwrap();
        assert_eq!(t.len(), 160);
        assert_eq!(
            hex(&hash160(&G.compress())),
            "751e76e8199196d454941c45d1b3a323f1433bd6"
        );
        assert_eq!(t[0].hash160().unwrap(), hash160(&G.compress()));
    }

    #[test]
    fn address_decoding_rejects_bad_checksums() {
        assert!(address_hash160("1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH").is_ok());
        assert!(address_hash160("1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMJ").is_err());
        assert!(address_hash160("3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy").is_err()); // P2SH
        let t = load_table(BUILTIN_TABLE).unwrap();
        for p in &t {
            p.hash160().unwrap();
        }
    }

    #[test]
    fn u256_basics() {
        let a = U256::from_hex("0x1_0000".replace('_', "").as_str()).unwrap();
        assert_eq!(a, U256::from_u64(0x10000));
        assert_eq!(U256::pow2(70).to_string(), "0x400000000000000000");
        assert_eq!(U256::pow2(70).bit_len(), 71);
        let m = U256([u64::MAX; 4]);
        assert!(m.checked_add(&U256::ONE).is_none());
        assert!(U256::ZERO.checked_sub(&U256::ONE).is_none());
        assert_eq!(m.checked_sub(&m).unwrap(), U256::ZERO);
        assert!(U256::pow2(64) > U256::from_u64(u64::MAX));
        assert_eq!(U256::from_hex(&m.to_hex()).unwrap(), m);
        assert!(U256::from_hex("").is_err() && U256::from_hex("xyz").is_err());
    }
}
