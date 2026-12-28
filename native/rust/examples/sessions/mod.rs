//! The load of `bench_sessions` and `bench_workers`: sessions that relay
//! packets, and what they cost. Uses only the API that starts a server or a
//! driver, so that `bench_sessions` also builds on revisions without a pool.

use std::net::UdpSocket;
use std::sync::Barrier;
use std::thread;
use std::time::Instant;

use werift::{
    outputs, Transport, TurnInput, TurnOutput, TurnServerDriver, UdpTurnServer, UdpTurnServerAddresses,
};

use crate::common::{self, Session, UdpClient};

/// Packets of one measurement, over all sessions.
const PACKETS: usize = 38_400;
const PAYLOAD: [u8; 1200] = [7; 1200];
const CHANNEL: u16 = 0x4000;
/// Threads that make the load, each in turn for its share of the sessions.
const GENERATORS: usize = 4;

/// One session under load.
trait Load: Send {
    /// Hands the session `burst` packets.
    fn send(&mut self, burst: usize);
    /// Waits for them and records the time of each since `sent`.
    fn receive(&mut self, burst: usize, sent: Instant, micros: &mut Vec<f64>);
}

/// Client to peer through a server with its own sockets.
struct Udp {
    client: UdpClient,
    peer: UdpSocket,
    channel: Vec<u8>,
    buffer: Vec<u8>,
    _server: UdpTurnServer,
}

impl Udp {
    fn new() -> Self {
        let addresses = UdpTurnServerAddresses {
            listen: "127.0.0.1:0".parse().unwrap(),
            relay_ip: "127.0.0.1".parse().unwrap(),
            external_relay_ip: None,
        };
        let server = UdpTurnServer::start(&common::config(), addresses, None).unwrap();
        let client = UdpClient::new(server.local_address());
        let peer = UdpSocket::bind("127.0.0.1:0").unwrap();
        peer.set_read_timeout(Some(std::time::Duration::from_secs(10)))
            .unwrap();
        let (session, _) = client.allocate();
        client.exchange(&session.channel_bind(CHANNEL, peer.local_addr().unwrap()));
        Self {
            client,
            peer,
            channel: common::channel_data(CHANNEL, &PAYLOAD),
            buffer: vec![0; 2048],
            _server: server,
        }
    }
}

impl Load for Udp {
    fn send(&mut self, burst: usize) {
        for _ in 0..burst {
            self.client.send(&self.channel);
        }
    }

    fn receive(&mut self, burst: usize, sent: Instant, micros: &mut Vec<f64>) {
        for _ in 0..burst {
            self.peer.recv(&mut self.buffer).unwrap();
            micros.push(sent.elapsed().as_secs_f64() * 1e6);
        }
    }
}

/// Client to peer through a driver, without sockets.
struct Driver {
    driver: TurnServerDriver,
    input: Vec<u8>,
    out: Vec<u8>,
}

impl Driver {
    fn new() -> Self {
        let driver = TurnServerDriver::spawn(&common::config()).unwrap();
        let handle = |input: TurnInput<'_>| {
            let (mut batch, mut out) = (Vec::new(), Vec::new());
            input.write(&mut batch);
            driver.handle_batch(0.0, batch, &mut out).unwrap();
            out
        };
        fn from_client(data: &[u8]) -> TurnInput<'_> {
            TurnInput::ClientData {
                transport: Transport::Udp,
                address: common::address("192.0.2.10", 50000),
                data,
            }
        }
        let challenge = handle(from_client(&common::first_allocate()));
        let Some(Ok(TurnOutput::SendClient { data, .. })) = outputs(&challenge).next() else {
            panic!("a challenge");
        };
        let session = Session::from_challenge(data);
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
        handle(from_client(
            &session.channel_bind(CHANNEL, "198.51.100.20:40000".parse().unwrap()),
        ));
        let mut input = Vec::new();
        from_client(&common::channel_data(CHANNEL, &PAYLOAD)).write(&mut input);
        Self {
            driver,
            input,
            out: Vec::new(),
        }
    }
}

impl Load for Driver {
    /// The call that hands the packets over also waits for the outputs.
    fn send(&mut self, _burst: usize) {}

