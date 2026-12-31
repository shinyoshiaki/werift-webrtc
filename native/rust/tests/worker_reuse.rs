//! Alone in its process, because it measures the memory.
#![cfg(target_os = "linux")]

mod common;

use std::num::NonZeroUsize;

use common::UdpClient;
use werift::{TurnServerDriver, UdpTurnServer, UdpTurnServerAddresses, WorkerPool, WorkerPoolConfig};

fn rss_kib() -> usize {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let line = status.lines().find(|line| line.starts_with("VmRSS:")).unwrap();
    line.split_whitespace().nth(1).unwrap().parse().unwrap()
}

/// 900 more sessions would add 45 MiB if each left an instance behind.
const LIMIT_KIB: usize = 4096;

#[test]
fn a_thousand_sessions_one_after_another_use_one_worker() {
    let addresses = UdpTurnServerAddresses {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_ip: "127.0.0.1".parse().unwrap(),
        external_relay_ip: None,
    };
    let server = |pool: &WorkerPool| {
        let server = UdpTurnServer::start_on(pool, &common::config(), addresses, None).unwrap();
        // With an allocation and its relay, that the end has to free.
        UdpClient::new(server.local_address()).allocate();
    };
    let driver = |pool: &WorkerPool| drop(TurnServerDriver::spawn_on(pool, &common::config()).unwrap());
    for kind in ["server", "driver"] {
        let session = |pool: &WorkerPool| match kind {
            "server" => server(pool),
            _ => driver(pool),
        };
        // Arrange: 何本でも作れるプールで、100 回繰り返しておく
        let pool = WorkerPool::new(WorkerPoolConfig {
            max_workers: NonZeroUsize::new(16).unwrap(),
            max_replacements: 16,
        });
        (0..100).for_each(|_| session(&pool));
        let before = rss_kib();
        // Act: 1000 回まで、1 つずつ作っては捨てる
        (100..1000).for_each(|_| session(&pool));
        // Assert: 作られたワーカーは 1 本だけで、メモリは回数に比例して増えない
        let grown = rss_kib().saturating_sub(before);
        assert_eq!(pool.stats().created, 1, "{kind}");
        assert!(grown <= LIMIT_KIB, "{kind}: {grown} KiB");
    }
}
