//! Resident memory while instances and drivers start and stop, and while
//! sessions come and go. With the feature `sctp`, SCTP sessions too; the memory
//! per ended thread depends on it.

#[path = "../tests/common/mod.rs"]
mod common;

#[cfg(feature = "sctp")]
#[path = "../tests/common/sctp.rs"]
mod sctp;

use werift::{outputs, Library, Transport, TurnInput, TurnServer, TurnServerDriver};

fn rss_kib() -> usize {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let line = status.lines().find(|l| l.starts_with("VmRSS:")).unwrap();
    line.split_whitespace().nth(1).unwrap().parse().unwrap()
}

fn main() {
    // A thread of its own each time, as an application without the pool may do.
    let instances = |n: usize| {
        for _ in 0..n {
            let thread = std::thread::spawn(|| drop(Library::load().unwrap()));
            thread.join().unwrap();
        }
    };
    instances(100);
    let before = rss_kib();
    instances(1000);
    println!(
        "1000 threads with a library: {} KiB -> {} KiB, {:.1} KiB each",
        before,
        rss_kib(),
        (rss_kib() - before) as f64 / 1000.0
    );

    let config = common::config();
    let cycle = |n: usize| {
        for _ in 0..n {
            drop(TurnServerDriver::spawn(&config).unwrap());
        }
    };
    cycle(200);
    let before = rss_kib();
    cycle(1000);
    println!(
        "1000 drivers one after another started and stopped: {} KiB -> {} KiB",
        before,
        rss_kib()
    );

    let library = Library::load().unwrap();
    let sessions = |n: usize| {
        let mut out = Vec::new();
        for _ in 0..n {
            let mut server = TurnServer::new(&library, &config).unwrap();
            out.clear();
            let input = TurnInput::ClientData {
                transport: Transport::Udp,
                address: common::address("192.0.2.10", 50000),
                data: &common::first_allocate(),
            };
            server.handle(0.0, &input, &mut out).unwrap();
            assert_eq!(outputs(&out).count(), 1);
        }
    };
    sessions(2000);
    let before = rss_kib();
    sessions(20_000);
    println!(
        "20000 sessions created and dropped: {} KiB -> {} KiB",
        before,
        rss_kib()
    );

    #[cfg(feature = "sctp")]
    sctp_sessions(&library);

    let mut server = TurnServer::new(&library, &config).unwrap();
    let mut packets = |n: usize| {
        let mut out = Vec::new();
        for _ in 0..n {
            out.clear();
            let input = TurnInput::ClientData {
                transport: Transport::Udp,
                address: common::address("192.0.2.10", 50000),
                data: &common::binding_request(),
            };
            server.handle(0.0, &input, &mut out).unwrap();
        }
    };
    packets(10_000);
    let before = rss_kib();
    packets(200_000);
    println!(
        "200000 packets on one session: {} KiB -> {} KiB",
        before,
        rss_kib()
    );
}

#[cfg(feature = "sctp")]
fn sctp_sessions(library: &Library) {
    // Pairs that connect and carry a message each way: 2 sessions each.
    let associations = |n: usize| {
        for seed in 0..n as u64 {
            let mut network = sctp::Network::connected(library, sctp::Path::default(), seed);
            for from in [sctp::CLIENT, sctp::SERVER] {
                let now = network.now;
                let session = &mut network.peers[from].session;
                session.send(now, 1, 53, &[7; 3000], Default::default()).unwrap();
                network.carry(from);
            }
            network.run_for(1000.0);
            for peer in &network.peers {
                assert_eq!(peer.seen.messages.len(), 1);
            }
        }
    };
    associations(50);
    let before = rss_kib();
    associations(500);
    println!(
        "1000 SCTP sessions created and dropped, after the first 100: {} KiB -> {} KiB",
        before,
        rss_kib()
    );
}
