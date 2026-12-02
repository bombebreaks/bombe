// SPDX-License-Identifier: AGPL-3.0-only
//! The Bombe search: how a puzzle range is cut into blocks, the order blocks are visited in, the
//! backend interface (CPU here, CUDA in bombe-cuda), shares as proof of work, the ledger, and the
//! handling of a found key.

pub mod cpu;
pub mod ledger;
pub mod order;

use bombe_core::{find_puzzle, key_hash160, Puzzle, U256};
use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");
/// Blocks are 2^40 keys for #71: a few minutes of one GPU, a natural unit for the daily log.
pub const MAX_BLOCK_BITS: u32 = 40;
/// Shares are 2^-(B-4) rare, so a finished block yields about 16 of them whatever its size.
pub const SHARES_PER_BLOCK_BITS: u32 = 4;
/// Above this, the block index no longer fits the 63-bit order (and brute force is hopeless).
pub const MAX_PUZZLE: u32 = 1 + MAX_BLOCK_BITS + order::MAX_ORDER_BITS;
/// Exit code of a process that found the key of an OPEN puzzle.
pub const EXIT_FOUND_OPEN: i32 = 42;
pub const DEFAULT_SEED: &str = "bombe-v1";

/// B for puzzle n: min(40, n - 1).
pub fn block_bits(n: u32) -> u32 {
    MAX_BLOCK_BITS.min(n - 1)
}

/// S for a block of 2^B keys: B - 4 (0 for tiny blocks: every key is a share).
pub fn share_bits(block_bits: u32) -> u32 {
    block_bits.saturating_sub(SHARES_PER_BLOCK_BITS)
}

/// Bits of the block index space of puzzle n: (n - 1) - B.
pub fn order_bits(n: u32) -> u32 {
    n - 1 - block_bits(n)
}

/// First key of block `block` of puzzle n: 2^(n-1) + block * 2^B.
pub fn block_first_key(n: u32, block: u64) -> U256 {
    U256::pow2(n - 1)
        .checked_add(&U256::from_u128((block as u128) << block_bits(n)))
        .unwrap()
}

/// A key that matched a target. Debug never shows it; reading it takes an explicit `expose()`,
/// which only the solved-puzzle path and the 0600 key file call.
pub struct SecretKey(pub U256);

impl SecretKey {
    pub fn expose(&self) -> &U256 {
        &self.0
    }
}
impl fmt::Debug for SecretKey {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("SecretKey(<redacted>)")
    }
}

/// One unit of work: every key in [first_key, first_key + 2^bits).
#[derive(Clone, Debug)]
pub struct BlockJob {
    pub first_key: U256,
    pub bits: u32,
    pub target: [u8; 20],
    pub share_bits: u32,
}

#[derive(Debug)]
pub struct BlockResult {
    /// 2^bits for a finished block; fewer when a match stopped it early.
    pub keys_checked: u64,
    /// Keys whose hash160 starts with `share_bits` zero bits, ascending. A key equal to the
    /// target is never a share. Incomplete when the block stopped on a match.
    pub shares: Vec<U256>,
    pub found: Option<SecretKey>,
}

/// A search backend. For the same job every backend must return the same keys_checked and the
/// same shares as `cpu::CpuBackend` (the reference), and must find the target if it is inside.
pub trait Backend: Sync {
    fn name(&self) -> &'static str;
    fn search_block(&self, job: &BlockJob) -> Result<BlockResult, String>;
    /// `job` split into lanes of 2^lane_bits keys that one thread walks one after another (on a
    /// GPU, lane i then runs in grid-stride round i), for the selftest's checks of the lane shape a
    /// 2^40 block has. A backend without lanes runs the job as usual. On a match, as in
    /// search_block, keys_checked and shares may be incomplete (the CUDA backend returns 0 and none).
    fn search_block_lanes(&self, job: &BlockJob, lane_bits: u32) -> Result<BlockResult, String> {
        let _ = lane_bits;
        self.search_block(job)
    }
}

pub fn puzzle_job(p: &Puzzle, block: u64) -> Result<BlockJob, String> {
    if p.n < 1 || p.n > MAX_PUZZLE {
        return Err(format!("puzzle #{} is outside 1..={MAX_PUZZLE}", p.n));
    }
    let b = block_bits(p.n);
    Ok(BlockJob {
        first_key: block_first_key(p.n, block),
        bits: b,
        target: p.hash160()?,
        share_bits: share_bits(b),
    })
}

/// A share that hashes to the target is a match the backend failed to report. Written to the
/// ledger it would publish the key, so it is taken out of the shares and becomes the result's
/// match. The search runs this on every result before anything is written.
pub fn reclaim_match(job: &BlockJob, r: &mut BlockResult) {
    while let Some(i) = r
        .shares
        .iter()
        .position(|k| key_hash160(k) == Some(job.target))
    {
        let k = r.shares.remove(i);
        r.found.get_or_insert(SecretKey(k));
    }
}

