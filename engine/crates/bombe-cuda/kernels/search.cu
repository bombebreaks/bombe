// SPDX-License-Identifier: AGPL-3.0-only
//
// The Bombe search kernel. It covers exactly the same keys and reports exactly the same shares
// as `bombe_search::cpu::CpuBackend` (the reference): for every lane of a block it walks the
// same groups of 2*GROUP_M+1 keys around a centre, with one batch inversion per group, hashes
// every key's compressed public key with hash160 = RIPEMD160(SHA256(.)), and reports a match or
// a share. `scripts/gpu-check.sh` is what proves it bit-exact on the GPU host.
//
// Arithmetic mirrors crates/bombe-core: the base field p = 2^256 - 2^32 - 977 on four
// little-endian 64-bit limbs with 128-bit products and the special-form reduction. 4x64-bit
// limbs are used, not 8x32-bit, so this file reads one-to-one against the Rust reference; the
// 8x32 split is the later speed upgrade (no result changes, only the carry plumbing).
//
// GROUP_M (half the group width, even) is set by build.rs with -DGROUP_M and is this backend's
// own tuning knob. It does NOT have to equal the CPU's m: the group width only sets how wide one
// batch inversion is, never which keys or shares a lane produces. The Rust host sizes the j*G
// table and the per-thread scratch from the same value.

// Only host_check.cpp (no -D) compiles this default; it mirrors build.rs so the host check runs
// the group width the GPU runs, and build.rs refuses to build when the two differ.
#ifndef GROUP_M
#define GROUP_M 512
#endif
#define GROUP_G (2ULL * GROUP_M + 1ULL)

typedef unsigned char u8;
typedef unsigned int u32;
typedef unsigned long long u64;
typedef unsigned __int128 u128;

// ------------------------------------------------------------------ field ---
// Fe is one field element, four little-endian limbs, always kept canonical (< p), so equality
// is limb equality and these limbs match the Rust reference bit for bit.
struct Fe { u64 n[4]; };
struct Affine { Fe x; Fe y; };

__device__ __constant__ u64 P[4] = {0xFFFFFFFEFFFFFC2FULL, 0xFFFFFFFFFFFFFFFFULL,
                                    0xFFFFFFFFFFFFFFFFULL, 0xFFFFFFFFFFFFFFFFULL};
// 2^256 mod p = 2^32 + 977. Folding the high half of a 512-bit product multiplies it by this.
#define FE_C 0x1000003D1ULL

// secp256k1 generator G, little-endian limbs (identical to bombe_core::point::G).
__device__ __constant__ Affine GEN = {
    {{0x59F2815B16F81798ULL, 0x029BFCDB2DCE28D9ULL, 0x55A06295CE870B07ULL, 0x79BE667EF9DCBBACULL}},
    {{0x9C47D08FFB10D4B8ULL, 0xFD17B448A6855419ULL, 0x5DA4FBFC0E1108A8ULL, 0x483ADA7726A3C465ULL}}};

__device__ __forceinline__ bool fe_ge_p(const u64 r[4]) {
    return r[3] == 0xFFFFFFFFFFFFFFFFULL && r[2] == 0xFFFFFFFFFFFFFFFFULL &&
           r[1] == 0xFFFFFFFFFFFFFFFFULL && r[0] >= P[0];
}

// r += FE_C mod 2^256. Because -p == FE_C (mod 2^256), this is also "r -= p" when r >= p.
// Carry chain: limb 0 may carry; the carry walks up and stops at the first limb that does not
// overflow (every higher limb of p is all-ones, so a +1 there both clears it and carries on).
__device__ __forceinline__ void fe_add_c(u64 r[4]) {
    u64 c;
    r[0] = r[0] + FE_C; c = (r[0] < FE_C);
    r[1] = r[1] + c;    c = (r[1] < c);
    r[2] = r[2] + c;    c = (r[2] < c);
    r[3] = r[3] + c;
}

// r -= FE_C mod 2^256, i.e. "r += p" after a borrow.
__device__ __forceinline__ void fe_sub_c(u64 r[4]) {
    u64 b;
    u64 t = r[0] - FE_C; b = (r[0] < FE_C); r[0] = t;
    t = r[1] - b; u64 b2 = (r[1] < b); r[1] = t; b = b2;
    t = r[2] - b; b2 = (r[2] < b); r[2] = t; b = b2;
    r[3] = r[3] - b;
}

