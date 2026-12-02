// SPDX-License-Identifier: AGPL-3.0-only
//! The `bombe` command.

use bombe_core::{
    find_puzzle, hex, key_hash160, leading_zero_bits, load_table, Puzzle, BUILTIN_TABLE, U256,
};
use bombe_search::cpu::{CpuBackend, DEFAULT_HALF_GROUP};
use bombe_search::order::BlockOrder;
use bombe_search::{
    block_bits, block_first_key, cross_check, ledger, order_bits, puzzle_job, reclaim_match,
    selftest, share_bits, store_found_key, Backend, BlockJob, SecretKey, DEFAULT_SEED,
    ENGINE_VERSION, EXIT_FOUND_OPEN, MAX_PUZZLE,
};
use clap::{Parser, Subcommand, ValueEnum};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[derive(Parser)]
#[command(
    name = "bombe",
    version,
    about = "Brute-force search for the Bitcoin puzzle transaction's keys"
)]
struct Cli {
    /// Puzzle table JSON (defaults to the snapshot built into the binary).
    #[arg(long, global = true)]
    table: Option<PathBuf>,
    /// CPU threads (defaults to all cores).
    #[arg(long, global = true)]
    threads: Option<usize>,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Clone, Copy, PartialEq, ValueEnum)]
enum BackendKind {
    Cpu,
    Cuda,
}

#[derive(Subcommand)]
enum Cmd {
    /// Show a puzzle: address, hash160, key range, status.
    Puzzle { n: u32 },
    /// Search blocks of a puzzle in the seed's order, resuming from the ledger.
    Search {
        #[arg(long)]
        puzzle: u32,
        #[arg(long, value_enum, default_value = "cpu")]
        backend: BackendKind,
        #[arg(long, default_value = DEFAULT_SEED)]
        seed: String,
        /// Blocks to search in this run (default: 1, or the whole lease with --from-step).
        #[arg(long)]
        blocks: Option<u64>,
        /// A lease of the public order: search steps [from-step, from-step + steps), skipping
        /// the ones the ledger already holds. Without it the search resumes after the ledger's
        /// highest step, which is right only for a lone runner.
        #[arg(long, requires = "steps")]
        from_step: Option<u64>,
        #[arg(long, requires = "from_step")]
        steps: Option<u64>,
        #[arg(long, default_value = "bombe-ledger.jsonl")]
        ledger: PathBuf,
        /// Where a found key of an open puzzle goes (mode 0600). Default: bombe-found-<n>.key
        #[arg(long)]
        found_file: Option<PathBuf>,
    },
    /// Re-check every block and share in a ledger.
    VerifyShares { ledger: PathBuf },
    /// Find the known keys of solved puzzles (CPU: #1..#24; CUDA: keys planted where a 2^40
    /// block's lanes end, #30..#40, and cross-checks against the CPU).
    Selftest {
        #[arg(long, value_enum, default_value = "cpu")]
        backend: BackendKind,
    },
    /// Measure keys per second on #71-sized blocks.
    Bench {
        #[arg(long, value_enum, default_value = "cuda")]
        backend: BackendKind,
        #[arg(long, default_value_t = 60)]
        seconds: u64,
        #[arg(long)]
        found_file: Option<PathBuf>,
    },
}

fn main() {
    let cli = Cli::parse();
    let code = run(cli).unwrap_or_else(|e| {
        eprintln!("bombe: {e}");
        1
    });
    std::process::exit(code);
}