/// Writes a found key to a new file with mode 0600, never overwriting: if `path` exists it tries
/// `path.1`, `path.2`, ... Returns the file written. The key goes nowhere else.
pub fn store_found_key(path: &Path, puzzle: &Puzzle, key: &SecretKey) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut last_err = None;
    for i in 0..1000 {
        let p = if i == 0 {
            path.to_path_buf()
        } else {
            PathBuf::from(format!("{}.{i}", path.display()))
        };
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&p)
        {
            Ok(mut f) => {
                f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
                writeln!(
                    f,
                    "puzzle {}\naddress {}\nkey {}",
                    puzzle.n,
                    puzzle.address,
                    key.expose().to_hex()
                )?;
                f.sync_all()?;
                return Ok(p);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => last_err = Some(e),
            Err(e) => return Err(e),
        }
    }
    Err(last_err.unwrap())
}

/// Keys of solved puzzles (all public), used by the selftest: CPU #1..#24, CUDA #30..#40.
pub const KNOWN_KEYS: [(u32, u64); 40] = [
    (1, 0x1),
    (2, 0x3),
    (3, 0x7),
    (4, 0x8),
    (5, 0x15),
    (6, 0x31),
    (7, 0x4c),
    (8, 0xe0),
    (9, 0x1d3),
    (10, 0x202),
    (11, 0x483),
    (12, 0xa7b),
    (13, 0x1460),
    (14, 0x2930),
    (15, 0x68f3),
    (16, 0xc936),
    (17, 0x1764f),
    (18, 0x3080d),
    (19, 0x5749f),
    (20, 0xd2c55),
    (21, 0x1ba534),
    (22, 0x2de40f),
    (23, 0x556e52),
    (24, 0xdc2a04),
    (25, 0x1fa5ee5),
    (26, 0x340326e),
    (27, 0x6ac3875),
    (28, 0xd916ce8),
    (29, 0x17e2551e),
    (30, 0x3d94cd64),
    (31, 0x7d4fe747),
    (32, 0xb862a62e),
    (33, 0x1a96ca8d8),
    (34, 0x34a65911d),
    (35, 0x4aed21170),
    (36, 0x9de820a7c),
    (37, 0x1757756a93),
    (38, 0x22382facd0),
    (39, 0x4b5f8303e9),
    (40, 0xe9ae4933d6),
];

/// Searches the whole range of each puzzle in `puzzles` with `backend` (one block when n <= 41)
/// and checks the key it finds against KNOWN_KEYS. Refuses any puzzle that is not solved and
/// empty, so a selftest can never print a live key. Reports one line per puzzle via `log`.
pub fn selftest(
    backend: &dyn Backend,
    table: &[Puzzle],
    puzzles: std::ops::RangeInclusive<u32>,
    log: &mut dyn FnMut(String),
) -> Result<(), String> {
    for n in puzzles {
        let p = find_puzzle(table, n)?;
        if !p.key_is_public() || n > MAX_BLOCK_BITS + 1 {
            return Err(format!(
                "selftest only runs on solved, empty, single-block puzzles; #{n} is not"
            ));
        }
        let want = KNOWN_KEYS
            .iter()
            .find(|k| k.0 == n)
            .map(|k| U256::from_u64(k.1))
            .ok_or(format!("no known key for #{n}"))?;
        let t = std::time::Instant::now();
        let r = backend.search_block(&puzzle_job(p, 0)?)?;
        let got = r.found.ok_or(format!(
            "#{n}: key not found by the {} backend",
            backend.name()
        ))?;
        if *got.expose() != want {
            return Err(format!(
                "#{n}: found {} but the known key is {want}",
                got.expose()
            ));
        }
        log(format!(
            "#{n:<3} {:<14} {:>9.1} ms",
            got.expose().to_string(),
            t.elapsed().as_secs_f64() * 1e3
        ));
    }
    Ok(())
}

