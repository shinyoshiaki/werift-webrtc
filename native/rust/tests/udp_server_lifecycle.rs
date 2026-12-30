//! Alone in its process, because it counts the threads and descriptors.
#![cfg(target_os = "linux")]

mod common;

use common::UdpClient;
use werift::{UdpTurnServer, UdpTurnServerAddresses};

fn entries(dir: &str) -> usize {
    std::fs::read_dir(dir).unwrap().count()
}

#[test]
fn repeated_start_and_stop_leave_one_worker_and_no_socket() {
    // Arrange
    let addresses = UdpTurnServerAddresses {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_ip: "127.0.0.1".parse().unwrap(),
        external_relay_ip: None,
    };
    // Arrange: 1 回目で作られるワーカーは残るので、その後の数を基準にする
    let before = entries("/proc/self/task");
    drop(UdpTurnServer::start(&common::config(), addresses, None).unwrap());
    let threads = entries("/proc/self/task");
    let descriptors = entries("/proc/self/fd");
    assert_eq!(threads, before + 1);
    for round in 0..100 {
        // Act: relay が開いたまま、または通信の途中で止める
        let server = UdpTurnServer::start(&common::config(), addresses, None).unwrap();
        assert_eq!(entries("/proc/self/task"), threads);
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
    // Assert: thread と descriptor の数は、1 回目の後から増えない
    assert_eq!(entries("/proc/self/task"), threads);
    assert_eq!(entries("/proc/self/fd"), descriptors);
}