__device__ __forceinline__ Fe fe_add(const Fe a, const Fe b) {
    Fe r; u128 acc = 0;
    #pragma unroll
    for (int i = 0; i < 4; i++) { acc += (u128)a.n[i] + b.n[i]; r.n[i] = (u64)acc; acc >>= 64; }
    // a + b < 2p: one subtraction of p is enough. A carry out means the true sum is 2^256 + r,
    // and r + FE_C is then below p, so fe_add_c cannot wrap again.
    if (acc != 0 || fe_ge_p(r.n)) fe_add_c(r.n);
    return r;
}

__device__ __forceinline__ Fe fe_sub(const Fe a, const Fe b) {
    Fe r; u64 borrow = 0;
    #pragma unroll
    for (int i = 0; i < 4; i++) {
        u64 d = a.n[i] - b.n[i]; u64 b1 = (a.n[i] < b.n[i]);
        u64 d2 = d - borrow;     u64 b2 = (d < borrow);
        r.n[i] = d2; borrow = b1 | b2;
    }
    if (borrow) fe_sub_c(r.n);
    return r;
}

// 512-bit t (little-endian, 8 limbs) mod p, using 2^256 == FE_C. Same two-fold reduction as the
// Rust reference: r = t_lo + t_hi*C (carry < 2^34), then fold that carry again (< 2^67), then at
// most one more conditional correction.
__device__ __forceinline__ Fe fe_reduce(const u64 t[8]) {
    u64 r[4]; u128 carry = 0;
    #pragma unroll
    for (int i = 0; i < 4; i++) {
        u128 v = (u128)t[i] + (u128)t[i + 4] * (u128)FE_C + carry;
        r[i] = (u64)v; carry = v >> 64;
    }
    u128 acc = carry * (u128)FE_C;
    #pragma unroll
    for (int i = 0; i < 4; i++) { acc += r[i]; r[i] = (u64)acc; acc >>= 64; }
    if (acc != 0) fe_add_c(r);       // wrapped past 2^256; r is now tiny, cannot wrap again
    if (fe_ge_p(r)) fe_add_c(r);
    Fe out; out.n[0] = r[0]; out.n[1] = r[1]; out.n[2] = r[2]; out.n[3] = r[3]; return out;
}

__device__ __forceinline__ Fe fe_mul(const Fe a, const Fe b) {
    u64 t[8];
    #pragma unroll
    for (int i = 0; i < 8; i++) t[i] = 0;
    #pragma unroll
    for (int i = 0; i < 4; i++) {
        u128 carry = 0;
        #pragma unroll
        for (int j = 0; j < 4; j++) {
            u128 v = (u128)t[i + j] + (u128)a.n[i] * (u128)b.n[j] + carry;
            t[i + j] = (u64)v; carry = v >> 64;
        }
        t[i + 4] = (u64)carry;
    }
    return fe_reduce(t);
}

__device__ __forceinline__ Fe fe_sqr(const Fe a) { return fe_mul(a, a); }

__device__ __forceinline__ bool fe_is_zero(const Fe a) {
    return (a.n[0] | a.n[1] | a.n[2] | a.n[3]) == 0;
}

// Fermat inverse a^(p-2). p-2 = 0xFFFFFFFFFFFFFFFF...FFFFFFFEFFFFFC2D. Variable time, which is
// fine: every value inverted here (the batch-inversion product) comes from public keys.
__device__ Fe fe_inv(const Fe a) {
    const u64 e[4] = {0xFFFFFFFEFFFFFC2DULL, 0xFFFFFFFFFFFFFFFFULL,
                      0xFFFFFFFFFFFFFFFFULL, 0xFFFFFFFFFFFFFFFFULL};
    Fe r; r.n[0] = 1; r.n[1] = r.n[2] = r.n[3] = 0;
    for (int i = 255; i >= 0; i--) {
        r = fe_sqr(r);
        if ((e[i >> 6] >> (i & 63)) & 1ULL) r = fe_mul(r, a);
    }
    return r;
}

