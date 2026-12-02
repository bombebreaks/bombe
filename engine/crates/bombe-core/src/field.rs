// SPDX-License-Identifier: AGPL-3.0-only
//! The secp256k1 base field, p = 2^256 - 2^32 - 977, on four little-endian u64 limbs.
//!
//! Every value is kept canonical (< p) after every operation, so equality is limb equality and
//! the CUDA kernel can compare its limbs against these bit for bit.

use std::ops::{Add, Mul, Neg, Sub};

/// p, little-endian limbs.
pub const P: [u64; 4] = [0xFFFF_FFFE_FFFF_FC2F, u64::MAX, u64::MAX, u64::MAX];
/// 2^256 mod p = 2^32 + 977. Folding the high half of a product multiplies it by this.
pub const C: u64 = 0x1_0000_03D1;
/// p - 2, the Fermat inversion exponent.
const P_MINUS_2: [u64; 4] = [0xFFFF_FFFE_FFFF_FC2D, u64::MAX, u64::MAX, u64::MAX];

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub struct Fe(pub(crate) [u64; 4]);

fn ge_p(r: &[u64; 4]) -> bool {
    r[3] == u64::MAX && r[2] == u64::MAX && r[1] == u64::MAX && r[0] >= P[0]
}

/// r += C mod 2^256. Because -p == C (mod 2^256), this is also "r -= p" when r >= p.
fn add_c(r: &mut [u64; 4]) {
    let (v, mut carry) = r[0].overflowing_add(C);
    r[0] = v;
    for limb in r.iter_mut().skip(1) {
        if !carry {
            break;
        }
        (*limb, carry) = limb.overflowing_add(1);
    }
}

/// r -= C mod 2^256, which is "r += p" after a borrow.
fn sub_c(r: &mut [u64; 4]) {
    let (v, mut borrow) = r[0].overflowing_sub(C);
    r[0] = v;
    for limb in r.iter_mut().skip(1) {
        if !borrow {
            break;
        }
        (*limb, borrow) = limb.overflowing_sub(1);
    }
}

impl Fe {
    pub const ZERO: Fe = Fe([0; 4]);
    pub const ONE: Fe = Fe([1, 0, 0, 0]);

    /// Caller guarantees `l < p`; used for curve constants.
    pub const fn from_limbs_unchecked(l: [u64; 4]) -> Fe {
        Fe(l)
    }

    pub fn from_limbs(l: [u64; 4]) -> Option<Fe> {
        (!ge_p(&l)).then_some(Fe(l))
    }

    pub fn limbs(&self) -> [u64; 4] {
        self.0
    }

    pub fn from_be_bytes(b: &[u8; 32]) -> Option<Fe> {
        let mut l = [0u64; 4];
        for (i, limb) in l.iter_mut().enumerate() {
            let at = 32 - 8 * (i + 1);
            *limb = u64::from_be_bytes(b[at..at + 8].try_into().unwrap());
        }
        Fe::from_limbs(l)
    }

    pub fn to_be_bytes(&self) -> [u8; 32] {
        let mut b = [0u8; 32];
        for i in 0..4 {
            let at = 32 - 8 * (i + 1);
            b[at..at + 8].copy_from_slice(&self.0[i].to_be_bytes());
        }
        b
    }

    pub fn is_zero(&self) -> bool {
        self.0 == [0; 4]
    }

    pub fn is_odd(&self) -> bool {
        self.0[0] & 1 == 1
    }

    pub fn sqr(self) -> Fe {
        self * self
    }

    /// Fermat: a^(p-2). Returns 0 for 0. Not constant time; every value we invert is public.
    pub fn inv(self) -> Fe {
        let mut r = Fe::ONE;
        for i in (0..256).rev() {
            r = r.sqr();
            if (P_MINUS_2[i / 64] >> (i % 64)) & 1 == 1 {
                r = r * self;
            }
        }
        r
    }

    /// 512-bit t (little-endian) mod p, using 2^256 == C.
    fn reduce(t: [u64; 8]) -> Fe {
        // r = t_lo + t_hi * C. Each step adds < 2^64 + 2^97, so the carry stays below 2^34.
        let mut r = [0u64; 4];
        let mut carry: u128 = 0;
        for i in 0..4 {
            let v = t[i] as u128 + (t[i + 4] as u128) * (C as u128) + carry;
            r[i] = v as u64;
            carry = v >> 64;
        }
        // Fold the carry (< 2^34) again: carry * C < 2^67.
        let mut acc = carry * (C as u128);
        for limb in r.iter_mut() {
            acc += *limb as u128;
            *limb = acc as u64;
            acc >>= 64;
        }
        if acc != 0 {
            // Wrapped past 2^256, so r is now tiny and adding C cannot wrap again.
            add_c(&mut r);
        }
        if ge_p(&r) {
            add_c(&mut r);
        }
        Fe(r)
    }
}

impl Add for Fe {
    type Output = Fe;
    fn add(self, o: Fe) -> Fe {
        let mut r = [0u64; 4];
        let mut acc: u128 = 0;
        for (i, limb) in r.iter_mut().enumerate() {
            acc += self.0[i] as u128 + o.0[i] as u128;
            *limb = acc as u64;
            acc >>= 64;
        }
        // a + b < 2p, so one subtraction of p is enough; with a carry out the true sum is
        // 2^256 + r and the reduced value r + C is below p, so add_c cannot wrap.
        if acc != 0 || ge_p(&r) {
            add_c(&mut r);
        }
        Fe(r)
    }
}

