//! `bench_sessions` with another limit of workers: `cargo run --release
//! --example bench_workers -- <max workers> <udp|driver> <sessions> <burst>`.

#[path = "../tests/common/mod.rs"]
mod common;
mod sessions;

use werift::{WorkerPool, WorkerPoolConfig};

fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let config = WorkerPoolConfig {
        max_workers: args[0].parse().expect("a number of workers"),
        ..WorkerPoolConfig::default()
    };
    WorkerPool::configure_process(config).unwrap();
    sessions::run(&args[1..]);
}