// --------------------------------------------------------------- u256 keys ---
// A key is four little-endian limbs, like bombe_core::U256. Keys stay well below 2^104 here, so
// adding a u64 never touches the top limbs beyond a short carry.
__device__ __forceinline__ void key_add_u64(u64 k[4], u64 v) {
    u64 s = k[0] + v; u64 c = (s < k[0]); k[0] = s;
    s = k[1] + c; c = (s < c); k[1] = s;
    s = k[2] + c; c = (s < c); k[2] = s;
    k[3] = k[3] + c;
}

__device__ __forceinline__ bool key_bit(const u64 k[4], int i) {
    return (k[i >> 6] >> (i & 63)) & 1ULL;
}

// ------------------------------------------------------------------ points ---
// Affine C + Q given inv = 1/(Q.x - C.x); Q.x != C.x is guaranteed by the group layout (no
// doubling, no infinity for keys far below the group order). Sharing inv lets C - Q (Q negated,
// same x) reuse it. Identical to bombe_core::Affine::add_with_inv.
__device__ __forceinline__ Affine add_with_inv(const Affine C, const Affine Q, const Fe inv) {
    Fe lam = fe_mul(fe_sub(Q.y, C.y), inv);
    Fe x = fe_sub(fe_sub(fe_sqr(lam), C.x), Q.x);
    Fe y = fe_sub(fe_mul(lam, fe_sub(C.x, x)), C.y);
    Affine r; r.x = x; r.y = y; return r;
}

__device__ __forceinline__ Affine affine_neg(const Affine Q) {
    Affine r; r.x = Q.x; Fe z; z.n[0] = z.n[1] = z.n[2] = z.n[3] = 0; r.y = fe_sub(z, Q.y); return r;
}

// Jacobian point for the one scalar multiplication per lane (the lane's centre start point).
struct Jac { Fe x; Fe y; Fe z; };
__device__ __forceinline__ bool jac_is_inf(const Jac p) { return fe_is_zero(p.z); }

// Short-Weierstrass a = 0 doubling, matching bombe_core::point::Jacobian::double.
__device__ Jac jac_double(const Jac p) {
    Jac r;
    if (jac_is_inf(p) || fe_is_zero(p.y)) { r.x.n[0]=1;r.x.n[1]=r.x.n[2]=r.x.n[3]=0;
        r.y=r.x; r.z.n[0]=r.z.n[1]=r.z.n[2]=r.z.n[3]=0; return r; }
    Fe y2 = fe_sqr(p.y);
    Fe s = fe_mul(p.x, y2); s = fe_add(s, s); s = fe_add(s, s);          // 4*x*y^2
    Fe x2 = fe_sqr(p.x); Fe m = fe_add(fe_add(x2, x2), x2);              // 3*x^2
    Fe x3 = fe_sub(fe_sqr(m), fe_add(s, s));
    Fe y4 = fe_sqr(y2); Fe y4_2 = fe_add(y4, y4); Fe y4_4 = fe_add(y4_2, y4_2);
    Fe y4_8 = fe_add(y4_4, y4_4);
    Fe y3 = fe_sub(fe_mul(m, fe_sub(s, x3)), y4_8);
    Fe yz = fe_mul(p.y, p.z); Fe z3 = fe_add(yz, yz);
    r.x = x3; r.y = y3; r.z = z3; return r;
}

// Jacobian + affine, every special case handled (matches bombe_core).
__device__ Jac jac_add_affine(const Jac p, const Affine q) {
    if (jac_is_inf(p)) { Jac r; r.x=q.x; r.y=q.y; r.z.n[0]=1; r.z.n[1]=r.z.n[2]=r.z.n[3]=0; return r; }
    Fe z2 = fe_sqr(p.z);
    Fe u2 = fe_mul(q.x, z2);
    Fe s2 = fe_mul(fe_mul(q.y, z2), p.z);
    Fe h = fe_sub(u2, p.x);
    Fe rr = fe_sub(s2, p.y);
    if (fe_is_zero(h)) { if (fe_is_zero(rr)) return jac_double(p);
        Jac inf; inf.x.n[0]=1;inf.x.n[1]=inf.x.n[2]=inf.x.n[3]=0; inf.y=inf.x;
        inf.z.n[0]=inf.z.n[1]=inf.z.n[2]=inf.z.n[3]=0; return inf; }
    Fe h2 = fe_sqr(h); Fe h3 = fe_mul(h2, h); Fe xh2 = fe_mul(p.x, h2);
    Fe x3 = fe_sub(fe_sub(fe_sqr(rr), h3), fe_add(xh2, xh2));
    Fe y3 = fe_sub(fe_mul(rr, fe_sub(xh2, x3)), fe_mul(p.y, h3));
    Fe z3 = fe_mul(p.z, h);
    Jac r; r.x = x3; r.y = y3; r.z = z3; return r;
}

