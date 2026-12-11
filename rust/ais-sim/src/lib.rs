//! Tiny AIS simulator.
//!
//! A scenario (TOML) defines a few Class A and Class B ships, placed by
//! bearing and distance from a centre point so no real location needs to be
//! written down. The generator moves them by dead reckoning (optionally around
//! a loop of waypoints) and emits `!AIVDM` sentences at the ITU-R M.1371
//! reporting intervals: positions (types 1 and 18) and static data (types 5
//! and 24). The output is what AIS-catcher sends: one sentence per UDP
//! datagram, or newline-terminated lines over TCP.
//!
//! The core (`encode`, `scenario`, `fleet`, `schedule`, `generator`) is pure
//! and tested without sockets; `output` is the I/O shell.

pub mod cli;
pub mod encode;
pub mod fleet;
pub mod generator;
pub mod output;
pub mod scenario;
pub mod schedule;
