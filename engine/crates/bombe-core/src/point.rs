// SPDX-License-Identifier: AGPL-3.0-only
//! secp256k1 points (y^2 = x^3 + 7). Affine points carry the search; Jacobian points only build
//! start points by scalar multiplication, which is variable time because every key it is used on
//! (a lane start, a table entry, a share) is public.

use crate::field::Fe;
use crate::U256;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Affine {
    pub x: Fe,
    pub y: Fe,
}

pub const G: Affine = Affine {
    x: Fe::from_limbs_unchecked([
        0x59F2_815B_16F8_1798,
        0x029B_FCDB_2DCE_28D9,
        0x55A0_6295_CE87_0B07,
        0x79BE_667E_F9DC_BBAC,
    ]),
    y: Fe::from_limbs_unchecked([
        0x9C47_D08F_FB10_D4B8,
        0xFD17_B448_A685_5419,
        0x5DA4_FBFC_0E11_08A8,
        0x483A_DA77_26A3_C465,
    ]),
};

impl Affine {
    pub fn neg(&self) -> Affine {
        Affine {
            x: self.x,
            y: -self.y,
        }
    }

    /// SEC1 compressed: 0x02 for even y, 0x03 for odd y, then x big-endian.
    pub fn compress(&self) -> [u8; 33] {
        let mut out = [0u8; 33];
        out[0] = 2 | self.y.is_odd() as u8;
        out[1..].copy_from_slice(&self.x.to_be_bytes());
        out
    }

    /// self + q given `inv` = 1 / (q.x - self.x). Requires q.x != self.x (no doubling, no
    /// infinity); the group algorithm guarantees that. Sharing `inv` is what makes self - q
    /// (q negated keeps the same x) cost one multiplication less than a fresh addition.
    pub fn add_with_inv(&self, q: &Affine, inv: Fe) -> Affine {
        let lam = (q.y - self.y) * inv;
        let x = lam.sqr() - self.x - q.x;
        let y = lam * (self.x - x) - self.y;
        Affine { x, y }
    }

    pub fn is_on_curve(&self) -> bool {
        self.y.sqr() == self.x.sqr() * self.x + Fe::from_limbs_unchecked([7, 0, 0, 0])
    }
}

/// Jacobian (X, Y, Z) means affine (X/Z^2, Y/Z^3); Z = 0 is the point at infinity.
#[derive(Clone, Copy, Debug)]
pub struct Jacobian {
    pub x: Fe,
    pub y: Fe,
    pub z: Fe,
}

impl Jacobian {
    pub const INFINITY: Jacobian = Jacobian {
        x: Fe::ONE,
        y: Fe::ONE,
        z: Fe::ZERO,
    };

    pub fn from_affine(p: &Affine) -> Jacobian {
        Jacobian {
            x: p.x,
            y: p.y,
            z: Fe::ONE,
        }
    }

    pub fn is_infinity(&self) -> bool {
        self.z.is_zero()
    }

    pub fn double(&self) -> Jacobian {
        if self.is_infinity() || self.y.is_zero() {
            return Jacobian::INFINITY;
        }
        let y2 = self.y.sqr();
        let s = (self.x * y2).add4();
        let m = {
            let x2 = self.x.sqr();
            x2 + x2 + x2
        };
        let x3 = m.sqr() - (s + s);
        let y4_8 = {
            let y4 = y2.sqr();
            let y4_2 = y4 + y4;
            let y4_4 = y4_2 + y4_2;
            y4_4 + y4_4
        };
        let y3 = m * (s - x3) - y4_8;
        let z3 = (self.y * self.z) + (self.y * self.z);
        Jacobian {
            x: x3,
            y: y3,
            z: z3,
        }
    }

    /// self + q with q affine. Handles every special case: this path builds start points.
    pub fn add_affine(&self, q: &Affine) -> Jacobian {
        if self.is_infinity() {
            return Jacobian::from_affine(q);
        }
        let z2 = self.z.sqr();
        let u2 = q.x * z2;
        let s2 = q.y * z2 * self.z;
        let h = u2 - self.x;
        let r = s2 - self.y;
        if h.is_zero() {
            return if r.is_zero() {
                self.double()
            } else {
                Jacobian::INFINITY
            };
        }
        let h2 = h.sqr();
        let h3 = h2 * h;
        let xh2 = self.x * h2;
        let x3 = r.sqr() - h3 - (xh2 + xh2);
        let y3 = r * (xh2 - x3) - self.y * h3;
        let z3 = self.z * h;
        Jacobian {
            x: x3,
            y: y3,
            z: z3,
        }
    }