__device__ Affine jac_to_affine(const Jac p) {
    Fe zi = fe_inv(p.z); Fe zi2 = fe_sqr(zi);
    Affine r; r.x = fe_mul(p.x, zi2); r.y = fe_mul(fe_mul(p.y, zi2), zi); return r;
}

// k * G by double-and-add from the top bit. k is far below the group order here, so the result
// is never infinity. Variable time: k (a lane centre) is public.
__device__ Affine mul_g(const u64 k[4]) {
    Jac acc; acc.x.n[0]=1;acc.x.n[1]=acc.x.n[2]=acc.x.n[3]=0; acc.y=acc.x;
    acc.z.n[0]=acc.z.n[1]=acc.z.n[2]=acc.z.n[3]=0;             // INFINITY
    for (int i = 255; i >= 0; i--) {
        acc = jac_double(acc);
        if (key_bit(k, i)) acc = jac_add_affine(acc, GEN);
    }
    return jac_to_affine(acc);
}

// ----------------------------------------------------------- hash160 (33B) ---
// SHA-256 then RIPEMD-160, each on a single padded 64-byte block, specialised for the 33-byte
// compressed key and the 32-byte SHA-256 digest. Output is the standard 20-byte hash160, byte
// for byte as RustCrypto / bombe_core::hash160 produce it, so the target compares directly.

__device__ __forceinline__ u32 rotr(u32 x, int n) { return (x >> n) | (x << (32 - n)); }
__device__ __forceinline__ u32 rotl(u32 x, int n) { return (x << n) | (x >> (32 - n)); }

__device__ void sha256_33(const u8 in[33], u8 out[32]) {
    const u32 K[64] = {
        0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
        0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
        0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
        0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
        0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
        0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
        0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
        0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2};
    u8 msg[64];
    #pragma unroll
    for (int i = 0; i < 33; i++) msg[i] = in[i];
    msg[33] = 0x80;
    #pragma unroll
    for (int i = 34; i < 62; i++) msg[i] = 0;
    msg[62] = 0x01; msg[63] = 0x08;         // bit length 33*8 = 264 = 0x108, big-endian

    u32 w[64];
    #pragma unroll
    for (int i = 0; i < 16; i++)
        w[i] = ((u32)msg[4*i] << 24) | ((u32)msg[4*i+1] << 16) | ((u32)msg[4*i+2] << 8) | msg[4*i+3];
    #pragma unroll
    for (int i = 16; i < 64; i++) {
        u32 s0 = rotr(w[i-15],7) ^ rotr(w[i-15],18) ^ (w[i-15] >> 3);
        u32 s1 = rotr(w[i-2],17) ^ rotr(w[i-2],19) ^ (w[i-2] >> 10);
        w[i] = w[i-16] + s0 + w[i-7] + s1;
    }
    u32 a=0x6a09e667,b=0xbb67ae85,c=0x3c6ef372,d=0xa54ff53a,
        e=0x510e527f,f=0x9b05688c,g=0x1f83d9ab,h=0x5be0cd19;
    #pragma unroll
    for (int i = 0; i < 64; i++) {
        u32 S1 = rotr(e,6) ^ rotr(e,11) ^ rotr(e,25);
        u32 ch = (e & f) ^ (~e & g);
        u32 t1 = h + S1 + ch + K[i] + w[i];
        u32 S0 = rotr(a,2) ^ rotr(a,13) ^ rotr(a,22);
        u32 maj = (a & b) ^ (a & c) ^ (b & c);
        u32 t2 = S0 + maj;
        h=g; g=f; f=e; e=d + t1; d=c; c=b; b=a; a=t1 + t2;
    }
    u32 H[8] = {0x6a09e667+a,0xbb67ae85+b,0x3c6ef372+c,0xa54ff53a+d,
                0x510e527f+e,0x9b05688c+f,0x1f83d9ab+g,0x5be0cd19+h};
    #pragma unroll
    for (int i = 0; i < 8; i++) {
        out[4*i]   = (u8)(H[i] >> 24); out[4*i+1] = (u8)(H[i] >> 16);
        out[4*i+2] = (u8)(H[i] >> 8);  out[4*i+3] = (u8)H[i];
    }
}

