# DuckDB: link the prebuilt library in dev builds instead of compiling it

> **Status: DEFERRED (2026-12-05).** Nothing below is built.
>
> Raised while freeing disk space after the DuckDB 2.0.1 migration: `rust/target`
> had reached 133 GB, of which `debug/build` was 50 GB. Most of that was stale
> `libduckdb-sys-<hash>` builds of the bundled C++ amalgamation, one per version,
> feature or env change. Cargo never removes them. Until this lands,
> `cargo sweep --time 14` (from `cargo install cargo-sweep`) or removing
> `target/debug` from time to time keeps the disk under control.

## What the crate already supports

`libduckdb-sys 1.20001.0` (see its README, "linking"):

- **Without any `bundled` feature**, the build script downloads DuckDB's
  prebuilt **shared** library and links against it. The default `download-lib`
  feature does this. The release is pinned by the crate's `.duckdb-release`
  file, which is the same v2.0.1 commit that `bundled` vendors, so dev and
  release run the same engine and write the same storage format. The archive
  is cached in `target/duckdb-download/<target>/<version>`.
- `DUCKDB_LIB_DIR` / `DUCKDB_INCLUDE_DIR` point the build at a library already
  installed on the machine instead.
- `DUCKDB_DOWNLOAD_LIB=0|1` turns the download off or forces it.
- Leave `DUCKDB_STATIC` unset: the downloaded archives contain no static library.

Today `adsb-data-engine/Cargo.toml` enables `features = ["bundled"]`, so every
crate in the workspace compiles DuckDB from source and links it statically.

## Why not simply switch

The library is **dynamic**, and every place that runs a binary assumes a static
one:

| Where | What breaks or changes |
|---|---|
| `cargo test`, `cargo run` | Should work: cargo adds native search paths inside `target/` to the dynamic library path. Verify. |
| `tauri dev`, `stack.sh` (`make up`) | They launch binaries outside cargo. They need an rpath or `DYLD_FALLBACK_LIBRARY_PATH` / `LD_LIBRARY_PATH`, or the binary fails at startup. |
| Distributed Tauri bundle | Would have to ship `libduckdb.dylib` (`bundle.macOS.frameworks`) and fix its install name. |
| Pi recorder, arm64 | The image would have to carry `libduckdb.so`. Check that DuckDB's published `linux-arm64` library fits the fleet's glibc ceiling (≤ 2.36, see `rust/docs/DEPLOYMENT.md`). |
| Pi 3 / Pi Zero, armv7 (32-bit) | Not affected. These nodes run the feed client alone (`make feed-armv7`), which does not link DuckDB, and DuckDB does not build for this target at all. |

## Proposed shape

Keep `bundled` for everything that ships. Use the prebuilt library only in
local dev builds.

1. In `adsb-data-engine`: drop `bundled` from the `duckdb` dependency. Add a
   crate feature `bundled = ["duckdb/bundled"]`, on by default. Cargo features
   are additive: a dev build can only drop `bundled` if **no** crate in the
   graph turns it back on, so every workspace dependent must go through this
   feature (`default-features` handled consistently).
2. A dev profile or alias, for example a `cargo` alias or a `make` variable,
   that builds with `--no-default-features` plus the features each binary still
   needs.
3. `tauri dev` and `stack.sh`: export the library path, or set an rpath to
   `target/duckdb-download/...` in dev builds only.
4. Release paths stay unchanged and keep compiling DuckDB:
   - `make server-arm64`, the armv7 cross build, and `tauri build`.
   - CI keeps running one bundled build, so the shipped configuration is still
     tested.

## Open questions

- Is the time saved worth dev binaries being built differently from shipped
  ones? A one-off DuckDB compile costs a few minutes, and it only reruns when
  the version, features or env change.
- The arm64 Docker build is where a prebuilt library would save the most time,
  but it also ships. It is only worth considering if the glibc check passes and
  the image is allowed to carry a shared library.
- Extensions are not affected: Quack and the others load through
  `INSTALL` / `LOAD`, which match the engine version, static or dynamic.
