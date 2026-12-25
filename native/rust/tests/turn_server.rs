//! The protocol without sockets: on the calling thread and through the driver.

mod common;

use std::sync::{Arc, Barrier};
use std::thread;

use common::{Random, Session};
use werift::{
    outputs, Error, Library, Transport, TurnConfig, TurnIgnoreReason, TurnInput, TurnOutput, TurnServer,
    TurnServerDriver,
};

const CLIENT: (&str, u16) = ("192.0.2.10", 50000);
const PEER: &str = "198.51.100.20:40000";

fn from_client(data: &[u8]) -> TurnInput<'_> {
    TurnInput::ClientData {
        transport: Transport::Udp,
        address: common::address(CLIENT.0, CLIENT.1),
        data,
    }
}

/// Where the scenario hands its inputs: the core or the driver.
trait Handle {
    fn handle(&mut self, now_ms: f64, input: TurnInput<'_>) -> Vec<u8>;
}

impl Handle for TurnServer {
    fn handle(&mut self, now_ms: f64, input: TurnInput<'_>) -> Vec<u8> {
        let mut out = Vec::new();
        TurnServer::handle(self, now_ms, &input, &mut out).unwrap();
        out
    }
}

impl Handle for &TurnServerDriver {
    fn handle(&mut self, now_ms: f64, input: TurnInput<'_>) -> Vec<u8> {
        let mut batch = Vec::new();
        input.write(&mut batch);
        let mut out = Vec::new();
        self.handle_batch(now_ms, batch, &mut out).unwrap();
        out
    }
}

fn only(encoded: &[u8]) -> TurnOutput<'_> {
    let mut all = outputs(encoded).map(Result::unwrap);
    let first = all.next().expect("one output");
    assert!(all.next().is_none(), "one output only");
    first
}

fn client_data(encoded: &[u8]) -> &[u8] {
    match only(encoded) {
        TurnOutput::SendClient {
            transport: Transport::Udp,
            address,
            data,
        } if (address.ip, address.port) == CLIENT => data,
        other => panic!("unexpected output {other:?}"),
    }
}

/// Binding, Allocate (401, bindRelay, success), a permission and relaying.
fn scenario(server: &mut impl Handle) {
    // Act / Assert: STUN Binding
    let out = server.handle(1.0, from_client(&common::binding_request()));
    let response = client_data(&out);
    assert_eq!(common::message_type(response), common::BINDING | common::SUCCESS);
    assert_eq!(common::mapped_address(response).to_string(), "192.0.2.10:50000");

    // Act / Assert: 401 のあと、認証付きの Allocate で relay の bind を求められる
    let out = server.handle(2.0, from_client(&common::first_allocate()));
    let session = Session::from_challenge(client_data(&out));
    let out = server.handle(3.0, from_client(&session.allocate()));
    let TurnOutput::BindRelay {
        allocation_id,
        relay_id,
    } = only(&out)
    else {
        panic!("bindRelay expected");
    };

    // Act / Assert: relay が開いたと知らせると、relayed address が client に届く
    let bound = server.handle(
        4.0,
        TurnInput::RelayBound {
            allocation_id,
            relay_id,
            address: common::address("203.0.113.1", 49152),
        },
    );
    let response = client_data(&bound);
    assert_eq!(common::message_type(response), common::ALLOCATE | common::SUCCESS);
    assert_eq!(common::relayed_address(response).to_string(), "203.0.113.1:49152");

    // Act / Assert: permission を作ると、両方向に中継する
    let peer = PEER.parse().unwrap();
    let permission = server.handle(5.0, from_client(&session.create_permission(peer)));
    assert_eq!(
        common::message_type(client_data(&permission)),
        common::CREATE_PERMISSION | common::SUCCESS
    );
    let sent = server.handle(6.0, from_client(&common::send_indication(peer, b"to the peer")));
    assert!(matches!(
        only(&sent),
        TurnOutput::SendRelay { relay_id: id, address, data: b"to the peer" }
            if id == relay_id && address.ip == "198.51.100.20" && address.port == 40000
    ));
    let received = server.handle(
        7.0,
        TurnInput::RelayPacket {
            relay_id,
            address: common::address("198.51.100.20", 40000),
            data: b"from the peer",
        },
    );
    assert_eq!(common::indication_data(client_data(&received)), b"from the peer");
}

#[test]
fn works_on_the_calling_thread() {
    // Arrange
    let library = Library::load().unwrap();
    let mut server = TurnServer::new(&library, &common::config()).unwrap();
    // Act / Assert: 一連の操作を呼び出し側の thread で行い、各応答を確かめる
    scenario(&mut server);
    // Assert: 次の timer は permission の期限（5 ms + 300 秒）
    assert_eq!(server.next_timeout(), Some(300_005.0));
}