// RIPEMD-160 schedule. In constant memory, not function-local arrays: indexed by the runtime
// round j they would live in per-thread local memory and be rewritten on every hash.
__device__ __constant__ int rl[80] = {0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,
        7,4,13,1,10,6,15,3,12,0,9,5,2,14,11,8,
        3,10,14,4,9,15,8,1,2,7,0,6,13,11,5,12,
        1,9,11,10,0,8,12,4,13,3,7,15,14,5,6,2,
        4,0,5,9,7,12,2,10,14,1,3,8,11,6,15,13};
__device__ __constant__ int rr[80] = {5,14,7,0,9,2,11,4,13,6,15,8,1,10,3,12,
        6,11,3,7,0,13,5,10,14,15,8,12,4,9,1,2,
        15,5,1,3,7,14,6,9,11,8,12,2,10,0,4,13,
        8,6,4,1,3,11,15,0,5,12,2,13,9,7,10,14,
        12,15,10,4,1,5,8,7,6,2,13,14,0,3,9,11};
__device__ __constant__ int sl[80] = {11,14,15,12,5,8,7,9,11,13,14,15,6,7,9,8,
        7,6,8,13,11,9,7,15,7,12,15,9,11,7,13,12,
        11,13,6,7,14,9,13,15,14,8,13,6,5,12,7,5,
        11,12,14,15,14,15,9,8,9,14,5,6,8,6,5,12,
        9,15,5,11,6,8,13,12,5,12,13,14,11,8,5,6};
__device__ __constant__ int sr[80] = {8,9,9,11,13,15,15,5,7,7,8,11,14,14,12,6,
        9,13,15,7,12,8,9,11,7,7,12,7,6,15,13,11,
        9,7,15,11,8,6,6,14,12,13,5,14,13,13,7,5,
        15,5,8,11,14,14,6,14,6,9,12,9,12,5,15,8,
        8,5,12,9,12,5,14,6,8,13,6,5,15,13,11,11};
__device__ __constant__ u32 KL[5] = {0x00000000,0x5A827999,0x6ED9EBA1,0x8F1BBCDC,0xA953FD4E};
__device__ __constant__ u32 KR[5] = {0x50A28BE6,0x5C4DD124,0x6D703EF3,0x7A6D76E9,0x00000000};

