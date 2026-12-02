// SPDX-License-Identifier: AGPL-3.0-only
//! The ledger: one JSON line per finished block, append-only, so a day's log can cite exactly
//! which blocks ran, and anyone can re-check every share in it.

use crate::order::BlockOrder;
use crate::{block_bits, block_first_key, order_bits, share_bits, MAX_PUZZLE};
use bombe_core::{find_puzzle, key_hash160, leading_zero_bits, Puzzle, U256};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::{BufRead, Write};
use std::path::Path;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct LedgerLine {
    pub puzzle: u32,
    pub seed: String,
    /// Position in the seed's block order; `block` = order(seed).block(step).
    pub step: u64,
    pub block: u64,
    pub block_bits: u32,
    pub keys: u64,
    pub share_bits: u32,
    /// Share keys, 64 hex digits each, ascending.
    pub shares: Vec<String>,
    pub started_unix: u64,
    pub seconds: f64,
    pub backend: String,
    pub engine: String,
}

pub fn append(path: &Path, line: &LedgerLine) -> Result<(), String> {
    let mut s = serde_json::to_string(line).map_err(|e| e.to_string())?;
    s.push('\n');
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("ledger {}: {e}", path.display()))?;
    f.write_all(s.as_bytes())
        .and_then(|_| f.sync_data())
        .map_err(|e| format!("ledger {}: {e}", path.display()))
}

/// An append cut short (a full disk, a crash) leaves a last line with no newline, which `read`
/// refuses, so the search would never start again. A whole line that only lacks its newline gets
/// it; a fragment is dropped, since it was never a finished block (the controller never took it
/// either: it waits for a newline). Only the search, the one writer, calls this, before it reads.
pub fn repair_tail(path: &Path) -> Result<(), String> {
    let err = |e: std::io::Error| format!("ledger {}: {e}", path.display());
    let text = match std::fs::read(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(err(e)),
    };
    if text.is_empty() || text.ends_with(b"\n") {
        return Ok(());
    }
    let start = text.iter().rposition(|&b| b == b'\n').map_or(0, |p| p + 1);
    let whole = serde_json::from_slice::<LedgerLine>(&text[start..]).is_ok();
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(path)
        .map_err(err)?;
    if whole {
        f.write_all(b"\n").map_err(err)?;
    } else {
        f.set_len(start as u64).map_err(err)?;
    }
    f.sync_data().map_err(err)?;
    eprintln!(
        "bombe: ledger {}: {} a torn last line ({} bytes)",
        path.display(),
        if whole { "finished" } else { "dropped" },
        text.len() - start
    );
    Ok(())
}

/// Reads every line; a missing file is an empty ledger, a malformed line is an error (a ledger
/// that silently drops lines would let a resumed search repeat or skip blocks).
pub fn read(path: &Path) -> Result<Vec<LedgerLine>, String> {
    let f = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("ledger {}: {e}", path.display())),
    };
    let mut out = vec![];
    for (i, l) in std::io::BufReader::new(f).lines().enumerate() {
        let l = l.map_err(|e| e.to_string())?;
        if l.trim().is_empty() {
            continue;
        }
        out.push(
            serde_json::from_str(&l)
                .map_err(|e| format!("ledger {} line {}: {e}", path.display(), i + 1))?,
        );
    }
    Ok(out)
}

/// The next step to run for (puzzle, seed): one past the highest finished step. Only a lone
/// runner resumes this way; with leases a ledger has gaps that belong to other runners.
pub fn next_step(lines: &[LedgerLine], puzzle: u32, seed: &str) -> u64 {
    lines
        .iter()
        .filter(|l| l.puzzle == puzzle && l.seed == seed)
        .map(|l| l.step.saturating_add(1))
        .max()
        .unwrap_or(0)
}

/// The steps of a lease [from, from + steps) that the ledger does not hold yet, in order. Two
/// runners split the public order into leases handed out by the controller; a runner resumes
/// inside its own lease and never runs a step its ledger already has.
pub fn lease_todo(
    lines: &[LedgerLine],
    puzzle: u32,
    seed: &str,
    from: u64,
    steps: u64,
) -> impl Iterator<Item = u64> {
    let done: HashSet<u64> = lines
        .iter()
        .filter(|l| l.puzzle == puzzle && l.seed == seed)
        .map(|l| l.step)
        .collect();
    (from..from.saturating_add(steps)).filter(move |s| !done.contains(s))
}

#[derive(Debug, Default)]
pub struct Report {
    pub blocks: u64,
    pub shares: u64,
    pub claimed_keys: u128,
    /// sum of 2^S over all shares: an unbiased estimate of the keys actually hashed.
    pub estimated_keys: f64,
    pub errors: Vec<String>,
}

