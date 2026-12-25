//! Alone in its process, because it counts the threads and descriptors.
#![cfg(target_os = "linux")]

mod common;

use std::time::{Duration, Instant};

use common::UdpClient;
use werift::{UdpTurnServer, UdpTurnServerAddresses};

/// Waits for the number of threads: one that was joined stays listed until the
/// kernel has removed it.
fn wait_for_threads(expected: usize) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while entries("/proc/self/task") != expected && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(entries("/proc/self/task"), expected);
}

fn entries(dir: &str) -> usize {
    std::fs::read_dir(dir).unwrap().count()
}

#[test]
fn repeated_start_and_stop_leave_no_thread_or_socket() {
    // Arrange
    let addresses = UdpTurnServerAddresses {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_ip: "127.0.0.1".parse().unwrap(),
        external_relay_ip: None,
    };
    let threads = entries("/proc/self/task");
    let descriptors = entries("/proc/self/fd");
    for round in 0..100 {
        // Act: relay が開いたまま、または通信の途中で止める
        let server = UdpTurnServer::start(&common::config(), addresses, None).unwrap();
        wait_for_threads(threads + 1);
        let client = UdpClient::new(server.local_address());
        if round % 2 == 0 {
            client.allocate();
            assert_eq!(server.stats().open_relays, 1);
        } else {
            for _ in 0..50 {
                client.send(&common::binding_request());
            }
        }
        if round % 3 == 0 {
            server.stop();
        }
        // Assert: 停止か破棄が戻った時点で、同じ port を使い直せる
        let address = server.local_address();
        drop(server);
        std::net::UdpSocket::bind(address).unwrap();
    }
    // Assert: thread と descriptor の数が元に戻る
    wait_for_threads(threads);
    assert_eq!(entries("/proc/self/fd"), descriptors);
}