impl Sub for Fe {
    type Output = Fe;
    fn sub(self, o: Fe) -> Fe {
        let mut r = [0u64; 4];
        let mut borrow = false;
        for (i, limb) in r.iter_mut().enumerate() {
            let (v1, b1) = self.0[i].overflowing_sub(o.0[i]);
            let (v2, b2) = v1.overflowing_sub(borrow as u64);
            *limb = v2;
            borrow = b1 || b2;
        }
        if borrow {
            sub_c(&mut r);
        }
        Fe(r)
    }
}

impl Neg for Fe {
    type Output = Fe;
    fn neg(self) -> Fe {
        Fe::ZERO - self
    }
}

impl Mul for Fe {
    type Output = Fe;
    fn mul(self, o: Fe) -> Fe {
        let mut t = [0u64; 8];
        for i in 0..4 {
            let mut carry: u128 = 0;
            for j in 0..4 {
                let v = t[i + j] as u128 + (self.0[i] as u128) * (o.0[j] as u128) + carry;
                t[i + j] = v as u64;
                carry = v >> 64;
            }
            t[i + 4] = carry as u64;
        }
        Fe::reduce(t)
    }
}

/// Montgomery's trick: replaces every element with its inverse using one field inversion and
/// 3(n-1) multiplications. Every element must be non-zero: a zero would silently poison every
/// inverse of the batch (and so skip a whole group of keys), so it panics instead. One check on
/// the product covers every element, and every special case of the group algorithm (doubling,
/// infinity) shows up here as a zero x-difference, so the search fails closed.
pub fn batch_invert(xs: &mut [Fe], prefix: &mut Vec<Fe>) {
    if xs.is_empty() {
        return;
    }
    prefix.clear();
    let mut acc = Fe::ONE;
    for x in xs.iter() {
        acc = acc * *x;
        prefix.push(acc);
    }
    assert!(!acc.is_zero(), "batch_invert: zero element");
    // inv = 1 / (x0 * .. * xi) while walking down.
    let mut inv = acc.inv();
    for i in (1..xs.len()).rev() {
        let xi = xs[i];
        xs[i] = inv * prefix[i - 1];
        inv = inv * xi;
    }
    xs[0] = inv;
}

#[cfg(test)]
mod tests {
    use super::*;
    use k256::FieldElement as KFe;

    pub(crate) struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            // splitmix64
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^ (z >> 31)
        }
        fn fe(&mut self) -> Fe {
            loop {
                // Mix in edge-heavy limbs so carries and the p boundary get exercised.
                let l = [0, 1, 2, 3].map(|_| match self.next() % 8 {
                    0 => u64::MAX,
                    1 => 0,
                    _ => self.next(),
                });
                if let Some(f) = Fe::from_limbs(l) {
                    return f;
                }
            }
        }
    }

    fn k(f: Fe) -> KFe {
        KFe::from_bytes(&f.to_be_bytes().into()).unwrap()
    }
    fn back(f: KFe) -> [u8; 32] {
        f.normalize().to_bytes().into()
    }

    #[test]
    fn matches_k256_on_random_values() {
        let mut rng = Rng(1);
        let pm1 = Fe::from_limbs([P[0] - 1, P[1], P[2], P[3]]).unwrap();
        let mut edge = vec![Fe::ZERO, Fe::ONE, pm1, Fe([C, 0, 0, 0])];
        for _ in 0..5000 {
            edge.push(rng.fe());
        }
        for w in edge.windows(2) {
            let (a, b) = (w[0], w[1]);
            assert_eq!((a + b).to_be_bytes(), back(k(a) + k(b)), "add");
            assert_eq!((a - b).to_be_bytes(), back(k(a) + k(b).negate(1)), "sub");
            assert_eq!((-a).to_be_bytes(), back(k(a).negate(1)), "neg");
            assert_eq!((a * b).to_be_bytes(), back(k(a) * k(b)), "mul");
            assert_eq!(a.sqr().to_be_bytes(), back(k(a).square()), "sqr");
            if !a.is_zero() {
                assert_eq!(a.inv().to_be_bytes(), back(k(a).invert().unwrap()), "inv");
                assert_eq!(a * a.inv(), Fe::ONE);
            }
            assert!(!ge_p(&(a * b).0) && !ge_p(&(a + b).0) && !ge_p(&(a - b).0));
        }
        assert_eq!(pm1 + Fe::ONE, Fe::ZERO);
        assert_eq!(Fe::ZERO - Fe::ONE, pm1);
        assert_eq!(pm1 * pm1, Fe::ONE);
    }

    #[test]
    fn byte_round_trip_and_range() {
        let mut rng = Rng(2);
        for _ in 0..1000 {
            let a = rng.fe();
            assert_eq!(Fe::from_be_bytes(&a.to_be_bytes()), Some(a));
        }
        assert!(Fe::from_limbs(P).is_none());
    }

    #[test]
    fn batch_inversion_matches_single() {
        let mut rng = Rng(3);
        let mut prefix = Vec::new();
        for n in [1usize, 2, 3, 7, 64, 513, 1025] {
            let xs: Vec<Fe> = (0..n).map(|_| rng.fe()).filter(|x| !x.is_zero()).collect();
            let mut inv = xs.clone();
            batch_invert(&mut inv, &mut prefix);
            for (x, i) in xs.iter().zip(&inv) {
                assert_eq!(*i, x.inv());
                assert_eq!(*x * *i, Fe::ONE);
            }
        }
        batch_invert(&mut [], &mut prefix);
    }

    #[test]
    #[should_panic(expected = "zero element")]
    fn batch_inversion_refuses_a_zero() {
        batch_invert(&mut [Fe::ONE, Fe::ZERO, Fe::ONE], &mut Vec::new());
    }
}
