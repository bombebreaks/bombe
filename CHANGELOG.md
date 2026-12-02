# Changelog

## [0.1.0] - 2026-12-03

- The first public release, with the launch of the search on Bitcoin puzzle #71.
- Prebuilt `bombe` binaries with the CPU backend (`puzzle`, `search`, `verify-shares`, `selftest`, `bench`) for Linux (x86_64 and aarch64, static) and macOS (x86_64 and arm64). A GPU host builds from source with `--features cuda`.
- Every archive is listed in `SHA256SUMS`, and its build provenance is attested by GitHub: `gh attestation verify <archive> --repo bombebreaks/bombe`.