/// Splits a stream of ChannelData and STUN messages like a TURN client over TCP.
fn split_stream(mut stream: &[u8]) -> Vec<&[u8]> {
    let mut frames = Vec::new();
    while !stream.is_empty() {
        let length = u16::from_be_bytes([stream[2], stream[3]]) as usize;
        let header = if stream[0] & 0xc0 == 0x40 { 4 } else { 20 };
        let (frame, rest) = stream.split_at(header + length.next_multiple_of(4));
        frames.push(&frame[..header + length]);
        stream = rest;
    }
    frames
}

/// The bytes for the one TCP / TLS client.
fn stream_data(encoded: &[u8]) -> &[u8] {
    match only(encoded) {
        TurnOutput::SendClient { data, .. } => data,
        other => panic!("unexpected output {other:?}"),
    }
}

#[test]
fn relayed_data_keeps_the_frames_of_a_tcp_or_tls_stream() {
    let library = Library::load().unwrap();
    let peer = PEER.parse().unwrap();
    let mut random = Random(1);
    for transport in [Transport::Tcp, Transport::Tls] {
        // Arrange: channel を bind した stream の client
        let mut server = TurnServer::new(&library, &common::config()).unwrap();
        let from_client = |server: &mut TurnServer, data: &[u8]| {
            server.handle_output(TurnInput::ClientData {
                transport,
                address: common::address(CLIENT.0, CLIENT.1),
                data,
            })
        };
        let challenge = from_client(&mut server, &common::first_allocate());
        let session = Session::from_challenge(stream_data(&challenge));
        let bind = from_client(&mut server, &session.allocate());
        let TurnOutput::BindRelay {
            allocation_id,
            relay_id,
        } = only(&bind)
        else {
            panic!("bindRelay expected");
        };
        let address = common::address("203.0.113.1", 49152);
        server.handle_output(TurnInput::RelayBound {
            allocation_id,
            relay_id,
            address,
        });
        from_client(&mut server, &session.channel_bind(0x4000, peer));
        // Act: いろいろな長さのデータを中継し、最後に Binding の応答を返す
        let payloads: Vec<_> = (0..40).map(|len| random.bytes(len)).collect();
        let mut stream = Vec::new();
        for data in &payloads {
            let address = common::address("198.51.100.20", 40000);
            let out = server.handle_output(TurnInput::RelayPacket {
                relay_id,
                address,
                data,
            });
            stream.extend_from_slice(stream_data(&out));
        }
        stream.extend_from_slice(stream_data(&from_client(&mut server, &common::binding_request())));
        // Assert: 出力をつないだ stream から、元のデータと応答が順に読める
        let frames = split_stream(&stream);
        let (response, relayed) = frames.split_last().unwrap();
        let expected: Vec<_> = payloads
            .iter()
            .map(|data| common::channel_data(0x4000, data))
            .collect();
        assert_eq!(relayed, expected);
        assert_eq!(common::message_type(response), common::BINDING | common::SUCCESS);
    }
}

#[test]
fn an_address_may_be_written_in_any_form() {
    let library = Library::load().unwrap();
    // The address in the messages, and the forms hosts give it in.
    for (ip, forms) in [
        ("::1", &["0:0:0:0:0:0:0:1", "::1", "0000::0001", "::1%lo"] as &[_]),
        // Two runs of zeros: Rust compresses the longest.
        (
            "fd00:0:0:1::1",
            &["fd00:0:0:1::1", "fd00::1:0:0:0:1", "FD00:0:0:1:0:0:0:1"],
        ),
        ("fe80::2", &["fe80::2%eth0", "fe80:0:0:0:0:0:0:2%2"]),
        ("192.0.2.1", &["::ffff:192.0.2.1", "::ffff:c000:201", "192.0.2.1"]),
    ] {
        // Arrange: 最初の表記の client が、同じ IP の peer に permission と channel を作る
        let mut server = TurnServer::new(&library, &common::config()).unwrap();
        let mut next = forms.iter().cycle();
        let mut form = || common::address(next.next().unwrap(), 5000);
        let peer = std::net::SocketAddr::new(ip.parse().unwrap(), 5000);
        let mut from_client = |server: &mut TurnServer, data: &[u8]| {
            server.handle_output(TurnInput::ClientData {
                transport: Transport::Udp,
                address: form(),
                data,
            })
        };
        let challenge = from_client(&mut server, &common::first_allocate());
        let session = Session::from_challenge(stream_data(&challenge));
        let bind = from_client(&mut server, &session.allocate());
        let TurnOutput::BindRelay {
            allocation_id,
            relay_id,
        } = only(&bind)
        else {
            panic!("bindRelay expected");
        };
        server.handle_output(TurnInput::RelayBound {
            allocation_id,
            relay_id,
            address: common::address(ip, 49152),
        });
        from_client(&mut server, &session.channel_bind(0x4000, peer));
        for form in forms {
            // Act: peer の packet を、それぞれの表記で渡す
            let out = server.handle_output(TurnInput::RelayPacket {
                relay_id,
                address: common::address(form, 5000),
                data: b"data",
            });
            // Assert: どの表記でも client に届き、宛先は決まった表記になる
            let TurnOutput::SendClient { address, data, .. } = only(&out) else {
                panic!("{form}: {:?}", only(&out));
            };
            assert_eq!((address.ip, address.port), (ip, 5000), "{form}");
            assert_eq!(data, common::channel_data(0x4000, b"data"), "{form}");
        }
    }
    // Act / Assert: アドレスでない文字列は、引数のエラーになる
    let mut server = TurnServer::new(&library, &common::config()).unwrap();
    let input = TurnInput::ClientData {
        transport: Transport::Udp,
        address: common::address("localhost", 1),
        data: b"",
    };
    assert_eq!(
        server.handle(0.0, &input, &mut Vec::new()),
        Err(Error::InvalidArgument)
    );
}

