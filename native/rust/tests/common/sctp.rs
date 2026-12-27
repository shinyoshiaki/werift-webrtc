//! Two SCTP associations and the path between them, on a virtual clock.
#![allow(dead_code)]

use std::collections::BTreeMap;

use werift::{Library, SctpConfig, SctpOutput, SctpResetDirection, SctpSendResult, SctpSession, SctpState};

pub const PORT: u16 = 5000;

pub fn config(client: bool) -> SctpConfig {
    SctpConfig {
        client,
        port: PORT,
        mtu: None,
    }
}

/// xorshift: the path of one seed is always the same.
pub struct Random(u64);

impl Random {
    pub fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1)
    }

    pub fn below(&mut self, bound: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) % bound
    }

    fn percent(&mut self, chance: u64) -> bool {
        self.below(100) < chance
    }
}

fn crc32c(data: &[u8]) -> u32 {
    !data.iter().fold(!0u32, |crc, byte| {
        (0..8).fold(crc ^ u32::from(*byte), |crc, _| {
            (crc >> 1) ^ (0x82f6_3b78 & (crc & 1).wrapping_neg())
        })
    })
}

/// Percentages, and the largest extra delay in milliseconds (it reorders).
#[derive(Clone, Copy, Default)]
pub struct Path {
    pub loss: u64,
    pub duplicate: u64,
    pub jitter: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Message {
    pub stream_id: u16,
    pub ppid: u32,
    pub data: Vec<u8>,
}

#[derive(Default)]
pub struct Seen {
    pub states: Vec<SctpState>,
    pub messages: Vec<Message>,
    pub results: Vec<(u64, SctpSendResult)>,
    pub resets: Vec<(u16, SctpResetDirection)>,
    pub errors: Vec<String>,
    pub packets: usize,
}

pub struct Peer {
    pub session: SctpSession,
    pub seen: Seen,
}

pub const CLIENT: usize = 0;
pub const SERVER: usize = 1;

pub struct Network {
    pub now: f64,
    pub path: Path,
    /// Replaces the result of every answer to the first reset request.
    pub first_reset_result: Option<u32>,
    first_reset: Option<u32>,
    pub peers: [Peer; 2],
    random: Random,
    /// By arrival time and order: the receiver and the packet.
    flying: BTreeMap<(u64, u64), (usize, Vec<u8>)>,
    order: u64,
}

impl Network {
    pub fn new(library: &Library, path: Path, seed: u64) -> Self {
        let peer = |client| Peer {
            session: SctpSession::new(library, &config(client)).unwrap(),
            seen: Seen::default(),
        };
        Self {
            now: 1000.0,
            path,
            first_reset_result: None,
            first_reset: None,
            peers: [peer(true), peer(false)],
            random: Random::new(seed),
            flying: BTreeMap::new(),
            order: 0,
        }
    }

    pub fn connected(library: &Library, path: Path, seed: u64) -> Self {
        let mut network = Self::new(library, path, seed);
        for index in [SERVER, CLIENT] {
            network.peers[index].session.start(network.now, PORT).unwrap();
            network.carry(index);
        }
        network.run_for(60_000.0);
        for peer in &network.peers {
            assert_eq!(peer.seen.states, [SctpState::Connecting, SctpState::Connected]);
        }
        network
    }

    /// Carries out every output of a peer.
    pub fn carry(&mut self, index: usize) {
        loop {
            let Peer { session, seen } = &mut self.peers[index];
            let polled = session.poll(|output| match output {
                SctpOutput::Packet { data } => Some(data.to_vec()),
                SctpOutput::Message {
                    stream_id,
                    ppid,
                    data,
                } => {
                    seen.messages.push(Message {
                        stream_id,
                        ppid,
                        data: data.to_vec(),
                    });
                    None
                }
                SctpOutput::State { state } => {
                    seen.states.push(state);
                    None
                }
                SctpOutput::SendResult { id, result } => {
                    seen.results.push((id as u64, result));
                    None
                }
                SctpOutput::StreamReset { stream_id, direction } => {
                    seen.resets.push((stream_id, direction));
                    None
                }
                SctpOutput::Error { message } => {
                    seen.errors.push(message.to_owned());
                    None
                }
            });
            match polled {
                None => return,
                Some(None) => {}
                Some(Some(mut packet)) => {
                    seen.packets += 1;
                    self.rewrite_reset_answer(&mut packet);
                    self.throw(1 - index, packet);
                }
            }
        }
    }

    /// A RE-CONFIG with a Re-configuration Response has a packet of its own.
    fn rewrite_reset_answer(&mut self, packet: &mut [u8]) {
        let Some(result) = self.first_reset_result else {
            return;
        };
        if packet[12] != 130 || packet[16..18] != [0, 16] {
            return;
        }
        let number = u32::from_be_bytes(packet[20..24].try_into().unwrap());
        if *self.first_reset.get_or_insert(number) == number {
            packet[24..28].copy_from_slice(&result.to_be_bytes());
            packet[8..12].fill(0);
            let checksum = crc32c(packet);
            packet[8..12].copy_from_slice(&checksum.to_le_bytes());
        }
    }

    fn throw(&mut self, to: usize, packet: Vec<u8>) {
        if self.random.percent(self.path.loss) {
            return;
        }
        let copies = if self.random.percent(self.path.duplicate) {
            2
        } else {
            1
        };
        for _ in 0..copies {
            let at = self.now as u64 + 5 + self.random.below(self.path.jitter + 1);
            self.order += 1;
            self.flying.insert((at, self.order), (to, packet.clone()));
        }
    }

    /// Runs packets and timers for `ms`.
    pub fn run_for(&mut self, ms: f64) {
        let until = self.now + ms;
        loop {
            let arrival = self.flying.keys().next().map(|(at, _)| *at as f64);
            let timer = self
                .peers
                .iter()
                .filter_map(|peer| peer.session.next_timeout())
                .reduce(f64::min);
            let Some(at) = [arrival, timer].into_iter().flatten().reduce(f64::min) else {
                break;
            };
            if at > until {
                break;
            }
            self.now = self.now.max(at);
            // The packets that are already there go before the SACK they share.
            while let Some(entry) = self.flying.first_entry().filter(|e| e.key().0 as f64 <= self.now) {
                let (to, packet) = entry.remove();
                self.peers[to].session.handle_packet(self.now, &packet).unwrap();
                self.carry(to);
            }
            for index in [CLIENT, SERVER] {
                let peer = &mut self.peers[index];
                if peer.session.next_timeout().is_some_and(|at| at <= self.now) {
                    peer.session.handle_timer(self.now).unwrap();
                    self.carry(index);
                }
            }
        }
        self.now = until;
    }
}
