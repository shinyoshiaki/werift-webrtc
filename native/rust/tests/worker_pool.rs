//! The pool of the process: in a process of its own, because it can be
//! configured only once and only before its first use.

mod common;

use std::net::UdpSocket;
use std::num::NonZeroUsize;

use werift::{
    Error, TurnConfig, TurnServerDriver, UdpTurnServer, UdpTurnServerAddresses, WorkerPool, WorkerPoolConfig,
    WorkerPoolStats,
};

fn loopback() -> UdpTurnServerAddresses {
    UdpTurnServerAddresses {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_ip: "127.0.0.1".parse().unwrap(),
        external_relay_ip: None,
    }
}

/// The threads of the crate, as the system sees them.
#[cfg(target_os = "linux")]
fn assert_threads(expected: usize) {
    let names = std::fs::read_dir("/proc/self/task")
        .unwrap()
        .filter_map(|task| std::fs::read_to_string(task.unwrap().path().join("comm")).ok());
    assert_eq!(names.filter(|name| name.starts_with("werift")).count(), expected);
}

#[cfg(not(target_os = "linux"))]
fn assert_threads(_expected: usize) {}

fn assert_workers(expected: usize) {
    let stats = WorkerPool::process().stats();
    assert_eq!((stats.live, stats.created), (expected, expected));
    assert_threads(expected);
}

#[test]
fn the_pool_of_the_process_starts_workers_on_demand() {
    // Arrange: 2 本まで
    let config = WorkerPoolConfig {
        max_workers: NonZeroUsize::new(2).unwrap(),
        max_replacements: 0,
    };
    // Act / Assert: 設定できるのは 1 回だけで、thread は作られない
    assert_eq!(WorkerPool::configure_process(config), Ok(()));
    assert_eq!(WorkerPool::configure_process(config), Err(Error::PoolConfigured));
    assert_eq!(WorkerPool::process().stats(), WorkerPoolStats::default());
    assert_threads(0);

    // Act: 届かない relay の設定と、使用中の port で開始する
    let used = UdpSocket::bind("127.0.0.1:0").unwrap();
    let unreachable = UdpTurnServerAddresses {
        relay_ip: "0.0.0.0".parse().unwrap(),
        ..loopback()
    };
    let busy = UdpTurnServerAddresses {
        listen: used.local_addr().unwrap(),
        ..loopback()
    };
    for addresses in [unreachable, busy] {
        assert!(UdpTurnServer::start(&common::config(), addresses, None).is_err());
    }
    // Assert: 失敗してもワーカーは作られない
    assert_workers(0);

    // Act / Assert: 最初の開始で 1 本、同時の 2 つ目で 2 本になる
    let first = UdpTurnServer::start(&common::config(), loopback(), None).unwrap();
    assert_workers(1);
    let second = TurnServerDriver::spawn(&common::config()).unwrap();
    assert_workers(2);
    // Act / Assert: 上限を超えた分は、今のワーカーに入る
    let third = UdpTurnServer::start(&common::config(), loopback(), None).unwrap();
    assert_workers(2);
    assert_eq!(WorkerPool::process().stats().sessions, 3);
    // Act / Assert: 停止しても thread は残り、次のセッションが使う
    drop((first, second, third));
    assert_eq!(WorkerPool::process().stats().idle, 2);
    let again = UdpTurnServer::start(&common::config(), loopback(), None).unwrap();
    assert_workers(2);
    drop(again);
    // Act / Assert: セッションの設定のエラーは、場所を残さない
    let refused = TurnConfig {
        password_algorithms: Some(vec![99]),
        ..common::config()
    };
    assert!(TurnServerDriver::spawn(&refused).is_err());
    assert_eq!(WorkerPool::process().stats().idle, 2);
}
