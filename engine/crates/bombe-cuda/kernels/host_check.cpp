// SPDX-License-Identifier: AGPL-3.0-only
//
// Runs kernels/search.cu on the host CPU, CUDA qualifiers stubbed and threads run one after
// another, so the kernel's exact code is tested on any machine with a C++ compiler (no GPU):
//   c++ -std=c++17 -O2 -o /tmp/bombe-host-check crates/bombe-cuda/kernels/host_check.cpp && /tmp/bombe-host-check
// It checks a 2^15 block (8 lanes of 4096 keys: several groups and a masked tail per lane):
// every key reported exactly once, on 3 threads and on 1 (8 grid-stride rounds, by index), the
// walk's share sets at 6 bits equal direct k*G's, the known key of solved puzzle #16 is found, and
// a zero x-difference fails closed. The lane tails 2^40 blocks end with are covered over two thread
// blocks from 2^69 (all four limbs compared), and their points are checked by planting a key at
// each key of their last groups, at the last key of a lane in each of 8 grid-stride rounds, and at
// each offset of a full group. Each covering run also checks the kernel's own count of keys hashed;
// lz_bits is checked for every count 0..160 and hash_eq for a difference in any byte. A few seconds.
#include <cstdio>
#include <cstring>
#include <vector>
#include <algorithm>
#include <array>
#define __device__
#define __constant__
#define __global__
#define __launch_bounds__(...)
#define __forceinline__ inline
struct D3 { unsigned x, y, z; };
D3 blockIdx, threadIdx, blockDim, gridDim;
static unsigned atomicOr(unsigned *a, unsigned v) { unsigned o = *a; *a |= v; return o; }
static unsigned atomicAdd(unsigned *a, unsigned v) { unsigned o = *a; *a += v; return o; }
static unsigned long long atomicAdd(unsigned long long *a, unsigned long long v) { unsigned long long o = *a; *a += v; return o; }
#include "search.cu"
typedef std::array<u64,4> K;
static int failures = 0;
static void check(bool ok, const char *what) { printf("%s: %s\n", what, ok ? "ok" : "FAIL"); failures += !ok; }
int main() {
    const u64 M = GROUP_M;
    // table: (i+1)G, then (2M+1)G, built with the kernel's own mul_g
    std::vector<u64> table((M + 1) * 8);
    for (u64 i = 0; i <= M; i++) {
        u64 k[4] = {i < M ? i + 1 : 2 * M + 1, 0, 0, 0};
        Affine a = mul_g(k);
        for (int j = 0; j < 4; j++) { table[i*8+j] = a.x.n[j]; table[i*8+4+j] = a.y.n[j]; }
    }
    auto run = [&](u64 first, unsigned bits, const u8 *target, unsigned share_bits, unsigned nthreads,
                   std::vector<K> &shares, u64 &found, unsigned &flag, u64 &done) {
        unsigned ll = bits > 12 ? std::min(bits - 12, 20u) : 0;   // lanes_log in src/lib.rs
        u64 lanes = 1ULL << ll, len = 1ULL << (bits - ll);
        u64 fk[4] = {first, 0, 0, 0};
        std::vector<u64> scratch(nthreads * (M + 1) * 4);
        unsigned cap = 1u << 17, count = 0; flag = 0; done = 0;
        std::vector<u64> out(cap * 4); u64 fkey[4] = {0};
        gridDim = {1,1,1}; blockDim = {nthreads,1,1}; blockIdx = {0,0,0};
        for (unsigned t = 0; t < nthreads; t++) { threadIdx = {t,0,0};
            bombe_search_lanes(fk, len, lanes, table.data(), target, share_bits, scratch.data(), out.data(), cap, &count, fkey, &flag, &done); }
        shares.clear();
        for (unsigned i = 0; i < std::min(count, cap); i++) shares.push_back({out[i*4],out[i*4+1],out[i*4+2],out[i*4+3]});
        std::sort(shares.begin(), shares.end()); found = fkey[0];
        return count;
    };
    u8 absent[20]; memset(absent, 0xff, 20);
    std::vector<K> sh; u64 found, done; unsigned flag;
    const u64 first = 1ULL << 15; const unsigned bits = 15;
    // 1) coverage: share_bits 0 makes every key a share. On 1 thread the 8 lanes take 8 grid-stride
    //    rounds; a 2^40 block's 2^20 lanes take 9 on a 3090 (the GPU plant covers the last one).
    bool ok = true;
    for (unsigned nt : {3u, 1u}) {
        unsigned c = run(first, bits, absent, 0, nt, sh, found, flag, done);
        ok = ok && c == (1u << bits) && flag == 0 && done == (1u << bits) && sh.size() == c;
        for (u64 i = 0; ok && i < sh.size(); i++) ok = sh[i][0] == first + i && sh[i][1] == 0;
    }
    check(ok, "every key of the block reported exactly once, and counted, on 3 threads and on 1 (8 rounds)");
    // 2) walk points == direct k*G for every key (compare share sets at 6 zero bits)
    run(first, bits, absent, 6, 5, sh, found, flag, done);
    std::vector<K> want;
    for (u64 k = first; k < first + (1ULL << bits); k++) {
        u64 kk[4] = {k,0,0,0}; u8 h[20]; point_hash160(mul_g(kk), h);
        if (lz_bits(h) >= 6) want.push_back({k,0,0,0});
    }
    check(sh == want && !want.empty(), "group-walk share sets at 6 bits equal direct k*G's, on 5 threads");
    { // 2b) the lane tails of real blocks, grid-stride over two thread blocks. 2^40 blocks use 2^20-key
      // lanes: 1023 groups of 2M+1 keys, then one key (centre masked, only C - M*G left). A lane
      // of 2M+2 keys has that tail after one group; one of 3M+2 keys has the other shape (centre
      // kept, minus side only). 7 lanes on 2 blocks of 2 threads, so lane += nthreads and
      // blockIdx.x > 0 both run.
      bool ok = true;
      for (u64 len : {2 * M + 2, 3 * M + 2}) {
          const u64 lanes = 7, f0 = 0, total = lanes * len;   // first key 2^69: limb 1 is 32, as in #70/#71
          u64 fk[4] = {f0, 32, 0, 0};
          std::vector<u64> scratch(4 * (M + 1) * 4);
          unsigned cap = 1u << 17, cnt = 0, fl = 0; std::vector<u64> out(cap * 4); u64 fkey[4] = {0}, dn = 0;
          gridDim = {2,1,1}; blockDim = {2,1,1};
          for (unsigned b = 0; b < 2; b++) for (unsigned t = 0; t < 2; t++) {
              blockIdx = {b,0,0}; threadIdx = {t,0,0};
              bombe_search_lanes(fk, len, lanes, table.data(), absent, 0, scratch.data(), out.data(), cap, &cnt, fkey, &fl, &dn);
          }
          std::vector<K> got;
          for (unsigned i = 0; i < std::min(cnt, cap); i++) got.push_back({out[i*4],out[i*4+1],out[i*4+2],out[i*4+3]});
          std::sort(got.begin(), got.end());
          bool exact = cnt == total && dn == total && fl == 0;
          for (u64 i = 0; exact && i < total; i++) exact = got[i] == K{f0 + i, 32, 0, 0};
          ok = ok && exact;
      }
      check(ok, "lane tails of 2^40 blocks, grid-stride over 2 thread blocks: every key once, and counted"); }
    { // 2c) the same tails' points: a key planted at each key of the last group of both lane shapes
      // must be found. 2b runs at share_bits 0, where a key counts by its index whatever point was
      // hashed, so a tail that hashes the wrong point (say, a centre that did not advance) passes it.
      int runs = 0, missed = 0;
      for (u64 len : {2 * M + 2, 3 * M + 2}) {
          const u64 f0 = 1ULL << 20;
          for (u64 off = (len - 1) / (2 * M + 1) * (2 * M + 1); off < len; off++) {
              u64 k[4] = {f0 + off, 0, 0, 0}; u8 t[20]; point_hash160(mul_g(k), t);
              u64 fk[4] = {f0, 0, 0, 0};
              std::vector<u64> scratch((M + 1) * 4), out(64); unsigned cnt = 0, fl = 0; u64 fkey[4] = {0}, dn = 0;
              gridDim = {1,1,1}; blockDim = {1,1,1}; blockIdx = {0,0,0}; threadIdx = {0,0,0};
              bombe_search_lanes(fk, len, 1, table.data(), t, 100, scratch.data(), out.data(), 16, &cnt, fkey, &fl, &dn);
              runs++; missed += !(fl == 1 && fkey[0] == f0 + off);
          }
      }
      check(missed == 0 && runs == (int)M + 2, "lane tails of 2^40 blocks: a key planted at each of the M+2 keys of their last groups is found"); }
    { // 2d) the same tails in later grid-stride rounds: 8 lanes on 1 thread (8 rounds), a key planted
      // at the last key of each lane, from 2^69 so the stored key's limb 1 is checked.
      int missed = 0;
      for (u64 len : {2 * M + 2, 3 * M + 2})
          for (u64 L = 0; L < 8; L++) {
              u64 k[4] = {L * len + len - 1, 32, 0, 0}; u8 t[20]; point_hash160(mul_g(k), t);
              u64 fk[4] = {0, 32, 0, 0};
              std::vector<u64> scratch((M + 1) * 4), out(64); unsigned cnt = 0, fl = 0; u64 fkey[4] = {0}, dn = 0;
              gridDim = {1,1,1}; blockDim = {1,1,1}; blockIdx = {0,0,0}; threadIdx = {0,0,0};
              bombe_search_lanes(fk, len, 8, table.data(), t, 100, scratch.data(), out.data(), 16, &cnt, fkey, &fl, &dn);
              missed += !(fl == 1 && memcmp(fkey, k, sizeof k) == 0);
          }
      check(missed == 0, "lane tails of 2^40 blocks in each of 8 grid-stride rounds: the last key of every lane is found, all limbs"); }
    { // 2e) every offset of a full group, centre and both sides: a key planted at each of its 2M+1 keys
      // is found. Case 2 compares shares at 6 bits, so a wrong point at one offset passes it whenever
      // neither the right nor the wrong hash is a share.
      int missed = 0;
      for (u64 off = 0; off < 2 * M + 1; off++) {
          u64 k[4] = {off, 32, 0, 0}; u8 t[20]; point_hash160(mul_g(k), t);
          u64 fk[4] = {0, 32, 0, 0};
          std::vector<u64> scratch((M + 1) * 4), out(64); unsigned cnt = 0, fl = 0; u64 fkey[4] = {0}, dn = 0;
          gridDim = {1,1,1}; blockDim = {1,1,1}; blockIdx = {0,0,0}; threadIdx = {0,0,0};
          bombe_search_lanes(fk, 2 * M + 1, 1, table.data(), t, 100, scratch.data(), out.data(), 16, &cnt, fkey, &fl, &dn);
          missed += !(fl == 1 && memcmp(fkey, k, sizeof k) == 0);
      }
      check(missed == 0, "a key planted at each of the 2M+1 keys of a full group is found"); }
    { // 3) zero x-difference fails closed: centre n-2, so C = -2G = -T_2
      u64 n[4] = {0xBFD25E8CD0364141ULL, 0xBAAEDCE6AF48A03BULL, 0xFFFFFFFFFFFFFFFEULL, 0xFFFFFFFFFFFFFFFFULL};
      u64 fk[4] = {n[0] - (M + 2), n[1], n[2], n[3]};
      std::vector<u64> scratch((M + 1) * 4), out(64); unsigned cnt = 0, fl = 0; u64 fkey[4] = {0}, dn = 0;
      gridDim = {1,1,1}; blockDim = {1,1,1}; blockIdx = {0,0,0}; threadIdx = {0,0,0};
      bombe_search_lanes(fk, 2, 1, table.data(), absent, 0, scratch.data(), out.data(), 16, &cnt, fkey, &fl, &dn);
      check(fl == 2 && cnt == 0, "a zero x-difference fails closed"); }
    // 4) the known key of #16 (0xc936): its hash160 is #16's address, and the walk finds it
    u64 kk[4] = {0xc936,0,0,0}; u8 t16[20]; point_hash160(mul_g(kk), t16);
    const u8 want16[20] = {0x70,0x25,0xb4,0xef,0xb3,0xff,0x42,0xeb,0x4d,0x6d,0x71,0xfa,0xb6,0xb5,0x3b,0x4f,0x49,0x67,0xe3,0xdd};
    check(memcmp(t16, want16, 20) == 0, "hash160 of #16's key matches its address");
    run(first, bits, t16, 100, 4, sh, found, flag, done);
    check(found == 0xc936 && flag == 1, "the known key of solved puzzle #16 is found");
    { // 5) lz_bits against a hash with exactly n leading zero bits, for every n: shares are taken at
      // share_bits up to 36 in 2^40 blocks, far above what the jobs here can reach.
      bool ok = true;
      for (unsigned n = 0; n <= 160; n++) for (int fill : {0xff, 0x00}) {
          // fill 0x00: only the bit after the zeros is set, so the count cannot come from the bits after it
          u8 h[20]; memset(h, fill, 20);
          for (unsigned b = 0; b < n; b++) h[b / 8] &= (u8)~(0x80u >> (b % 8));
          if (n < 160) h[n / 8] |= (u8)(0x80u >> (n % 8));
          ok = ok && lz_bits(h) == n;
      }
      check(ok, "lz_bits counts every number of leading zero bits, 0..160, whatever bits follow"); }
    { // 6) hash_eq: equal hashes match, and a hash that differs from the target in any one byte does not
      u8 h[20], t[20]; for (int i = 0; i < 20; i++) h[i] = t[i] = (u8)(0x11 * i + 1);
      bool ok = hash_eq(h, t);
      for (int i = 0; i < 20; i++) { t[i] ^= 0x80; ok = ok && !hash_eq(h, t); t[i] ^= 0x81; ok = ok && !hash_eq(h, t); t[i] ^= 0x01; }
      check(ok && hash_eq(h, t), "hash_eq rejects a difference in any one of the 20 bytes"); }
    return failures != 0;
}
