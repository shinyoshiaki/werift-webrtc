//! Time per SCTP packet and the throughput of two associations on one thread.
//!
//! `cargo run --release --example bench_sctp`. Both ends and the calls between
//! them are in the time; there is no DTLS and no socket. `native/tests/
//! benchSctp.mts` runs the same steps on Node.js: change both together.

use std::time::Instant;

use werift::{Library, SctpConfig, SctpOutput, SctpSession};

const ROUNDS: usize = 11;
/// Messages the sender keeps in the library at most.
const WINDOW: usize = 64;

struct Pair {
    sessions: [SctpSession; 2],
    now: f64,
    packets: usize,
    /// Sends of the first session that ended, messages at the second.
    sent: usize,
    received: usize,
}

impl Pair {
    fn connected(library: &Library) -> Self {
        let session = |client| {
            let config = SctpConfig {
                client,
                port: 5000,
                mtu: None,
            };
            SctpSession::new(library, &config).unwrap()
        };
        let mut pair = Self {
            sessions: [session(true), session(false)],
            now: 1.0,
            packets: 0,
            sent: 0,
            received: 0,
        };
        for session in pair.sessions.iter_mut().rev() {
            session.start(pair.now, 5000).unwrap();
        }
        pair.exchange();
        pair
    }

    /// Carries out every output of one side; whether there was any.
    fn carry(&mut self, from: usize) -> bool {
        let [first, second] = &mut self.sessions;
        let (from, to) = if from == 0 {
            (first, second)
        } else {
            (second, first)
        };
        let mut any = false;
        // A copy, as a datagram makes one: the output is the library's memory.
        let mut packet = Vec::with_capacity(1500);
        loop {
            packet.clear();
            let (sent, received) = (&mut self.sent, &mut self.received);
            let polled = from.poll(|output| match output {
                SctpOutput::Packet { data } => packet.extend_from_slice(data),
                SctpOutput::SendResult { .. } => *sent += 1,
                SctpOutput::Message { .. } => *received += 1,
                SctpOutput::Error { message } => panic!("{message}"),
                _ => {}
            });
            if polled.is_none() {
                return any;
            }
            any = true;
            if !packet.is_empty() {
                self.packets += 1;
                to.handle_packet(self.now, &packet).unwrap();
            }
        }
    }

    /// Until nothing is left to do now, the owed SACKs included.
    fn exchange(&mut self) {
        loop {
            let mut any = false;
            for side in [0, 1] {
                any |= self.carry(side);
            }
            for session in &mut self.sessions {
                if session.next_timeout().is_some_and(|at| at <= self.now) {
                    session.handle_timer(self.now).unwrap();
                    any = true;
                }
            }
            if !any {
                return;
            }
        }
    }

    /// Sends `count` messages; returns seconds and packets.
    fn run(&mut self, count: usize, size: usize) -> (f64, usize) {
        let data = vec![7; size];
        (self.packets, self.sent, self.received) = (0, 0, 0);
        let mut queued = 0;
        let start = Instant::now();
        while self.received < count {
            while queued < count && queued - self.sent < WINDOW {
                let session = &mut self.sessions[0];
                session.send(self.now, 1, 53, &data, Default::default()).unwrap();
                queued += 1;
            }
            self.exchange();
            self.now += 1.0;
        }
        (start.elapsed().as_secs_f64(), self.packets)
    }
}

fn median(values: &mut [f64]) -> f64 {
    values.sort_by(f64::total_cmp);
    values[values.len() / 2]
}

fn main() {
    let library = Library::load().unwrap();
    println!("SCTP, both ends on one thread   us per packet   us per message     Mbit/s");
    for (size, count) in [(100, 20_000), (1000, 10_000), (16_384, 1000)] {
        let mut pair = Pair::connected(&library);
        pair.run(count / 4, size);
        let mut seconds = Vec::new();
        let mut packets = 0;
        for _ in 0..ROUNDS {
            let (time, sent) = pair.run(count, size);
            seconds.push(time);
            packets = sent;
        }
        let time = median(&mut seconds);
        println!(
            "{:<31} {:>13.2} {:>16.2} {:>10.0}",
            format!("{size} byte messages"),
            time * 1e6 / packets as f64,
            time * 1e6 / count as f64,
            (count * size * 8) as f64 / time / 1e6,
        );
    }
}