/// Checks every line: the parameters match the puzzle, the block is the one the seed's order
/// puts at that step, no block is listed twice, and every share is inside its block, has S
/// leading zero bits in its hash160, and is not the puzzle's key.
pub fn verify(lines: &[LedgerLine], table: &[Puzzle]) -> Report {
    let mut r = Report::default();
    let mut seen = HashSet::new();
    for (i, l) in lines.iter().enumerate() {
        let at = i + 1;
        let p = match find_puzzle(table, l.puzzle) {
            Ok(p) if l.puzzle <= MAX_PUZZLE => p,
            _ => {
                r.errors
                    .push(format!("line {at}: unknown puzzle #{}", l.puzzle));
                continue;
            }
        };
        let (b, s) = (block_bits(p.n), share_bits(block_bits(p.n)));
        if l.block_bits != b || l.share_bits != s || l.keys != 1u64 << b {
            r.errors.push(format!(
                "line {at}: parameters (B {}, S {}, keys {}) are not #{}'s (B {b}, S {s}, keys {})",
                l.block_bits,
                l.share_bits,
                l.keys,
                p.n,
                1u64 << b
            ));
            continue;
        }
        let order = BlockOrder::new(&l.seed, order_bits(p.n));
        if l.step >= order.len() || order.block(l.step) != l.block {
            r.errors.push(format!(
                "line {at}: block {} is not step {} of seed {:?}",
                l.block, l.step, l.seed
            ));
            continue;
        }
        if !seen.insert((l.puzzle, l.block)) {
            r.errors.push(format!(
                "line {at}: block {} of #{} is listed twice",
                l.block, l.puzzle
            ));
        }
        let target = p.hash160().unwrap_or([0; 20]);
        let first = block_first_key(p.n, l.block);
        let end = first.plus(1u64 << b);
        let mut shares = HashSet::new();
        for h in &l.shares {
            let k = match U256::from_hex(h) {
                Ok(k) => k,
                Err(e) => {
                    r.errors.push(format!("line {at}: {e}"));
                    continue;
                }
            };
            let hash = key_hash160(&k).unwrap_or([0xff; 20]);
            if k < first || k >= end {
                r.errors
                    .push(format!("line {at}: share {k} is outside the block"));
            } else if hash == target {
                // Never echo it: this report may be posted.
                r.errors
                    .push(format!("line {at}: a share is the puzzle key itself"));
            } else if leading_zero_bits(&hash) < s {
                r.errors.push(format!(
                    "line {at}: share {k} has fewer than {s} leading zero bits"
                ));
            } else if !shares.insert(k) {
                r.errors
                    .push(format!("line {at}: share {k} is listed twice"));
            } else {
                r.shares += 1;
                r.estimated_keys += 2f64.powi(s as i32);
            }
        }
        r.blocks += 1;
        r.claimed_keys += l.keys as u128;
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cpu::CpuBackend;
    use crate::{puzzle_job, Backend, BlockJob, ENGINE_VERSION};
    use bombe_core::{load_table, BUILTIN_TABLE};

    fn line_for(t: &[Puzzle], n: u32, seed: &str, step: u64) -> LedgerLine {
        let p = find_puzzle(t, n).unwrap();
        let block = BlockOrder::new(seed, order_bits(n)).block(step);
        // A dummy target: these single-block puzzles contain their own key, and a match would
        // stop the block early.
        let job = BlockJob {
            target: [0xff; 20],
            ..puzzle_job(p, block).unwrap()
        };
        let r = CpuBackend::new(4, 8).search_block(&job).unwrap();
        LedgerLine {
            puzzle: n,
            seed: seed.into(),
            step,
            block,
            block_bits: job.bits,
            keys: r.keys_checked,
            share_bits: job.share_bits,
            shares: r.shares.iter().map(|k| k.to_hex()).collect(),
            started_unix: 1_700_000_000,
            seconds: 0.5,
            backend: "cpu".into(),
            engine: ENGINE_VERSION.into(),
        }
    }

    #[test]
    fn torn_tail_is_finished_or_dropped() {
        let t = load_table(BUILTIN_TABLE).unwrap();
        let dir = std::env::temp_dir().join(format!("bombe-ledger-torn-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ledger.jsonl");
        let (a, b) = (line_for(&t, 12, "s", 0), line_for(&t, 16, "s", 0));
        let json = |l: &LedgerLine| serde_json::to_string(l).unwrap();
        // A fragment (an append cut short): refused by read, dropped by the repair, and the next
        // append lands on a clean line.
        std::fs::write(&path, format!("{}\n{}", json(&a), &json(&b)[..40])).unwrap();
        assert!(read(&path).is_err());
        repair_tail(&path).unwrap();
        assert_eq!(read(&path).unwrap(), vec![a.clone()]);
        append(&path, &b).unwrap();
        assert_eq!(read(&path).unwrap(), vec![a.clone(), b.clone()]);
        // A whole line that only lost its newline is kept and finished.
        std::fs::write(&path, format!("{}\n{}", json(&a), json(&b))).unwrap();
        repair_tail(&path).unwrap();
        assert!(std::fs::read(&path).unwrap().ends_with(b"\n"));
        assert_eq!(read(&path).unwrap(), vec![a.clone(), b.clone()]);
        // A clean ledger and a missing one are left alone.
        let before = std::fs::read(&path).unwrap();
        repair_tail(&path).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), before);
        repair_tail(&dir.join("none.jsonl")).unwrap();
        assert!(!dir.join("none.jsonl").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn round_trip_resume_and_verify() {
        let t = load_table(BUILTIN_TABLE).unwrap();
        let dir = std::env::temp_dir().join(format!("bombe-ledger-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ledger.jsonl");
        // #16 has B = 15, #12 has B = 11; both are one block.
        let lines = vec![line_for(&t, 16, "s", 0), line_for(&t, 12, "s", 0)];
        assert!(lines[0].shares.len() > 2);
        for l in &lines {
            append(&path, l).unwrap();
        }
        let back = read(&path).unwrap();
        assert_eq!(back, lines);
        assert_eq!(next_step(&back, 16, "s"), 1);
        assert_eq!(next_step(&back, 16, "other"), 0);
        let r = verify(&back, &t);
        assert!(r.errors.is_empty(), "{:?}", r.errors);
        assert_eq!(
            r.shares as usize,
            lines.iter().map(|l| l.shares.len()).sum::<usize>()
        );

        // Tampering is caught: a forged share, a wrong block, a duplicate, a bad parameter.
        let mut bad = back.clone();
        bad[0].shares[0] = U256::from_hex(&bad[0].shares[0]).unwrap().plus(1).to_hex();
        bad[1].block_bits = 3;
        bad.push(back[0].clone());
        let r = verify(&bad, &t);
        assert_eq!(r.errors.len(), 3, "{:?}", r.errors);

        std::fs::write(&path, "{not json}\n").unwrap();
        assert!(read(&path).is_err());
        assert!(read(&dir.join("missing")).unwrap().is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn line71(seed: &str, step: u64) -> LedgerLine {
        LedgerLine {
            puzzle: 71,
            seed: seed.into(),
            step,
            block: BlockOrder::new(seed, 30).block(step),
            block_bits: 40,
            keys: 1 << 40,
            share_bits: 36,
            shares: vec![],
            started_unix: 0,
            seconds: 0.0,
            backend: "cpu".into(),
            engine: ENGINE_VERSION.into(),
        }
    }

    #[test]
    fn leases_resume_inside_their_range_and_skip_other_runners_steps() {
        // Runner A holds leases [0, 4) and [8, 12); runner B holds [4, 8). A's ledger has gaps.
        let a: Vec<_> = [0, 1, 8].iter().map(|&s| line71("s", s)).collect();
        assert_eq!(
            lease_todo(&a, 71, "s", 0, 4).collect::<Vec<_>>(),
            vec![2, 3]
        );
        assert_eq!(
            lease_todo(&a, 71, "s", 8, 4).collect::<Vec<_>>(),
            vec![9, 10, 11]
        );
        assert_eq!(
            lease_todo(&a, 71, "s", 4, 4).collect::<Vec<_>>(),
            vec![4, 5, 6, 7]
        );
        // Another seed's or puzzle's lines do not count as done.
        assert_eq!(
            lease_todo(&a, 71, "t", 0, 2).collect::<Vec<_>>(),
            vec![0, 1]
        );
        assert_eq!(lease_todo(&a, 70, "s", 0, 2).count(), 2);
        assert_eq!(lease_todo(&a, 71, "s", 0, 0).count(), 0);
    }

    #[test]
    fn a_ledger_with_gaps_verifies_and_an_overlap_is_refused() {
        let t = load_table(BUILTIN_TABLE).unwrap();
        // Two runners' ledgers merged: not contiguous, not in order, and still one valid ledger.
        let merged: Vec<_> = [0, 1, 8, 9, 4, 5, 2]
            .iter()
            .map(|&s| line71("s", s))
            .collect();
        let r = verify(&merged, &t);
        assert!(r.errors.is_empty(), "{:?}", r.errors);
        assert_eq!(r.blocks, 7);
        assert_eq!(next_step(&merged, 71, "s"), 10);
        // A step run by both runners is the same block twice: refused.
        let mut overlap = merged.clone();
        overlap.push(line71("s", 4));
        let r = verify(&overlap, &t);
        assert_eq!(r.errors.len(), 1, "{:?}", r.errors);
        assert!(r.errors[0].contains("listed twice"));
    }

    #[test]
    fn a_multi_block_order_is_checked() {
        let t = load_table(BUILTIN_TABLE).unwrap();
        // #71 blocks are 2^40 keys, too many to search here; an empty-share line still
        // exercises the order rule over a 30-bit index space.
        let order = BlockOrder::new("s", 30);
        let mut l = LedgerLine {
            puzzle: 71,
            seed: "s".into(),
            step: 5,
            block: order.block(5),
            block_bits: 40,
            keys: 1 << 40,
            share_bits: 36,
            shares: vec![],
            started_unix: 0,
            seconds: 0.0,
            backend: "cpu".into(),
            engine: ENGINE_VERSION.into(),
        };
        assert!(verify(&[l.clone()], &t).errors.is_empty());
        l.block = order.block(6);
        assert_eq!(verify(&[l], &t).errors.len(), 1);
    }
}