    pub fn to_affine(&self) -> Option<Affine> {
        if self.is_infinity() {
            return None;
        }
        let zi = self.z.inv();
        let zi2 = zi.sqr();
        Some(Affine {
            x: self.x * zi2,
            y: self.y * zi2 * zi,
        })
    }
}

impl Fe {
    fn add4(self) -> Fe {
        let d = self + self;
        d + d
    }
}

/// k * p by double-and-add from the top bit. None when the result is infinity (k = 0 or a
/// multiple of the group order). Variable time: only ever used on public scalars.
pub fn mul(k: &U256, p: &Affine) -> Option<Affine> {
    let mut acc = Jacobian::INFINITY;
    for i in (0..k.bit_len()).rev() {
        acc = acc.double();
        if k.bit(i) {
            acc = acc.add_affine(p);
        }
    }
    acc.to_affine()
}

pub fn mul_g(k: &U256) -> Option<Affine> {
    mul(k, &G)
}

#[cfg(test)]
mod tests {
    use super::*;
    use k256::elliptic_curve::sec1::ToEncodedPoint;
    use k256::elliptic_curve::PrimeField;
    use k256::{ProjectivePoint, Scalar};

    fn rng(state: &mut u64) -> u64 {
        *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = *state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn k_point(k: &U256) -> ProjectivePoint {
        let s = Scalar::from_repr(k.to_be_bytes().into()).unwrap();
        ProjectivePoint::GENERATOR * s
    }

    fn k_compressed(p: &ProjectivePoint) -> [u8; 33] {
        p.to_affine()
            .to_encoded_point(true)
            .as_bytes()
            .try_into()
            .unwrap()
    }

    #[test]
    fn g_is_on_curve() {
        assert!(G.is_on_curve());
        assert_eq!(k_compressed(&ProjectivePoint::GENERATOR), G.compress());
    }

    #[test]
    fn scalar_mult_matches_k256_on_random_scalars() {
        let mut s = 7u64;
        for i in 0..3000u64 {
            // A spread of sizes: puzzle-sized keys and full 256-bit ones (always below n here:
            // the top limb is masked under n's top limb).
            let bits = [8u32, 64, 71, 135, 255][(i % 5) as usize];
            let mut l = [
                rng(&mut s),
                rng(&mut s),
                rng(&mut s),
                rng(&mut s) & 0x7FFF_FFFF_FFFF_FFFF,
            ];
            for (j, limb) in l.iter_mut().enumerate() {
                let lo = 64 * j as u32;
                if lo >= bits {
                    *limb = 0;
                } else if bits - lo < 64 {
                    *limb &= (1u64 << (bits - lo)) - 1;
                }
            }
            let k = U256(l);
            if k.is_zero() {
                continue;
            }
            let ours = mul_g(&k).unwrap();
            assert!(ours.is_on_curve());
            assert_eq!(ours.compress(), k_compressed(&k_point(&k)), "k = {k}");
        }
    }

    #[test]
    fn small_scalars_and_special_cases() {
        for k in 1..200u64 {
            let k = U256::from_u64(k);
            assert_eq!(mul_g(&k).unwrap().compress(), k_compressed(&k_point(&k)));
        }
        assert!(mul_g(&U256::ZERO).is_none());
        // n * G is infinity, (n - 1) * G = -G: exercises the H = 0 branches.
        let n = U256::from_hex("FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141")
            .unwrap();
        assert!(mul_g(&n).is_none());
        let nm1 = n.checked_sub(&U256::ONE).unwrap();
        assert_eq!(mul_g(&nm1).unwrap(), G.neg());
        let dbl = Jacobian::from_affine(&G)
            .add_affine(&G)
            .to_affine()
            .unwrap();
        assert_eq!(dbl, mul_g(&U256::from_u64(2)).unwrap());
        assert!(Jacobian::from_affine(&G).add_affine(&G.neg()).is_infinity());
    }

    #[test]
    fn add_with_inv_matches_k256() {
        let mut s = 11u64;
        for _ in 0..1000 {
            let a = U256([rng(&mut s), rng(&mut s), 0, 0]);
            let b = U256([rng(&mut s), rng(&mut s) >> 1, 0, 0]);
            let (pa, pb) = (mul_g(&a).unwrap(), mul_g(&b).unwrap());
            let inv = (pb.x - pa.x).inv();
            let sum = pa.add_with_inv(&pb, inv);
            let diff = pa.add_with_inv(&pb.neg(), inv);
            assert_eq!(sum.compress(), k_compressed(&(k_point(&a) + k_point(&b))));
            assert_eq!(diff.compress(), k_compressed(&(k_point(&a) - k_point(&b))));
        }
    }
}
