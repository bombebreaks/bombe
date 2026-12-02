// SPDX-License-Identifier: AGPL-3.0-only
//! End-to-end checks of the `bombe` binary, above all that an open puzzle's key never reaches
//! stdout, stderr or the ledger.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("bombe-cli-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// The built-in table with puzzle `n` edited.
fn fake_table(dir: &Path, n: usize, edit: impl Fn(&mut serde_json::Value)) -> PathBuf {
    let mut t: serde_json::Value = serde_json::from_str(bombe_core::BUILTIN_TABLE).unwrap();
    edit(&mut t["puzzles"][n - 1]);
    let p = dir.join("table.json");
    std::fs::write(&p, t.to_string()).unwrap();
    p
}

fn bombe(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_bombe"))
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn open_puzzle_key_goes_only_to_a_0600_file() {
    let dir = tmp("secret");
    // Pretend #20 (key 0xd2c55 = 863317) is still open and funded.
    let table = fake_table(&dir, 20, |p| {
        p["solved"] = false.into();
        p["sats"] = 1.into();
    });
    let (ledger, found) = (dir.join("ledger.jsonl"), dir.join("found.key"));
    let out = bombe(&[
        "--table",
        table.to_str().unwrap(),
        "search",
        "--puzzle",
        "20",
        "--blocks",
        "1",
        "--ledger",
        ledger.to_str().unwrap(),
        "--found-file",
        found.to_str().unwrap(),
    ]);
    assert_eq!(out.status.code(), Some(bombe_search::EXIT_FOUND_OPEN));
    let mut public = String::from_utf8_lossy(&out.stdout).to_lowercase();
    public += &String::from_utf8_lossy(&out.stderr).to_lowercase();
    public += &std::fs::read_to_string(&ledger)
        .unwrap_or_default()
        .to_lowercase();
    for leak in ["d2c55", "863317"] {
        assert!(!public.contains(leak), "key leaked: {public}");
    }
    assert!(public.contains("match for open puzzle #20"));
    assert_eq!(
        std::fs::metadata(&found).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(std::fs::read_to_string(&found)
        .unwrap()
        .contains("00000000000d2c55"));
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn solved_puzzle_key_is_printed() {
    let dir = tmp("solved");
    let out = bombe(&[
        "search",
        "--puzzle",
        "18",
        "--ledger",
        dir.join("l").to_str().unwrap(),
    ]);
    assert_eq!(out.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&out.stdout).contains("0x3080d"));
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn search_writes_a_ledger_that_verifies_and_resumes() {
    let dir = tmp("ledger");
    // #16's block with #1's address as the target: no match inside, so the block finishes.
    let table = fake_table(&dir, 16, |p| {
        p["address"] = "1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH".into()
    });
    let (t, l) = (table.to_str().unwrap(), dir.join("ledger.jsonl"));
    let l = l.to_str().unwrap();
    let out = bombe(&["--table", t, "search", "--puzzle", "16", "--ledger", l]);
    assert_eq!(
        out.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    // One block only: the second run finds the range finished.
    let again = bombe(&["--table", t, "search", "--puzzle", "16", "--ledger", l]);
    assert!(String::from_utf8_lossy(&again.stdout).contains("every block of #16 is in the ledger"));
    let v = bombe(&["--table", t, "verify-shares", l]);
    assert_eq!(
        v.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&v.stdout)
    );
    // A forged share fails verification.
    let text = std::fs::read_to_string(l).unwrap();
    let mut line: serde_json::Value = serde_json::from_str(text.lines().next().unwrap()).unwrap();
    line["shares"][0] = format!("{:064x}", 0x8001).into();
    std::fs::write(l, format!("{line}\n")).unwrap();
    assert_eq!(
        bombe(&["--table", t, "verify-shares", l]).status.code(),
        Some(1)
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn cuda_reports_not_available_without_the_feature() {
    let out = bombe(&["selftest", "--backend", "cuda"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("not available"));
}

#[test]
fn puzzle_info() {
    let out = bombe(&["puzzle", "71"]);
    let s = String::from_utf8_lossy(&out.stdout);
    assert!(
        s.contains("1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU")
            && s.contains("open")
            && s.contains("2^30 of 2^40"),
        "{s}"
    );
}

#[test]
fn a_lease_runs_its_range_once_and_refuses_one_outside_the_order() {
    let dir = tmp("lease");
    let table = fake_table(&dir, 16, |p| {
        p["address"] = "1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH".into()
    });
    let (t, l) = (table.to_str().unwrap(), dir.join("ledger.jsonl"));
    let l = l.to_str().unwrap();
    let lease = |from: &str, steps: &str| {
        bombe(&[
            "--table",
            t,
            "search",
            "--puzzle",
            "16",
            "--ledger",
            l,
            "--from-step",
            from,
            "--steps",
            steps,
        ])
    };
    // #16 is one block, so its order has one step: the lease [0, 1) is the whole order.
    let out = lease("0", "1");
    assert_eq!(
        out.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(String::from_utf8_lossy(&out.stdout).contains("lease 0..1: 1 of 1 steps to run"));
    // Run again: the step is in the ledger, so nothing is searched and no line is added.
    let again = lease("0", "1");
    assert_eq!(again.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&again.stdout).contains("0 of 1 steps to run"));
    assert_eq!(std::fs::read_to_string(l).unwrap().lines().count(), 1);
    assert_eq!(
        bombe(&["--table", t, "verify-shares", l]).status.code(),
        Some(0)
    );
    // Outside the order, empty, or half a lease: refused before anything runs.
    for (from, steps) in [
        ("1", "1"),
        ("0", "2"),
        ("0", "0"),
        ("18446744073709551615", "2"),
    ] {
        let r = lease(from, steps);
        assert_eq!(r.status.code(), Some(1), "{from}+{steps}");
    }
    let half = bombe(&[
        "--table",
        t,
        "search",
        "--puzzle",
        "16",
        "--ledger",
        l,
        "--from-step",
        "0",
    ]);
    assert_ne!(half.status.code(), Some(0));
    assert_eq!(std::fs::read_to_string(l).unwrap().lines().count(), 1);
    std::fs::remove_dir_all(&dir).unwrap();
}
