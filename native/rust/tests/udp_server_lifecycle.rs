//! Alone in its process, because it counts the threads and descriptors.
#![cfg(target_os = "linux")]

mod common;

use common::UdpClient;
use werift::{UdpTurnServer, UdpTurnServerAddresses};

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
    let count = || (entries("/proc/self/task"), entries("/proc/self/fd"));
    let before = count();
    for round in 0..100 {
        // Act: relay が開いたまま、または通信の途中で止める
        let server = UdpTurnServer::start(&common::config(), addresses, None).unwrap();
        assert_eq!(entries("/proc/self/task"), before.0 + 1);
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
    assert_eq!(count(), before);
}