    fn receive(&mut self, burst: usize, _sent: Instant, micros: &mut Vec<f64>) {
        let batch = self.input.repeat(burst);
        self.out.clear();
        let start = Instant::now();
        self.driver.handle_batch(1.0, batch, &mut self.out).unwrap();
        micros.push(start.elapsed().as_secs_f64() * 1e6);
        assert!(self.out.len() > burst * PAYLOAD.len());
    }
}

/// Number and CPU time (nanoseconds) of the threads of the crate.
fn werift_threads() -> (usize, u64) {
    let (mut count, mut nanos) = (0, 0);
    for task in std::fs::read_dir("/proc/self/task").unwrap() {
        let task = task.unwrap().path();
        let read = |name: &str| std::fs::read_to_string(task.join(name)).unwrap_or_default();
        if read("comm").starts_with("werift") {
            count += 1;
            nanos += read("schedstat").split(' ').next().unwrap().parse().unwrap_or(0);
        }
    }
    (count, nanos)
}

fn rss_kib() -> usize {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let line = status.lines().find(|l| l.starts_with("VmRSS:")).unwrap();
    line.split_whitespace().nth(1).unwrap().parse().unwrap()
}

/// Runs `rounds` over the sessions, some per thread; the times of the packets
/// (UDP) or calls (driver) and the duration.
fn load(sessions: &mut [Box<dyn Load>], rounds: usize, burst: usize) -> (Vec<f64>, f64) {
    let share = sessions.len().div_ceil(GENERATORS);
    let barrier = Barrier::new(sessions.len().div_ceil(share) + 1);
    thread::scope(|scope| {
        let threads: Vec<_> = sessions
            .chunks_mut(share)
            .map(|sessions| {
                let barrier = &barrier;
                scope.spawn(move || {
                    let mut micros = Vec::with_capacity(rounds * burst * sessions.len());
                    barrier.wait();
                    for _ in 0..rounds {
                        let mut sent = Vec::with_capacity(sessions.len());
                        for session in sessions.iter_mut() {
                            sent.push(Instant::now());
                            session.send(burst);
                        }
                        for (session, sent) in sessions.iter_mut().zip(sent) {
                            session.receive(burst, sent, &mut micros);
                        }
                    }
                    micros
                })
            })
            .collect();
        barrier.wait();
        let start = Instant::now();
        let micros = threads.into_iter().flat_map(|t| t.join().unwrap()).collect();
        (micros, start.elapsed().as_secs_f64())
    })
}

/// Measures `<udp|driver> <sessions> <burst>` of `args` and prints one line.
pub fn run(args: &[String]) {
    let [kind, sessions, burst] = args else {
        panic!("arguments: <udp|driver> <sessions> <burst>");
    };
    let (count, burst): (usize, usize) = (sessions.parse().unwrap(), burst.parse().unwrap());
    let before = rss_kib();
    let mut sessions: Vec<Box<dyn Load>> = (0..count)
        .map(|_| match kind.as_str() {
            "udp" => Box::new(Udp::new()) as Box<dyn Load>,
            "driver" => Box::new(Driver::new()),
            other => panic!("unknown kind {other}"),
        })
        .collect();
    let rounds = (PACKETS / count / burst).max(1);
    load(&mut sessions, (rounds / 10).max(1), burst);
    // After the warm-up and before the times are kept.
    let rss = rss_kib() - before;
    let (threads, cpu) = werift_threads();
    let (mut micros, seconds) = load(&mut sessions, rounds, burst);
    let cpu = werift_threads().1 - cpu;
    let packets = (rounds * count * burst) as f64;
    micros.sort_by(f64::total_cmp);
    let at = |share: f64| micros[((micros.len() - 1) as f64 * share) as usize];
    println!(
        "{kind} sessions={count} burst={burst} packets/s={:.0} p50_us={:.2} p95_us={:.2} p99_us={:.2} cpu_us/packet={:.3} rss_kib={rss} threads={threads}",
        packets / seconds,
        at(0.5),
        at(0.95),
        at(0.99),
        cpu as f64 / 1000.0 / packets,
    );
}
