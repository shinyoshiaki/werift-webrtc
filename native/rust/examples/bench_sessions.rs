//! Throughput, latency, CPU time, memory and threads of sessions under load:
//! `cargo run --release --example bench_sessions -- <udp|driver> <sessions>
//! <burst>`. One condition per process, because the memory of ended threads
//! would count for the next. Compare revisions by alternating their binaries.

#[path = "../tests/common/mod.rs"]
mod common;
mod sessions;

fn main() {
    sessions::run(&std::env::args().skip(1).collect::<Vec<_>>());
}