fn run(cli: Cli) -> Result<i32, String> {
    let json = match &cli.table {
        Some(p) => std::fs::read_to_string(p).map_err(|e| format!("{}: {e}", p.display()))?,
        None => BUILTIN_TABLE.to_string(),
    };
    let table = load_table(&json)?;
    let threads = cli
        .threads
        .unwrap_or_else(|| std::thread::available_parallelism().map_or(4, |n| n.get()));
    let cpu = || CpuBackend::new(threads, DEFAULT_HALF_GROUP);
    let make = |k: BackendKind| -> Result<Box<dyn Backend>, String> {
        match k {
            BackendKind::Cpu => Ok(Box::new(cpu())),
            BackendKind::Cuda => bombe_cuda::backend(),
        }
    };
    match cli.cmd {
        Cmd::Puzzle { n } => {
            let p = find_puzzle(&table, n)?;
            let end = U256::pow2(n).checked_sub(&U256::ONE).unwrap();
            println!("puzzle   #{n}");
            println!("address  {}", p.address);
            println!("hash160  {}", hex(&p.hash160()?));
            println!(
                "range    {} ..= {} (2^{} keys)",
                p.range_start(),
                end,
                n - 1
            );
            println!("status   {}", if p.solved { "solved" } else { "open" });
            println!(
                "balance  {}.{:08} BTC",
                p.sats / 100_000_000,
                p.sats % 100_000_000
            );
            if n <= MAX_PUZZLE {
                println!(
                    "blocks   2^{} of 2^{} keys, shares at {} zero bits",
                    order_bits(n),
                    block_bits(n),
                    share_bits(block_bits(n))
                );
            }
            Ok(0)
        }
        Cmd::Search {
            puzzle,
            backend,
            seed,
            blocks,
            from_step,
            steps,
            ledger,
            found_file,
        } => {
            let p = find_puzzle(&table, puzzle)?.clone();
            let lease = from_step.zip(steps);
            search(
                &p,
                make(backend)?.as_ref(),
                &seed,
                blocks,
                lease,
                &ledger,
                &found_path(&p, found_file),
            )
        }
        Cmd::VerifyShares { ledger } => {
            let r = ledger::verify(&ledger::read(&ledger)?, &table);
            for e in &r.errors {
                println!("FAIL {e}");
            }
            println!(
                "{} blocks, {} valid shares; claimed {} keys, shares estimate {:.3e} ({:.2}x)",
                r.blocks,
                r.shares,
                r.claimed_keys,
                r.estimated_keys,
                r.estimated_keys / (r.claimed_keys.max(1) as f64)
            );
            Ok(if r.errors.is_empty() { 0 } else { 1 })
        }
        Cmd::Selftest { backend } => {
            let b = make(backend)?;
            let range = if backend == BackendKind::Cpu {
                1..=24
            } else {
                30..=40
            };
            let t = Instant::now();
            let reference = cpu();
            if backend != BackendKind::Cpu {
                // Keys planted where a 2^40 block is easiest to get wrong, inside #70 (solved and
                // empty). First, so a kernel that misses one costs no more GPU time.
                // - The last key of a 2^32 job: its lane is the last of 2^20, as in a 2^40 block, so
                //   it runs in the last grid-stride round a 2^40 block takes (9 rounds on a 3090).
                // - The last key of two 2^20-key lanes that one thread walks: a 2^40 block's lane
                //   length, whose last group holds only that key with the group's centre masked (a
                //   tail no shorter lane has), in grid-stride round 1 after a lane that ended the same
                //   way. About 35 s.
                let first = U256::pow2(69);
                for (bits, lane_bits, what) in [
                    (32, None, "a 2^32 job (last grid-stride round)"),
                    (21, Some(20), "two 2^20-key lanes on one thread"),
                ] {
                    let key = first.plus((1u64 << bits) - 1);
                    let target = key_hash160(&key).ok_or("plant: the planted key has no hash")?;
                    let job = BlockJob {
                        first_key: first,
                        bits,
                        target,
                        share_bits: share_bits(bits),
                    };
                    let t = Instant::now();
                    let r = match lane_bits {
                        Some(l) => b.search_block_lanes(&job, l)?,
                        None => b.search_block(&job)?,
                    };
                    if r.found.as_ref().map(|k| *k.expose()) != Some(key) {
                        return Err(format!(
                            "plant: {} missed the key planted as the last of {what}",
                            b.name()
                        ));
                    }
                    println!(
                        "plant: last key of {what} found in {:.1} s",
                        t.elapsed().as_secs_f64()
                    );
                }
                // The same two lanes without a target: the kernel must count 2^21 keys and report the
                // CPU's shares, so a tail that adds, drops or misplaces keys fails here and not on the
                // first block of the 24/7 search. About 35 s.
                let job = BlockJob {
                    first_key: first,
                    bits: 21,
                    target: [0xff; 20],
                    share_bits: 9,
                };
                let (want, got) = (
                    reference.search_block(&job)?,
                    b.search_block_lanes(&job, 20)?,
                );
                if got.found.is_some()
                    || want.keys_checked != got.keys_checked
                    || want.shares != got.shares
                {
                    return Err(format!(
                        "cross-check {first} (two 2^20-key lanes on one thread): cpu vs {}: keys {} vs {}, shares {} vs {}",
                        b.name(),
                        want.keys_checked,
                        got.keys_checked,
                        want.shares.len(),
                        got.shares.len()
                    ));
                }
                println!(
                    "cross-check {first} (two 2^20-key lanes on one thread): {} shares identical",
                    want.shares.len()
                );
                // A 2^40 block's shares are taken at 36 bits. Every other job here uses 11 at most and
                // the bench 28, so a share test that is wrong only above that would first show as
                // ledger lines without shares. A key of solved #42 whose hash160 starts with 38 zero
                // bits (a share of the 2^40 block of #42 a 3090 searched) must be its 2^20-key
                // window's one share at 38 bits, as on the CPU, and no share at 39.
                for (sb, want) in [(38, 1), (39, 0)] {
                    let job = BlockJob {
                        first_key: U256::from_u64(SHARE_38 & !((1 << 20) - 1)),
                        bits: 20,
                        target: [0xff; 20],
                        share_bits: sb,
                    };
                    let n = cross_check(&reference, b.as_ref(), &job)?;
                    if n != want {
                        return Err(format!("cross-check at {sb} share bits: {n} shares where the CPU-checked fixture gives {want}"));
                    }
                }
                println!(
                    "cross-check at 38 and 39 share bits (a 38-bit share of solved #42): identical"
                );
            }
            selftest(b.as_ref(), &table, range.clone(), &mut |l| println!("{l}"))?;
            if backend != BackendKind::Cpu {
                // Random-looking #71-range jobs with dense shares, compared key for key.
                for i in 0..4u64 {
                    let first =
                        U256::pow2(70).plus(i.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 24 << 1);
                    let job = BlockJob {
                        first_key: first,
                        bits: 20,
                        target: [0xff; 20],
                        share_bits: 8,
                    };
                    let n = cross_check(&reference, b.as_ref(), &job)?;
                    println!("cross-check {first}: {n} shares identical");
                }
                // The jobs above have one lane per GPU thread. Real blocks have many lanes per
                // thread (lane += nthreads), so one job also runs that path, across every thread
                // block: 2^18 lanes, more than the CUDA launch has threads (its build checks so).
                // Inside #70, solved and empty; about 2^19 shares, about 20 s of CPU on 31 cores.
                let job = BlockJob {
                    first_key: U256::pow2(69),
                    bits: 30,
                    target: [0xff; 20],
                    share_bits: 11,
                };
                let n = cross_check(&reference, b.as_ref(), &job)?;
                println!(
                    "cross-check {} (2^30 keys, grid-stride): {n} shares identical",
                    job.first_key
                );
            }
            // No key count: blocks that end on a match stop early, so it would count only part of them.
            println!(
                "selftest passed: #{}..#{} on {} in {:.2} s",
                range.start(),
                range.end(),
                b.name(),
                t.elapsed().as_secs_f64()
            );
            Ok(0)
        }
        Cmd::Bench {
            backend,
            seconds,
            found_file,
        } => {
            let p = find_puzzle(&table, 71)?.clone();
            let b = make(backend)?;
            bench(&p, b.as_ref(), seconds, &found_path(&p, found_file))
        }
    }
}

