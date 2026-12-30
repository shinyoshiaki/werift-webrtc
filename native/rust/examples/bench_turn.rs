//! Time per packet of the TURN / STUN server without sockets: on the calling
//! thread, and through the driver thread one by one and 32 at a time.
//!
//! `cargo run --release --example bench_turn`. Prints the median of the rounds.
//! With the argument `ipv6`, the client and the peer have IPv6 addresses; with
//! `calling-thread`, only the first column is measured, which takes less than
//! a second and so allows many runs (`npm run native:bench:layouts`).

#[path = "../tests/common/mod.rs"]
mod common;

use std::hint::black_box;
use std::time::Instant;

use common::Session;
use werift::{outputs, Library, Transport, TurnInput, TurnOutput, TurnServer, TurnServerDriver};

const ROUNDS: usize = 15;
const PACKETS: usize = 6400;
const BATCH: usize = 32;

fn has_argument(name: &str) -> bool {
    std::env::args().skip(1).any(|argument| argument == name)
}

/// IP addresses of the client and the peer.
fn ips() -> (&'static str, &'static str) {
    if has_argument("ipv6") {
        ("2001:db8:0:1::10", "2001:db8:0:2::20")
    } else {
        ("192.0.2.10", "198.51.100.20")
    }
}

fn from_client(data: &[u8]) -> TurnInput<'_> {
    TurnInput::ClientData {
        transport: Transport::Udp,
        address: common::address(ips().0, 50000),
        data,
    }
}

fn send_client_data(encoded: &[u8]) -> Vec<u8> {
    match outputs(encoded).next() {
        Some(Ok(TurnOutput::SendClient { data, .. })) => data.to_vec(),
        other => panic!("unexpected output {other:?}"),
    }
}

/// Allocates with a channel to the peer and returns the relay ID.
fn allocate(handle: &mut dyn FnMut(TurnInput<'_>) -> Vec<u8>) -> String {
    let session = Session::from_challenge(&send_client_data(&handle(from_client(&common::first_allocate()))));
    let out = handle(from_client(&session.allocate()));
    let Some(Ok(TurnOutput::BindRelay {
        allocation_id,
        relay_id,
    })) = outputs(&out).next()
    else {
        panic!("bindRelay expected");
    };
    handle(TurnInput::RelayBound {
        allocation_id,
        relay_id,
        address: common::address("203.0.113.1", 49152),
    });
    handle(from_client(&session.channel_bind(
        0x4000,
        (ips().1.parse::<std::net::IpAddr>().unwrap(), 40000).into(),
    )));
    relay_id.to_owned()
}

fn median(mut round: impl FnMut()) -> f64 {
    let mut micros: Vec<_> = (0..ROUNDS)
        .map(|_| {
            let start = Instant::now();
            round();
            start.elapsed().as_secs_f64() * 1e6 / PACKETS as f64
        })
        .collect();
    micros.sort_by(f64::total_cmp);
    micros[ROUNDS / 2]
}

fn main() {
    let binding = common::binding_request();
    let channel = common::channel_data(0x4000, &[7; 1200]);

    let library = Library::load().unwrap();
    let mut server = TurnServer::new(&library, &common::config()).unwrap();
    let relay_id = allocate(&mut |input| {
        let mut out = Vec::new();
        server.handle(0.0, &input, &mut out).unwrap();
        out
    });
    let driver = TurnServerDriver::spawn(&common::config()).unwrap();
    let driver_relay_id = allocate(&mut |input| {
        let mut batch = Vec::new();
        input.write(&mut batch);
        let mut out = Vec::new();
        driver.handle_batch(0.0, batch, &mut out).unwrap();
        out
    });
    fn relayed<'a>(relay_id: &'a str, data: &'a [u8]) -> TurnInput<'a> {
        TurnInput::RelayPacket {
            relay_id,
            address: common::address(ips().1, 40000),
            data,
        }
    }

    println!("us per packet          calling thread   driver, 1 each   driver, {BATCH} each");
    let cases = [
        ("Binding", from_client(&binding), from_client(&binding)),
        ("client -> peer", from_client(&channel), from_client(&channel)),
        (
            "peer -> client",
            relayed(&relay_id, &channel[4..]),
            relayed(&driver_relay_id, &channel[4..]),
        ),
    ];
    for (name, input, driver_input) in &cases {
        let mut out = Vec::new();
        let direct = median(|| {
            for _ in 0..PACKETS {
                out.clear();
                server.handle(1.0, input, &mut out).unwrap();
                black_box(&out);
            }
        });
        if has_argument("calling-thread") {
            println!("{name:<20} {direct:>16.3}");
            continue;
        }
        let mut one = Vec::new();
        driver_input.write(&mut one);
        let single = median(|| {
            for _ in 0..PACKETS {
                out.clear();
                driver.handle_batch(1.0, one.clone(), &mut out).unwrap();
                black_box(&out);
            }
        });
        let many = one.repeat(BATCH);
        let batched = median(|| {
            for _ in 0..PACKETS / BATCH {
                out.clear();
                driver.handle_batch(1.0, many.clone(), &mut out).unwrap();
                black_box(&out);
            }
        });
        println!("{name:<20} {direct:>16.2} {single:>16.2} {batched:>16.2}");
    }
}