__device__ void ripemd160_32(const u8 in[32], u8 out[20]) {
    // Message words: little-endian, 32-byte input padded in one block. X[8] = 0x80 (the pad
    // byte right after 32 bytes), X[14] = 256 (bit length, little-endian), the rest zero.
    u32 X[16];
    #pragma unroll
    for (int i = 0; i < 8; i++)
        X[i] = (u32)in[4*i] | ((u32)in[4*i+1] << 8) | ((u32)in[4*i+2] << 16) | ((u32)in[4*i+3] << 24);
    X[8] = 0x00000080; X[9]=X[10]=X[11]=X[12]=X[13]=0; X[14]=0x00000100; X[15]=0;

    u32 h0=0x67452301,h1=0xEFCDAB89,h2=0x98BADCFE,h3=0x10325476,h4=0xC3D2E1F0;
    u32 al=h0,bl=h1,cl=h2,dl=h3,el=h4;
    u32 ar=h0,br=h1,cr=h2,dr=h3,er=h4;
    for (int j = 0; j < 80; j++) {
        int rnd = j / 16, rndr = (79 - j) / 16;
        u32 fl, fr;
        switch (rnd) {   // left line: f1,f2,f3,f4,f5 over rounds 0..4
            case 0: fl = bl ^ cl ^ dl; break;
            case 1: fl = (bl & cl) | (~bl & dl); break;
            case 2: fl = (bl | ~cl) ^ dl; break;
            case 3: fl = (bl & dl) | (cl & ~dl); break;
            default: fl = bl ^ (cl | ~dl); break;
        }
        switch (rndr) {  // right line uses the reverse function order
            case 0: fr = br ^ cr ^ dr; break;
            case 1: fr = (br & cr) | (~br & dr); break;
            case 2: fr = (br | ~cr) ^ dr; break;
            case 3: fr = (br & dr) | (cr & ~dr); break;
            default: fr = br ^ (cr | ~dr); break;
        }
        u32 t = rotl(al + fl + X[rl[j]] + KL[rnd], sl[j]) + el;
        al = el; el = dl; dl = rotl(cl, 10); cl = bl; bl = t;
        t = rotl(ar + fr + X[rr[j]] + KR[rnd], sr[j]) + er;
        ar = er; er = dr; dr = rotl(cr, 10); cr = br; br = t;
    }
    u32 t = h1 + cl + dr;
    h1 = h2 + dl + er;
    h2 = h3 + el + ar;
    h3 = h4 + al + br;
    h4 = h0 + bl + cr;
    h0 = t;
    u32 H[5] = {h0, h1, h2, h3, h4};
    #pragma unroll
    for (int i = 0; i < 5; i++) {          // each word little-endian
        out[4*i]   = (u8)H[i];        out[4*i+1] = (u8)(H[i] >> 8);
        out[4*i+2] = (u8)(H[i] >> 16); out[4*i+3] = (u8)(H[i] >> 24);
    }
}

// Compressed SEC1 encoding (0x02 | y&1, then x big-endian) straight into the hash160.
__device__ __forceinline__ void point_hash160(const Affine P, u8 out[20]) {
    u8 comp[33];
    comp[0] = 0x02 | (u8)(P.y.n[0] & 1ULL);     // 0x02 even y, 0x03 odd y
    #pragma unroll
    for (int i = 0; i < 4; i++) {               // limb[3] is most significant
        u64 limb = P.x.n[3 - i];
        comp[1 + 8*i + 0] = (u8)(limb >> 56); comp[1 + 8*i + 1] = (u8)(limb >> 48);
        comp[1 + 8*i + 2] = (u8)(limb >> 40); comp[1 + 8*i + 3] = (u8)(limb >> 32);
        comp[1 + 8*i + 4] = (u8)(limb >> 24); comp[1 + 8*i + 5] = (u8)(limb >> 16);
        comp[1 + 8*i + 6] = (u8)(limb >> 8);  comp[1 + 8*i + 7] = (u8)limb;
    }
    u8 sha[32];
    sha256_33(comp, sha);
    ripemd160_32(sha, out);
}

__device__ __forceinline__ bool hash_eq(const u8 h[20], const u8 t[20]) {
    #pragma unroll
    for (int i = 0; i < 20; i++) if (h[i] != t[i]) return false;
    return true;
}

// Leading zero bits of the 20-byte hash, byte 0 MSB first (matches leading_zero_bits).
__device__ __forceinline__ u32 lz_bits(const u8 h[20]) {
    u32 n = 0;
    #pragma unroll
    for (int i = 0; i < 20; i++) {
        if (h[i] == 0) { n += 8; continue; }
        u32 b = h[i], c = 0;
        while ((b & 0x80) == 0) { c++; b <<= 1; }
        return n + c;
    }
    return n;
}

