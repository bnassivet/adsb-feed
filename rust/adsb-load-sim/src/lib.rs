//! A dump1090 stand-in for load testing: serves a configurable fleet of
//! simulated aircraft as SBS-1 lines over TCP, at realistic per-aircraft
//! message rates, so the whole pipeline (feed → MQTT → recorder/desktop →
//! DuckDB → UI) is exercised the way real traffic exercises it.
//!
//! The pieces are pure and clock-free so they test without sockets:
//! [`sbs`] formats lines, [`fleet`] moves aircraft, [`schedule`] decides which
//! messages are due on a tick, [`profile`] decides how many aircraft fly.

pub mod cli;
pub mod fleet;
pub mod generator;
pub mod profile;
pub mod sbs;
pub mod schedule;
pub mod server;