/// Runs `job` on both backends and demands identical keys_checked and shares (use a low
/// share_bits so the comparison covers many keys). This is how a new backend is accepted.
pub fn cross_check(
    reference: &dyn Backend,
    other: &dyn Backend,
    job: &BlockJob,
) -> Result<usize, String> {
    let a = reference.search_block(job)?;
    let b = other.search_block(job)?;
    let found = |r: &BlockResult| r.found.as_ref().map(|k| *k.expose());
    // A match stops a block wherever each backend happened to be, so keys and shares are only
    // comparable when neither matched; the found keys always are.
    let stopped = a.found.is_some() || b.found.is_some();
    if found(&a) != found(&b)
        || (!stopped && (a.keys_checked != b.keys_checked || a.shares != b.shares))
    {
        return Err(format!(
            "{} vs {} disagree on the block at {} (2^{} keys): keys {} vs {}, shares {} vs {}",
            reference.name(),
            other.name(),
            job.first_key,
            job.bits,
            a.keys_checked,
            b.keys_checked,
            a.shares.len(),
            b.shares.len()
        ));
    }
    Ok(a.shares.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use bombe_core::{key_hash160, load_table, BUILTIN_TABLE};

    #[test]
    fn known_keys_match_their_addresses() {
        let t = load_table(BUILTIN_TABLE).unwrap();
        for (n, k) in KNOWN_KEYS {
            let p = find_puzzle(&t, n).unwrap();
            let k = U256::from_u64(k);
            assert_eq!(key_hash160(&k).unwrap(), p.hash160().unwrap(), "#{n}");
            assert!(
                k >= p.range_start() && k < U256::pow2(n),
                "#{n} key outside its range"
            );
        }
    }

    #[test]
    fn plan_for_71() {
        assert_eq!(
            (block_bits(71), share_bits(40), order_bits(71)),
            (40, 36, 30)
        );
        assert_eq!(block_first_key(71, 0), U256::pow2(70));
        let last = block_first_key(71, (1 << 30) - 1).plus((1 << 40) - 1);
        assert_eq!(last, U256::pow2(71).checked_sub(&U256::ONE).unwrap());
        assert_eq!((block_bits(1), order_bits(1)), (0, 0));
    }

    #[test]
    fn secret_key_debug_is_redacted() {
        let r = BlockResult {
            keys_checked: 1,
            shares: vec![],
            found: Some(SecretKey(U256::from_u64(0xd2c55))),
        };
        let s = format!("{r:?}");
        assert!(
            !s.to_lowercase().contains("d2c55") && !s.contains("863317"),
            "{s}"
        );
    }

    #[test]
    fn found_key_file_is_0600_and_never_overwritten() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("bombe-found-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("found.key");
        let p = Puzzle {
            n: 20,
            address: "x".into(),
            sats: 1,
            solved: false,
        };
        let a = store_found_key(&path, &p, &SecretKey(U256::from_u64(1))).unwrap();
        let b = store_found_key(&path, &p, &SecretKey(U256::from_u64(2))).unwrap();
        assert_ne!(a, b);
        for f in [&a, &b] {
            assert_eq!(
                std::fs::metadata(f).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        assert!(std::fs::read_to_string(&a)
            .unwrap()
            .contains(&U256::from_u64(1).to_hex()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn selftest_finds_puzzles_1_to_24() {
        let t = load_table(BUILTIN_TABLE).unwrap();
        let threads = std::thread::available_parallelism().map_or(4, |n| n.get());
        let b = cpu::CpuBackend::new(threads, cpu::DEFAULT_HALF_GROUP);
        selftest(&b, &t, 1..=24, &mut |_| {}).unwrap();
        // An open puzzle is refused before any search.
        assert!(selftest(&b, &t, 71..=71, &mut |_| {}).is_err());
    }

    #[test]
    fn cross_check_accepts_equal_backends_and_rejects_different_ones() {
        struct Broken(cpu::CpuBackend);
        impl Backend for Broken {
            fn name(&self) -> &'static str {
                "broken"
            }
            fn search_block(&self, job: &BlockJob) -> Result<BlockResult, String> {
                // Skips the first key: the kind of off-by-one the cross-check exists for.
                let mut j = job.clone();
                j.first_key = j.first_key.plus(1);
                self.0.search_block(&j)
            }
        }
        // Start the block on a share, so dropping the first key must change the share set.
        let first_key = (0..)
            .map(|i| U256::pow2(70).plus(i))
            .find(|k| bombe_core::leading_zero_bits(&key_hash160(k).unwrap()) >= 6)
            .unwrap();
        let job = BlockJob {
            first_key,
            bits: 14,
            target: [0xff; 20],
            share_bits: 6,
        };
        let a = cpu::CpuBackend::new(2, 4);
        let b = cpu::CpuBackend::new(3, cpu::DEFAULT_HALF_GROUP);
        assert!(cross_check(&a, &b, &job).unwrap() > 0);
        assert!(cross_check(&a, &Broken(cpu::CpuBackend::new(2, 4)), &job).is_err());

        // Both find a match, but at different keys: still a disagreement.
        struct WrongKey(cpu::CpuBackend);
        impl Backend for WrongKey {
            fn name(&self) -> &'static str {
                "wrong-key"
            }
            fn search_block(&self, job: &BlockJob) -> Result<BlockResult, String> {
                let mut r = self.0.search_block(job)?;
                r.found = r.found.map(|k| SecretKey(k.expose().plus(1)));
                Ok(r)
            }
        }
        let key = U256::pow2(70).plus(77);
        let job = BlockJob {
            first_key: U256::pow2(70),
            bits: 10,
            target: key_hash160(&key).unwrap(),
            share_bits: 20,
        };
        assert!(cross_check(&a, &b, &job).is_ok());
        assert!(cross_check(&a, &WrongKey(cpu::CpuBackend::new(2, 4)), &job).is_err());
    }

    #[test]
    fn a_share_that_is_the_target_becomes_the_match() {
        let key = U256::pow2(70).plus(5);
        let job = BlockJob {
            first_key: U256::pow2(70),
            bits: 4,
            target: key_hash160(&key).unwrap(),
            share_bits: 0,
        };
        let mut r = BlockResult {
            keys_checked: 16,
            shares: vec![U256::pow2(70), key],
            found: None,
        };
        reclaim_match(&job, &mut r);
        assert_eq!(r.shares, vec![U256::pow2(70)]);
        assert_eq!(r.found.map(|k| *k.expose()), Some(key));
    }
}