// -------------------------------------------------------------- the kernel ---
// One thread walks one lane (grid-stride for more lanes than threads). `table` is flat:
// entry i is 8 limbs (x then y); entries 0..GROUP_M-1 are j*G for j=1..GROUP_M and entry
// GROUP_M is the step (2*GROUP_M+1)*G. `scratch` is GROUP_M+1 field elements per thread for the
// one batch inversion per group. Shares (full keys, 4 limbs each) are appended atomically; a
// match sets bit 1 of found_flag once and stores its key, and every thread stops at the next group.
// keys_done counts the keys actually hashed, so the host can refuse a block that came back short
// instead of taking 2^bits on trust (a lane stopped by a match does not add its count).
// __launch_bounds__: blocks of at most 256 threads (BLOCK_DIM in src/lib.rs; a wider launch fails,
// so the selftest catches a mismatch), at least 2 resident per SM. Without it Blackwell's compiler
// took 132 registers, so an RTX 5090 held 1 block an SM (3,061 Mkeys/s on a 2^40 block); with it,
// 2 blocks (4,063 Mkeys/s).
extern "C" __global__ void __launch_bounds__(256, 2) bombe_search_lanes(
    const u64 *first_key,    // 4 limbs, block's first key (little-endian)
    u64 len,                 // keys per lane
    u64 lanes,               // number of lanes
    const u64 *table,        // (GROUP_M+1) * 8 limbs
    const u8  *target,       // 20 bytes
    u32 share_bits,
    u64 *scratch,            // total_threads * (GROUP_M+1) * 4 limbs
    u64 *shares_out,         // share_cap * 4 limbs
    u32 share_cap,
    u32 *share_count,        // atomic
    u64 *found_key,          // 4 limbs
    u32 *found_flag,         // atomic bits: 1 = match stored, 2 = zero x-difference; nonzero stops all
    u64 *keys_done)          // atomic: keys hashed, summed once per finished lane
{
    const u64 m = GROUP_M, g = GROUP_G;
    u64 tid = (u64)blockIdx.x * blockDim.x + threadIdx.x;
    u64 nthreads = (u64)gridDim.x * blockDim.x;

    // This thread's private scratch for the batch inversion (GROUP_M+1 field elements).
    Fe *dx = (Fe *)(scratch + tid * (m + 1) * 4);

    // Load the step point S = (2m+1)*G once.
    Affine S;
    { const u64 *e = table + (u64)m * 8;
      #pragma unroll
      for (int k = 0; k < 4; k++) { S.x.n[k] = e[k]; S.y.n[k] = e[4 + k]; } }

    for (u64 lane = tid; lane < lanes; lane += nthreads) {
        if (*(volatile u32 *)found_flag) return;

        // Lane start key s = first_key + lane*len. lane*len = lane's global offset, < 2^bits,
        // fits u64 (bits <= 40). All lane starts are even for every puzzle block, so s is never
        // GROUP_M+1 (odd), and the centre is never the step point (the walk's one bad case).
        u64 s[4]; s[0]=first_key[0]; s[1]=first_key[1]; s[2]=first_key[2]; s[3]=first_key[3];
        key_add_u64(s, lane * len);

        // Centre of group 0: C = (s + m)*G.
        u64 cscal[4]; cscal[0]=s[0]; cscal[1]=s[1]; cscal[2]=s[2]; cscal[3]=s[3];
        key_add_u64(cscal, m);
        Affine C = mul_g(cscal);

        u64 done = 0;                            // keys of this lane hashed so far
        u64 base = 0;
        while (base < len) {
            if (*(volatile u32 *)found_flag) return;

            // dx[i] = table_i.x - C.x for i = 0..m-1 (= (i+1)*G), dx[m] = S.x - C.x.
            for (u64 i = 0; i < m; i++) {
                const u64 *e = table + i * 8;
                Fe tx; tx.n[0]=e[0]; tx.n[1]=e[1]; tx.n[2]=e[2]; tx.n[3]=e[3];
                dx[i] = fe_sub(tx, C.x);
            }
            dx[m] = fe_sub(S.x, C.x);

            // Batch inversion (Montgomery's trick) over the m+1 differences, in the one dx
            // scratch. Forward pass replaces each dx[i] with the prefix product p[i] (product of
            // all differences before i) and accumulates the full product. One inversion, then a
            // backward pass turns each slot into 1/difference, recomputing the original
            // difference (one subtraction) since the forward pass overwrote it.
            Fe acc; acc.n[0]=1; acc.n[1]=acc.n[2]=acc.n[3]=0;
            for (u64 i = 0; i <= m; i++) {
                Fe d = dx[i];
                dx[i] = acc;          // prefix product p[i] = product of differences 0..i-1
                acc = fe_mul(acc, d);
            }
            // A zero difference (C = +-j*G or C = +-S, only near the group order, never in a puzzle
            // range) zeroes the product and every inverse with it: the group would hash garbage and
            // skip keys silently. Fail closed instead, like bombe_core::batch_invert.
            if (fe_is_zero(acc)) { atomicOr(found_flag, 2u); return; }
            Fe inv = fe_inv(acc);     // 1 / product of all differences
            for (u64 ii = 0; ii <= m; ii++) {
                u64 i = m - ii;       // descend m..0
                // original difference at i, recomputed
                Fe d;
                if (i < m) { const u64 *e = table + i * 8;
                    Fe tx; tx.n[0]=e[0]; tx.n[1]=e[1]; tx.n[2]=e[2]; tx.n[3]=e[3];
                    d = fe_sub(tx, C.x);
                } else d = fe_sub(S.x, C.x);
                Fe inv_i = fe_mul(inv, dx[i]);   // dx[i] holds prefix product p[i]
                inv = fe_mul(inv, d);
                dx[i] = inv_i;                   // now dx[i] = 1 / original difference i
            }

            // Emit the centre and C +- j*G for this group, masking offsets past the lane end.
            u64 centre = base + m;               // centre >= m >= j, so centre-j never underflows
            if (centre < len) {
                done++;
                u8 h[20]; point_hash160(C, h);
                u64 key[4]; key[0]=s[0];key[1]=s[1];key[2]=s[2];key[3]=s[3];
                key_add_u64(key, centre);
                if (hash_eq(h, target)) {
                    if ((atomicOr(found_flag, 1u) & 1u) == 0) {
                        found_key[0]=key[0];found_key[1]=key[1];found_key[2]=key[2];found_key[3]=key[3];
                    }
                } else if (lz_bits(h) >= share_bits) {
                    u32 idx = atomicAdd(share_count, 1u);
                    if (idx < share_cap) { u64 *o = shares_out + (u64)idx * 4;
                        o[0]=key[0];o[1]=key[1];o[2]=key[2];o[3]=key[3]; }
                }
            }
            for (u64 j = 1; j <= m; j++) {
                const u64 *e = table + (j - 1) * 8;
                Affine Tj; Fe inv_j = dx[j - 1];
                #pragma unroll
                for (int k = 0; k < 4; k++) { Tj.x.n[k] = e[k]; Tj.y.n[k] = e[4 + k]; }
                if (centre + j < len) {               // C + T_j is key s + centre + j
                    done++;
                    Affine P = add_with_inv(C, Tj, inv_j);
                    u8 h[20]; point_hash160(P, h);
                    u64 key[4]; key[0]=s[0];key[1]=s[1];key[2]=s[2];key[3]=s[3];
                    key_add_u64(key, centre + j);
                    if (hash_eq(h, target)) {
                        if ((atomicOr(found_flag, 1u) & 1u) == 0) {
                            found_key[0]=key[0];found_key[1]=key[1];found_key[2]=key[2];found_key[3]=key[3];
                        }
                    } else if (lz_bits(h) >= share_bits) {
                        u32 idx = atomicAdd(share_count, 1u);
                        if (idx < share_cap) { u64 *o = shares_out + (u64)idx * 4;
                            o[0]=key[0];o[1]=key[1];o[2]=key[2];o[3]=key[3]; }
                    }
                }
                if (centre - j < len) {               // C - T_j is key s + centre - j
                    done++;
                    Affine P = add_with_inv(C, affine_neg(Tj), inv_j);
                    u8 h[20]; point_hash160(P, h);
                    u64 key[4]; key[0]=s[0];key[1]=s[1];key[2]=s[2];key[3]=s[3];
                    key_add_u64(key, centre - j);
                    if (hash_eq(h, target)) {
                        if ((atomicOr(found_flag, 1u) & 1u) == 0) {
                            found_key[0]=key[0];found_key[1]=key[1];found_key[2]=key[2];found_key[3]=key[3];
                        }
                    } else if (lz_bits(h) >= share_bits) {
                        u32 idx = atomicAdd(share_count, 1u);
                        if (idx < share_cap) { u64 *o = shares_out + (u64)idx * 4;
                            o[0]=key[0];o[1]=key[1];o[2]=key[2];o[3]=key[3]; }
                    }
                }
            }

            base += g;
            if (base < len) C = add_with_inv(C, S, dx[m]);   // move centre forward by g
        }
        atomicAdd(keys_done, done);
    }
}
