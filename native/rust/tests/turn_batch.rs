//! One batch gives what its inputs give one by one: in the core and through the
//! driver, up to the first input that fails, for any split into batches. No
//! output is lost, so each `bindRelay` reaches the caller exactly once.
//!
//! Replay with `WERIFT_NATIVE_BATCH_SEED=N WERIFT_NATIVE_BATCH_SEEDS=1`.

mod common;

use common::{Random, Session};
use werift::{outputs, Error, Library, Transport, TurnInput, TurnOutput, TurnServer, TurnServerDriver};

#[derive(Clone, Copy, Debug)]
enum Op {
    Binding(u16),
    Challenge(u16),
    Allocate(u16),
    UnknownRelay,
    Garbage(u16),
    /// Bytes that are no input: the batch fails here.
    Broken,
}

/// One way to hand a batch to a server.
trait Target {
    fn batch(&mut self, inputs: Vec<u8>, out: &mut Vec<u8>) -> Result<(), Error>;
}

struct Core(TurnServer);

impl Target for Core {
    fn batch(&mut self, inputs: Vec<u8>, out: &mut Vec<u8>) -> Result<(), Error> {
        self.0.handle_batch(1.0, &inputs, out)
    }
}

impl Target for TurnServerDriver {
    fn batch(&mut self, inputs: Vec<u8>, out: &mut Vec<u8>) -> Result<(), Error> {
        self.handle_batch(1.0, inputs, out)
    }
}

/// The challenge of this server: its nonce signs the requests.
fn session(target: &mut impl Target) -> Session {
    let mut inputs = Vec::new();
    from_client(1, &common::first_allocate()).write(&mut inputs);
    let mut out = Vec::new();
    target.batch(inputs, &mut out).unwrap();
    let first = outputs(&out).next();
    match first {
        Some(Ok(TurnOutput::SendClient { data, .. })) => Session::from_challenge(data),
        other => panic!("a challenge expected, got {other:?}"),
    }
}

fn from_client(port: u16, data: &[u8]) -> TurnInput<'_> {
    TurnInput::ClientData {
        transport: Transport::Udp,
        address: common::address("192.0.2.10", port),
        data,
    }
}

fn write(op: Op, session: &Session, out: &mut Vec<u8>) {
    match op {
        Op::Binding(port) => from_client(port, &common::binding_request()).write(out),
        Op::Challenge(port) => from_client(port, &common::first_allocate()).write(out),
        Op::Allocate(port) => from_client(port, &session.allocate()).write(out),
        Op::UnknownRelay => TurnInput::RelayPacket {
            relay_id: "none",
            address: common::address("198.51.100.20", 40000),
            data: b"x",
        }
        .write(out),
        Op::Garbage(port) => from_client(port, &[9]).write(out),
        Op::Broken => out.push(0xff),
    }
}

/// An output without what differs between two servers (nonces, signatures, IDs).
fn normalize(encoded: &[u8]) -> Vec<String> {
    outputs(encoded)
        .map(|output| match output.unwrap() {
            TurnOutput::SendClient { address, data, .. } => format!(
                "send {}:{} type {:#06x}",
                address.ip,
                address.port,
                common::message_type(data)
            ),
            TurnOutput::BindRelay { .. } => "BindRelay".into(),
            other => format!("{other:?}"),
        })
        .collect()
}

/// Runs the batches and returns each one's outputs and result.
fn run(target: &mut impl Target, batches: &[Vec<Op>]) -> Vec<(Vec<String>, bool)> {
    let session = session(target);
    batches
        .iter()
        .map(|batch| {
            let mut inputs = Vec::new();
            batch.iter().for_each(|&op| write(op, &session, &mut inputs));
            let mut out = Vec::new();
            let failed = target.batch(inputs, &mut out).is_err();
            (normalize(&out), failed)
        })
        .collect()
}

/// The reference: the inputs one by one, up to the first failure of each batch.
fn one_by_one(server: &mut Core, batches: &[Vec<Op>]) -> Vec<(Vec<String>, bool)> {
    let session = session(server);
    batches
        .iter()
        .map(|batch| {
            let mut all = Vec::new();
            for &op in batch {
                let mut inputs = Vec::new();
                write(op, &session, &mut inputs);
                let mut out = Vec::new();
                let failed = server.batch(inputs, &mut out).is_err();
                all.extend(normalize(&out));
                if failed {
                    return (all, true);
                }
            }
            (all, false)
        })
        .collect()
}

fn generate(random: &mut Random) -> Vec<Vec<Op>> {
    (0..1 + random.below(5))
        .map(|_| {
            (0..random.below(8))
                .map(|_| {
                    let port = 1000 + random.below(3) as u16;
                    match random.below(12) {
                        0..=2 => Op::Binding(port),
                        3 => Op::Challenge(port),
                        4..=7 => Op::Allocate(port),
                        8 => Op::UnknownRelay,
                        9 => Op::Garbage(port),
                        _ => Op::Broken,
                    }
                })
                .collect()
        })
        .collect()
}

fn env(name: &str, default: u64) -> u64 {
    std::env::var(name).map_or(default, |value| value.parse().expect("a number"))
}

#[test]
fn a_batch_equals_its_inputs_one_by_one() {
    let library = Library::load().unwrap();
    let core = || Core(TurnServer::new(&library, &common::config()).unwrap());
    let first = env("WERIFT_NATIVE_BATCH_SEED", 1);
    for seed in first..first + env("WERIFT_NATIVE_BATCH_SEEDS", 200) {
        let what =
            format!("seed {seed} (replay: WERIFT_NATIVE_BATCH_SEED={seed} WERIFT_NATIVE_BATCH_SEEDS=1)");
        // Arrange: 有効な入力と壊れた入力を、ランダムな位置で区切った batch
        let batches = generate(&mut Random(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1));
        let expected = one_by_one(&mut core(), &batches);
        // Act: 同じ batch を、核と駆動 thread にまとめて渡す
        let in_core = run(&mut core(), &batches);
        let in_driver = run(&mut TurnServerDriver::spawn(&common::config()).unwrap(), &batches);
        // Assert: 失敗の前までの出力が一致する
        assert_eq!(in_core, expected, "{what}: core {batches:?}");
        assert_eq!(in_driver, expected, "{what}: driver {batches:?}");
        // Assert: 受け付けた Allocate の bindRelay は、client ごとに 1 回だけ届く
        let mut processed = std::collections::BTreeSet::new();
        for batch in &batches {
            for op in batch.iter().take_while(|op| !matches!(op, Op::Broken)) {
                if let Op::Allocate(port) = op {
                    processed.insert(*port);
                }
            }
        }
        let binds = expected
            .iter()
            .flat_map(|(outputs, _)| outputs)
            .filter(|output| output.starts_with("BindRelay"))
            .count();
        assert_eq!(binds, processed.len(), "{what}: {batches:?}");
    }
}