/// A key of solved #42 whose hash160 starts with exactly 38 zero bits (the selftest's high-share test).
const SHARE_38: u64 = 0x036c_9636_2e87;

fn found_path(p: &Puzzle, f: Option<PathBuf>) -> PathBuf {
    f.unwrap_or_else(|| PathBuf::from(format!("bombe-found-{}.key", p.n)))
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// The only place a found key leaves the backend. Solved and empty puzzle: the key is public and
/// printed. Open puzzle: the key goes to one 0600 file and nowhere else, not even which block it
/// was in (a block index narrows #71 to 2^40 keys, minutes on a GPU for anyone watching).
fn found(p: &Puzzle, key: SecretKey, path: &Path) -> i32 {
    if p.key_is_public() {
        println!(
            "#{}: found key {} (solved and empty puzzle, the key is public)",
            p.n,
            key.expose()
        );
        return 0;
    }
    // Plain writes, not eprintln!: with stderr closed eprintln! panics, and a panic here would end
    // the process with the key only in memory.
    loop {
        match store_found_key(path, p, &key) {
            Ok(at) => {
                let _ = writeln!(
                    std::io::stderr(),
                    "MATCH for open puzzle #{}. The key is in {} (mode 0600) and nowhere else. Sweep it privately first.",
                    p.n,
                    at.display()
                );
                return EXIT_FOUND_OPEN;
            }
            // Exiting would lose the key, so keep it in memory and retry until the disk is fixed.
            Err(e) => {
                let _ = writeln!(
                    std::io::stderr(),
                    "cannot write the key file {}: {e}; retrying in 30 s, do not stop this process",
                    path.display()
                );
                std::thread::sleep(std::time::Duration::from_secs(30));
            }
        }
    }
}

fn search(
    p: &Puzzle,
    backend: &dyn Backend,
    seed: &str,
    blocks: Option<u64>,
    lease: Option<(u64, u64)>,
    ledger_path: &Path,
    found_file: &Path,
) -> Result<i32, String> {
    if p.n > MAX_PUZZLE {
        return Err(format!(
            "puzzle #{} is beyond brute force (max #{MAX_PUZZLE})",
            p.n
        ));
    }
    let order = BlockOrder::new(seed, order_bits(p.n));
    ledger::repair_tail(ledger_path)?;
    let lines = ledger::read(ledger_path)?;
    // Lazy: a lone runner asks for up to 10^12 blocks, far more than fit in memory as a list.
    let mut todo = match lease {
        Some((from, steps)) => {
            // A lease past the end would be a controller bug; refusing it keeps every step in range.
            if steps == 0 || from.checked_add(steps).is_none_or(|end| end > order.len()) {
                return Err(format!(
                    "lease {from}+{steps} is not inside the {} steps of #{}",
                    order.len(),
                    p.n
                ));
            }
            let left = ledger::lease_todo(&lines, p.n, seed, from, steps).count();
            println!(
                "lease {from}..{}: {left} of {steps} steps to run",
                from + steps
            );
            Box::new(
                ledger::lease_todo(&lines, p.n, seed, from, steps)
                    .take(blocks.unwrap_or(u64::MAX) as usize),
            ) as Box<dyn Iterator<Item = u64>>
        }
        None => {
            let next = ledger::next_step(&lines, p.n, seed);
            Box::new((next..order.len()).take(blocks.unwrap_or(1) as usize))
        }
    }
    .peekable();
    println!(
        "#{} {}: 2^{} blocks of 2^{} keys, seed {seed:?}, backend {}, from step {}",
        p.n,
        p.address,
        order_bits(p.n),
        block_bits(p.n),
        backend.name(),
        todo.peek().map_or("-".into(), |s| s.to_string())
    );
    if todo.peek().is_none() && lease.is_none() {
        println!("every block of #{} is in the ledger", p.n);
    }
    for step in todo {
        let block = order.block(step);
        let job = puzzle_job(p, block)?;
        let (started, t) = (unix_now(), Instant::now());
        let mut r = backend.search_block(&job)?;
        reclaim_match(&job, &mut r);
        if let Some(key) = r.found {
            return Ok(found(p, key, found_file));
        }
        if r.keys_checked != 1u64 << job.bits {
            return Err(format!(
                "{} returned {} keys for a 2^{} block",
                backend.name(),
                r.keys_checked,
                job.bits
            ));
        }
        let secs = t.elapsed().as_secs_f64();
        ledger::append(
            ledger_path,
            &ledger::LedgerLine {
                puzzle: p.n,
                seed: seed.into(),
                step,
                block,
                block_bits: job.bits,
                keys: r.keys_checked,
                share_bits: job.share_bits,
                shares: r.shares.iter().map(|k| k.to_hex()).collect(),
                started_unix: started,
                seconds: secs,
                backend: backend.name().into(),
                engine: ENGINE_VERSION.into(),
            },
        )?;
        println!(
            "step {step} block {block}: {} keys in {secs:.2} s ({:.2} Mkeys/s), {} shares",
            r.keys_checked,
            r.keys_checked as f64 / secs / 1e6,
            r.shares.len()
        );
    }
    Ok(0)
}

/// Grows the job until one takes about 2 s, then reports the rate over the remaining time.
/// Runs on #71's real target, so a match takes the same path as in a search.
fn bench(
    p: &Puzzle,
    backend: &dyn Backend,
    seconds: u64,
    found_file: &Path,
) -> Result<i32, String> {
    let (mut bits, mut i) = (20u32, 0u64);
    let (mut keys, mut secs) = (0u64, 0f64);
    // Shares seen against keys / 2^S expected. Too few shares would mean keys claimed but never
    // hashed; wrong or duplicated keys still hash uniformly, so only the CPU re-check below
    // catches those.
    let (mut shares, mut expected) = (0u64, 0f64);
    let mut counted_bits = None; // the size of the jobs the rate counts, for the report line
    let t0 = Instant::now();
    while t0.elapsed().as_secs() < seconds {
        // Successive #71 blocks; a job never exceeds one block, so it stays inside the range.
        // About 4096 shares a job (the backend allows up to 2^19), each re-checked on the CPU below.
        let job = BlockJob {
            first_key: block_first_key(71, i % (1 << 30)),
            bits,
            target: p.hash160()?,
            share_bits: bits - 12,
        };
        let t = Instant::now();
        let mut r = backend.search_block(&job)?;
        let dt = t.elapsed().as_secs_f64();
        // As in a search: a target misreported as a share must become a match, never a
        // "bad share" error that ends the process with the key only in memory.
        reclaim_match(&job, &mut r);
        if let Some(key) = r.found {
            return Ok(found(p, key, found_file));
        }
        // Each share must be a distinct key of this job that really hashes to share_bits zero bits,
        // re-checked on the CPU (about 16 hashes a job, after the timing): an excess of shares
        // then cannot hide duplicated or out-of-block keys, and a wrong share fails the bench.
        let bad = bad_shares(&job, &r.shares);
        if bad != 0 {
            return Err(format!(
                "{} reported {bad} shares that are duplicates, outside the job or not shares",
                backend.name()
            ));
        }
        if dt < 2.0 && bits < 40 {
            bits += 1;
        } else {
            keys += r.keys_checked;
            secs += dt;
            shares += r.shares.len() as u64;
            expected += r.keys_checked as f64 / (1u64 << job.share_bits) as f64;
            counted_bits = Some(bits);
        }
        i += 1;
    }
    let Some(bits) = counted_bits else {
        return Err("bench too short to measure; raise --seconds".into());
    };
    // Fewer shares than keys / 2^S predicts means keys counted but not hashed, which would also
    // inflate the rate. 5 sigma below: a false alarm about once in 3 million benches; a 60 s bench
    // expects about 60k shares, so a shortfall of 2% or more fails it.
    if (shares as f64) < expected - 5.0 * expected.sqrt() {
        return Err(format!(
            "{}: {shares} shares where {expected:.0} were expected: keys counted but not hashed",
            backend.name()
        ));
    }
    // The rate stays first on the line: the agent reads the first "<n> Mkeys/s".
    println!(
        "{}: {:.3} Mkeys/s ({keys} keys in {secs:.1} s, jobs of 2^{bits}), {shares} shares at {} bits, each re-checked on the CPU (expected {expected:.1})",
        backend.name(),
        keys as f64 / secs / 1e6,
        bits - 12
    );
    Ok(0)
}

/// Shares (sorted) that repeat, fall outside the job, or do not hash to share_bits zero bits.
fn bad_shares(job: &BlockJob, shares: &[U256]) -> usize {
    let end = job.first_key.plus(1u64 << job.bits);
    shares.windows(2).filter(|w| w[0] == w[1]).count()
        + shares
            .iter()
            .filter(|k| {
                **k < job.first_key
                    || **k >= end
                    || key_hash160(k).is_none_or(|h| leading_zero_bits(&h) < job.share_bits)
            })
            .count()
}

#[cfg(test)]
mod tests {
    use super::*;
    use bombe_search::BlockResult;

    /// A backend that reports the job's first key twice as its only shares.
    struct DuplicateShare;
    impl Backend for DuplicateShare {
        fn name(&self) -> &'static str {
            "duplicate-share"
        }
        fn search_block(&self, job: &BlockJob) -> Result<BlockResult, String> {
            Ok(BlockResult {
                keys_checked: 1u64 << job.bits,
                shares: vec![job.first_key, job.first_key],
                found: None,
            })
        }
    }

    #[test]
    fn bench_fails_on_a_bad_share() {
        let table = load_table(BUILTIN_TABLE).unwrap();
        let p = find_puzzle(&table, 71).unwrap().clone();
        let e = bench(
            &p,
            &DuplicateShare,
            5,
            Path::new("/nonexistent/bombe-test.key"),
        )
        .unwrap_err();
        assert!(
            e.contains("shares that are duplicates, outside the job or not shares"),
            "{e}"
        );
    }

    #[test]
    fn share_38_is_a_38_bit_share_of_solved_42() {
        let k = U256::from_u64(SHARE_38);
        assert_eq!(key_hash160(&k).map(|h| leading_zero_bits(&h)), Some(38));
        let table = load_table(BUILTIN_TABLE).unwrap();
        let p = find_puzzle(&table, 42).unwrap();
        assert!(p.key_is_public() && k >= U256::pow2(41) && k < U256::pow2(42));
    }

    #[test]
    fn a_repeated_real_share_is_bad() {
        // Inside #20 (solved and empty): real shares from the CPU reference, then one of them twice.
        let job = BlockJob {
            first_key: U256::pow2(19),
            bits: 12,
            target: [0xff; 20],
            share_bits: 4,
        };
        let r = CpuBackend::new(2, 4).search_block(&job).unwrap();
        assert!(!r.shares.is_empty() && bad_shares(&job, &r.shares) == 0);
        let mut dup = r.shares.clone();
        dup.insert(0, dup[0]);
        assert_eq!(bad_shares(&job, &dup), 1);
    }
}