#[test]
fn one_library_per_thread() {
    // Arrange
    let library = Library::load().unwrap();
    // Act / Assert: 同じ thread では 2 つ目を作れず、捨てれば作り直せる
    assert_eq!(Library::load().err(), Some(Error::AlreadyLoaded));
    drop(library);
    assert!(Library::load().is_ok());
}

#[test]
fn sessions_on_one_library_are_independent() {
    // Arrange: 片方だけに credential がある
    let library = Library::load().unwrap();
    let mut first = TurnServer::new(&library, &common::config()).unwrap();
    let mut second = TurnServer::new(
        &library,
        &TurnConfig {
            credentials: vec![],
            ..common::config()
        },
    )
    .unwrap();
    // Act / Assert: 2 つ目のセッションは 1 つ目の状態に影響しない
    let out = second.handle_output(from_client(&common::first_allocate()));
    let session = Session::from_challenge(client_data(&out));
    let out = second.handle_output(from_client(&session.allocate()));
    assert_eq!(
        common::message_type(client_data(&out)),
        common::ALLOCATE | common::ERROR
    );
    drop(second);
    scenario(&mut first);
}

trait HandleOutput {
    fn handle_output(&mut self, input: TurnInput<'_>) -> Vec<u8>;
}

impl HandleOutput for TurnServer {
    fn handle_output(&mut self, input: TurnInput<'_>) -> Vec<u8> {
        Handle::handle(self, 0.0, input)
    }
}

#[test]
fn threads_have_independent_instances() {
    // Arrange: 2 本の thread が同時に自分の instance を使う（abi.instance_per_thread）
    let barrier = Arc::new(Barrier::new(2));
    let threads: Vec<_> = (0..2)
        .map(|_| {
            let barrier = barrier.clone();
            thread::spawn(move || {
                let library = Library::load().unwrap();
                barrier.wait();
                // Act / Assert: 2 本の thread が同時に一連の操作を繰り返す
                for _ in 0..50 {
                    let mut server = TurnServer::new(&library, &common::config()).unwrap();
                    scenario(&mut server);
                }
            })
        })
        .collect();
    for thread in threads {
        thread.join().unwrap();
    }
}

#[test]
fn driver_serves_many_threads() {
    // Arrange
    let driver = Arc::new(TurnServerDriver::spawn(&common::config()).unwrap());
    scenario(&mut &*driver);
    // Act: 4 本の thread が、それぞれ 32 件ずつまとめて渡す
    let threads: Vec<_> = (0..4u8)
        .map(|n| {
            let driver = driver.clone();
            thread::spawn(move || {
                let ip = format!("192.0.2.{}", 100 + n);
                let mut batch = Vec::new();
                for port in 0..32 {
                    TurnInput::ClientData {
                        transport: Transport::Udp,
                        address: common::address(&ip, port),
                        data: &common::binding_request(),
                    }
                    .write(&mut batch);
                }
                for _ in 0..20 {
                    let mut out = Vec::new();
                    driver.handle_batch(8.0, batch.clone(), &mut out).unwrap();
                    // Assert: 自分の要求への応答だけが、渡した順に返る
                    let ports: Vec<_> = outputs(&out)
                        .map(|output| match output.unwrap() {
                            TurnOutput::SendClient { address, .. } if address.ip == ip => address.port,
                            other => panic!("unexpected output {other:?}"),
                        })
                        .collect();
                    assert_eq!(ports, (0..32).collect::<Vec<_>>());
                }
            })
        })
        .collect();
    for thread in threads {
        thread.join().unwrap();
    }
    assert_eq!(driver.next_timeout(), Some(300_005.0));
}

#[test]
fn invalid_input_is_an_error_and_keeps_the_session() {
    // Arrange
    let library = Library::load().unwrap();
    let mut server = TurnServer::new(&library, &common::config()).unwrap();
    let mut out = Vec::new();
    // Act / Assert: 時刻の範囲外
    let binding = common::binding_request();
    assert_eq!(
        server.handle(f64::NAN, &from_client(&binding), &mut out),
        Err(Error::InvalidArgument)
    );
    // Act / Assert: 途中で切れた batch
    let mut batch = Vec::new();
    from_client(&binding).write(&mut batch);
    batch.pop();
    assert!(matches!(
        server.handle_batch(1.0, &batch, &mut out),
        Err(Error::Decode(_))
    ));
    assert!(out.is_empty());
    // Act / Assert: 範囲外の設定
    let config = TurnConfig {
        password_algorithms: Some(vec![99]),
        ..common::config()
    };
    assert_eq!(
        TurnServer::new(&library, &config).err(),
        Some(Error::Config("unknown password algorithm 99".into()))
    );
    // Assert: セッションはそのまま使える
    scenario(&mut server);
}

#[test]
fn damaged_messages_never_trap() {
    // Arrange: 正しいメッセージの一部を壊したものと、乱数だけのもの
    let library = Library::load().unwrap();
    let mut server = TurnServer::new(&library, &common::config()).unwrap();
    let out = Handle::handle(&mut server, 0.0, from_client(&common::first_allocate()));
    let session = Session::from_challenge(client_data(&out));
    let peer = PEER.parse().unwrap();
    let samples = [
        common::binding_request(),
        common::first_allocate(),
        session.allocate(),
        session.create_permission(peer),
        session.channel_bind(0x4000, peer),
        session.deallocate(),
        common::send_indication(peer, &[7; 50]),
        common::channel_data(0x4000, &[7; 50]),
    ];
    let seed = std::env::var("WERIFT_FUZZ_SEED").map_or(1, |s| s.parse().unwrap());
    let runs = std::env::var("WERIFT_FUZZ_RUNS").map_or(20_000, |s| s.parse().unwrap());
    let mut random = Random(seed);
    let mut out = Vec::new();
    let mut errors = 0;
    for run in 0..runs {
        let mut data = samples[random.below(samples.len())].clone();
        match random.below(4) {
            0 => data.truncate(random.below(data.len() + 1)),
            1 => {
                let len = random.below(100);
                data = random.bytes(len);
            }
            _ => {
                for _ in 0..=random.below(4) {
                    let at = random.below(data.len());
                    data[at] = random.next() as u8;
                }
            }
        }
        let transport = [Transport::Udp, Transport::Tcp, Transport::Tls][random.below(3)];
        // Act: 失敗しても trap（= この thread の停止）にはならず、出力として返る
        out.clear();
        server
            .handle(
                f64::from(run),
                &TurnInput::ClientData {
                    transport,
                    address: common::address("192.0.2.10", 50000 + random.below(4) as u16),
                    data: &data,
                },
                &mut out,
            )
            .unwrap();
        // Assert: 出力はすべて復号でき、bindRelay には失敗を返しておく
        let mut failed = Vec::new();
        for output in outputs(&out) {
            match output.unwrap() {
                TurnOutput::BindRelay { allocation_id, .. } => failed.push(allocation_id.to_owned()),
                TurnOutput::Error { message } => {
                    errors += 1;
                    if errors <= 3 {
                        eprintln!("seed {seed} run {run}: {message}: {data:02x?}");
                    }
                }
                _ => {}
            }
        }
        for allocation_id in failed {
            let mut ignored = Vec::new();
            server
                .handle(
                    f64::from(run),
                    &TurnInput::RelayBindFailed {
                        allocation_id: &allocation_id,
                    },
                    &mut ignored,
                )
                .unwrap();
        }
    }
    eprintln!("{errors} protocol exception(s) in {runs} runs");
    // Assert: セッションはまだ応答する
    out.clear();
    server
        .handle(f64::from(runs), &from_client(b"x"), &mut out)
        .unwrap();
    assert_eq!(
        only(&out),
        TurnOutput::Ignored {
            reason: TurnIgnoreReason::NonStun
        }
    );
}
