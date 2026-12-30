//! Time per relayed packet of `UdpTurnServer` on loopback: the CPU time of the
//! worker threads, so the client and the peer in this process do not count.
//!
//! `cargo run --release --example bench_udp`. Prints the median of the rounds.

#[path = "../tests/common/mod.rs"]
mod common;

use std::net::UdpSocket;

use common::UdpClient;
use werift::{UdpTurnServer, UdpTurnServerAddresses};

const ROUNDS: usize = 15;
const PACKETS: usize = 3200;
const PAYLOAD: [u8; 1200] = [7; 1200];

/// CPU time of the worker threads in nanoseconds.
fn server_cpu_time() -> u64 {
    std::fs::read_dir("/proc/self/task")
        .unwrap()
        .map(|task| {
            let task = task.unwrap().path();
            let read = |name: &str| std::fs::read_to_string(task.join(name)).unwrap_or_default();
            if read("comm").starts_with("werift") {
                read("schedstat").split(' ').next().unwrap().parse().unwrap()
            } else {
                0
            }
        })
        .sum()
}

fn main() {
    let addresses = UdpTurnServerAddresses {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_ip: "127.0.0.1".parse().unwrap(),
        external_relay_ip: None,
    };
    let server = UdpTurnServer::start(&common::config(), addresses, None).unwrap();
    let client = UdpClient::new(server.local_address());
    client.socket.connect(server.local_address()).unwrap();
    let peer = UdpSocket::bind("127.0.0.1:0").unwrap();
    let (session, response) = client.allocate();
    client.exchange(&session.channel_bind(0x4000, peer.local_addr().unwrap()));
    peer.connect(common::relayed_address(&response)).unwrap();
    let channel = common::channel_data(0x4000, &PAYLOAD);

    println!("us of server CPU per packet     1 at a time   32 at a time");
    let directions = [
        ("client -> peer", &client.socket, &peer, &channel[..]),
        ("peer -> client", &peer, &client.socket, &PAYLOAD[..]),
    ];
    for (name, from, to, data) in directions {
        let columns = [1, 32].map(|burst| {
            let mut buffer = [0; 2048];
            let mut rounds: Vec<_> = (0..ROUNDS)
                .map(|_| {
                    let start = server_cpu_time();
                    for _ in 0..PACKETS / burst {
                        for _ in 0..burst {
                            from.send(data).unwrap();
                        }
                        for _ in 0..burst {
                            to.recv(&mut buffer).unwrap();
                        }
                    }
                    (server_cpu_time() - start) as f64 / 1000.0 / PACKETS as f64
                })
                .collect();
            rounds.sort_by(f64::total_cmp);
            rounds[ROUNDS / 2]
        });
        println!("{name:<28} {:>14.2} {:>14.2}", columns[0], columns[1]);
    }
    println!("dropped: {}", server.stats().packets_dropped);
}
