//! SCTP associations of the native library over a path that loses, repeats and
//! reorders packets.

#[path = "common/sctp.rs"]
mod common;

use common::{config, Message, Network, Path, Random, CLIENT, PORT, SERVER};
use werift::{
    Error, Library, SctpConfig, SctpOutput, SctpResetDirection, SctpSendOptions, SctpSendResult, SctpSession,
    SctpState,
};

const BINARY: u32 = 53;
const BAD_PATH: Path = Path {
    loss: 10,
    duplicate: 10,
    jitter: 20,
};

fn numbered(stream_id: u16, number: u32, len: usize) -> Message {
    let mut data = vec![number as u8; len.max(4)];
    data[..4].copy_from_slice(&number.to_be_bytes());
    Message {
        stream_id,
        ppid: BINARY,
        data,
    }
}

fn number(message: &Message) -> u32 {
    u32::from_be_bytes(message.data[..4].try_into().unwrap())
}

/// Sends from a peer and carries out what follows.
fn send(network: &mut Network, from: usize, message: &Message, options: SctpSendOptions) -> u64 {
    let now = network.now;
    let session = &mut network.peers[from].session;
    let id = session
        .send(now, message.stream_id, message.ppid, &message.data, options)
        .unwrap();
    network.carry(from);
    id
}

#[test]
fn reliable_messages_arrive_once_whatever_the_path_does() {
    // Arrange: 損失・重複・入れ替えのある経路でつながった 2 つの association
    let library = Library::load().unwrap();
    for seed in 1..=8 {
        let mut network = Network::connected(&library, BAD_PATH, seed);
        let mut random = Random::new(seed + 100);
        let mut sent = [Vec::new(), Vec::new()];

        // Act: 双方向に、順序あり（stream 0〜2）と順序なし（stream 3）を混ぜて送る
        for n in 0..120 {
            for from in [CLIENT, SERVER] {
                let stream_id = random.below(4) as u16;
                let message = numbered(stream_id, n, random.below(5000) as usize);
                let options = SctpSendOptions {
                    ordered: stream_id != 3,
                    ..Default::default()
                };
                send(&mut network, from, &message, options);
                sent[from].push(message);
            }
            network.run_for(random.below(20) as f64);
        }
        network.run_for(120_000.0);

        // Assert: すべて 1 回ずつ、内容を変えずに届く。順序ありは stream ごとに送った順
        for (from, sent) in sent.iter().enumerate() {
            let got = &network.peers[1 - from].seen.messages;
            assert_eq!(got.len(), sent.len(), "seed {seed}");
            for stream in 0..4 {
                let of = |all: &[Message]| -> Vec<Message> {
                    let mut of: Vec<_> = all.iter().filter(|m| m.stream_id == stream).cloned().collect();
                    if stream == 3 {
                        of.sort_by_key(number);
                    }
                    of
                };
                assert!(of(got) == of(sent), "seed {seed}, stream {stream}");
            }
            // Assert: 送信の結果は、1 件ずつ sent になる
            let results = &network.peers[from].seen.results;
            assert_eq!(results.len(), sent.len());
            assert!(results.iter().all(|(_, result)| *result == SctpSendResult::Sent));
            assert_eq!(network.peers[from].seen.errors, Vec::<String>::new());
        }
    }
}

#[test]
fn limits_give_messages_up_without_blocking_later_ones() {
    // Arrange: 損失の多い経路
    let library = Library::load().unwrap();
    let path = Path {
        loss: 30,
        ..Default::default()
    };
    let mut network = Network::connected(&library, path, 5);
    let unreliable = SctpSendOptions {
        max_retransmits: Some(0),
        ..Default::default()
    };
    let short_lived = SctpSendOptions {
        lifetime_ms: Some(100.0),
        ..Default::default()
    };

    // Act: 再送しないものと期限つきのものを送り、経路を直してから信頼性のあるものを送る
    for n in 0..100 {
        send(&mut network, CLIENT, &numbered(1, n, 50), unreliable);
        send(&mut network, CLIENT, &numbered(2, n, 50), short_lived);
        network.run_for(10.0);
    }
    network.path = Path::default();
    network.run_for(60_000.0);
    for stream in [1, 2] {
        send(
            &mut network,
            CLIENT,
            &numbered(stream, 1000, 50),
            Default::default(),
        );
    }
    network.run_for(10_000.0);

    // Assert: どちらも一部だけが送った順に届き、後のメッセージは止められない
    let got = &network.peers[SERVER].seen.messages;
    for stream in [1, 2] {
        let numbers: Vec<u32> = got.iter().filter(|m| m.stream_id == stream).map(number).collect();
        assert!(
            numbers.len() > 20 && numbers.len() < 100,
            "stream {stream}: {}",
            numbers.len()
        );
        assert!(numbers.windows(2).all(|pair| pair[0] < pair[1]));
        assert_eq!(numbers.last(), Some(&1000));
    }
    assert_eq!(network.peers[CLIENT].seen.results.len(), 202);
}

#[test]
fn a_message_that_expires_before_it_is_sent_is_abandoned() {
    // Arrange: 相手から応答がなく、cwnd を使い切った association
    let library = Library::load().unwrap();
    let mut network = Network::connected(&library, Path::default(), 1);
    network.path.loss = 100;
    let filler = send(&mut network, CLIENT, &numbered(1, 0, 100_000), Default::default());

    // Act: 期限つきのメッセージを待たせたまま、期限を過ぎる
    let options = SctpSendOptions {
        lifetime_ms: Some(50.0),
        ..Default::default()
    };
    let expired = send(&mut network, CLIENT, &numbered(1, 1, 10), options);
    network.run_for(100.0);

    // Assert: 期限の時刻に、送らないまま abandoned になる
    assert_eq!(
        network.peers[CLIENT].seen.results,
        [(expired, SctpSendResult::Abandoned)]
    );

    // Act: 中断する
    let now = network.now;
    network.peers[CLIENT].session.abort(now).unwrap();
    network.carry(CLIENT);

    // Assert: 待っていたものは discarded、状態は closed になり、以後の送信も discarded になる
    let late = send(&mut network, CLIENT, &numbered(1, 2, 10), Default::default());
    let seen = &network.peers[CLIENT].seen;
    assert_eq!(
        seen.results[1..],
        [
            (filler, SctpSendResult::Discarded),
            (late, SctpSendResult::Discarded)
        ]
    );
    assert_eq!(seen.states.last(), Some(&SctpState::Closed));
    assert_eq!(network.peers[CLIENT].session.next_timeout(), None);
}

#[test]
fn a_stream_reset_is_reported_on_both_sides_and_the_stream_works_again() {
    // Arrange: stream 1 と 2 を使った association
    let library = Library::load().unwrap();
    for seed in 1..=8 {
        let mut network = Network::connected(&library, BAD_PATH, seed);
        for stream in [1, 2] {
            send(
                &mut network,
                CLIENT,
                &numbered(stream, 1, 3000),
                Default::default(),
            );
        }

        // Act: stream 1 をリセットし、終わってから同じ番号で送る
        let now = network.now;
        network.peers[CLIENT].session.reset_streams(now, &[1]).unwrap();
        network.carry(CLIENT);
        network.run_for(60_000.0);
        for stream in [1, 2] {
            send(&mut network, CLIENT, &numbered(stream, 2, 10), Default::default());
        }
        network.run_for(60_000.0);

        // Assert: 両側に 1 回ずつ通知され、リセットの前後のメッセージがすべて届く
        assert_eq!(
            network.peers[CLIENT].seen.resets,
            [(1, SctpResetDirection::Outgoing)]
        );
        assert_eq!(
            network.peers[SERVER].seen.resets,
            [(1, SctpResetDirection::Incoming)]
        );
        for stream in [1, 2] {
            let got = network.peers[SERVER].seen.messages.iter();
            let numbers: Vec<u32> = got.filter(|m| m.stream_id == stream).map(number).collect();
            assert_eq!(numbers, [1, 2], "seed {seed}, stream {stream}");
        }
    }
}

#[test]
fn messages_sent_before_the_reset_completes_arrive_after_it() {
    // Arrange: stream 1 で 1 件送り終えた association
    let library = Library::load().unwrap();
    let mut network = Network::connected(&library, Path::default(), 1);
    send(&mut network, CLIENT, &numbered(1, 1, 10), Default::default());
    network.run_for(1_000.0);

    // Act: リセットを要求してパケットを取り出し、応答が届く前に同じ stream と別の stream へ送る
    let now = network.now;
    network.peers[CLIENT].session.reset_streams(now, &[1]).unwrap();
    network.carry(CLIENT);
    let short_lived = SctpSendOptions {
        lifetime_ms: Some(0.0),
        ..Default::default()
    };
    let held = send(&mut network, CLIENT, &numbered(1, 2, 3000), Default::default());
    let expired = send(&mut network, CLIENT, &numbered(1, 3, 10), short_lived);
    let other = send(&mut network, CLIENT, &numbered(2, 1, 10), Default::default());

    // Assert: 別の stream だけが送られ、リセット中の stream のものは結果がまだない
    let results = &network.peers[CLIENT].seen.results;
    assert_eq!(results.last(), Some(&(other, SctpSendResult::Sent)));
    assert!(results.iter().all(|(id, _)| *id != held));

    // Act: リセットの完了を待ち、もう 1 件送る
    network.run_for(10_000.0);
    send(&mut network, CLIENT, &numbered(1, 4, 10), Default::default());
    network.run_for(10_000.0);

    // Assert: 期限の切れたもの以外は、sent になり、送った順に届く
    let results = &network.peers[CLIENT].seen.results;
    assert!(results.contains(&(held, SctpSendResult::Sent)));
    assert!(results.contains(&(expired, SctpSendResult::Abandoned)));
    let got = network.peers[SERVER].seen.messages.iter();
    let numbers: Vec<u32> = got.filter(|m| m.stream_id == 1).map(number).collect();
    assert_eq!(numbers, [1, 2, 4]);
}

#[test]
fn a_reset_and_the_messages_after_it_survive_heavy_loss() {
    // Arrange: 直前の DATA も、リセットの要求と応答も失われる経路
    let library = Library::load().unwrap();
    let path = Path {
        loss: 30,
        duplicate: 10,
        jitter: 20,
    };
    for seed in 1..=60 {
        let mut network = Network::connected(&library, Path::default(), seed);
        network.path = path;

        // Act: 送り、リセットし、完了を待たずにまた送る。最後に経路を直す
        send(&mut network, CLIENT, &numbered(1, 1, 3000), Default::default());
        let now = network.now;
        network.peers[CLIENT].session.reset_streams(now, &[1]).unwrap();
        network.carry(CLIENT);
        for n in 2..=4 {
            send(&mut network, CLIENT, &numbered(1, n, 3000), Default::default());
        }
        network.run_for(30_000.0);
        network.path = Path::default();
        network.run_for(200_000.0);

        // Assert: リセットが完了し、すべて 1 回ずつ、送った順に届く
        assert!(network.peers[CLIENT]
            .seen
            .resets
            .contains(&(1, SctpResetDirection::Outgoing)));
        let got = network.peers[SERVER].seen.messages.iter();
        let numbers: Vec<u32> = got.map(number).collect();
        assert_eq!(numbers, [1, 2, 3, 4], "seed {seed}");
        assert_eq!(network.peers[CLIENT].seen.results.len(), 4);
    }
}

#[test]
fn a_reset_completes_with_the_answers_of_other_implementations() {
    // Arrange: 最初の番号の要求に、いつも「何もすることがない」（0）か In progress（6）を返す相手
    let library = Library::load().unwrap();
    for result in [0, 6] {
        let mut network = Network::connected(&library, Path::default(), 1);
        network.first_reset_result = Some(result);

        // Act: リセットし、完了を待たずに送る
        let now = network.now;
        network.peers[CLIENT].session.reset_streams(now, &[1]).unwrap();
        network.carry(CLIENT);
        send(&mut network, CLIENT, &numbered(1, 1, 3000), Default::default());
        network.run_for(1_000.0);

        // Assert: リセットが 1 回だけ完了し、待たせたメッセージが届く
        assert_eq!(
            network.peers[CLIENT].seen.resets,
            [(1, SctpResetDirection::Outgoing)],
            "result {result}"
        );
        assert_eq!(network.peers[SERVER].seen.messages, [numbered(1, 1, 3000)]);
    }
}

#[test]
fn an_abort_closes_the_peer() {
    // Arrange: つながった 2 つの association
    let library = Library::load().unwrap();
    let mut network = Network::connected(&library, Path::default(), 1);

    // Act: 片方を中断し、ABORT を届ける
    let now = network.now;
    network.peers[SERVER].session.abort(now).unwrap();
    network.carry(SERVER);
    network.run_for(100.0);

    // Assert: 両方が closed になり、timer は残らない
    for peer in &network.peers {
        assert_eq!(peer.seen.states.last(), Some(&SctpState::Closed));
        assert_eq!(peer.session.next_timeout(), None);
    }
}

#[test]
fn bad_input_is_refused_and_leaves_the_association_usable() {
    // Arrange: つながった 2 つの association
    let library = Library::load().unwrap();
    let mut network = Network::connected(&library, Path::default(), 1);
    let session = &mut network.peers[SERVER].session;

    // Act: 短いもの・CRC の合わないものを渡す
    for packet in [&[][..], &[0; 3], &[0; 12], &[0xff; 40]] {
        session.handle_packet(2000.0, packet).unwrap();
    }

    // Assert: 1 件ずつ error になるだけで、パケットは出ない
    for _ in 0..4 {
        let is_error = session.poll(|output| matches!(output, SctpOutput::Error { .. }));
        assert_eq!(is_error, Some(true));
    }
    assert!(session.poll(|_| ()).is_none());

    // Act / Assert: 範囲外の引数は、何も変えずに拒否する
    assert_eq!(session.start(-1.0, PORT), Err(Error::InvalidArgument));
    assert_eq!(session.start(2000.0, 0), Err(Error::InvalidArgument));
    assert_eq!(session.handle_timer(f64::NAN), Err(Error::InvalidArgument));
    let options = SctpSendOptions {
        lifetime_ms: Some(f64::NAN),
        ..Default::default()
    };
    assert_eq!(
        session.send(2000.0, 1, BINARY, &[1], options),
        Err(Error::InvalidArgument)
    );
    let small_mtu = SctpConfig {
        mtu: Some(20),
        ..config(true)
    };
    assert!(matches!(SctpSession::new(&library, &small_mtu), Err(Error::Config(m)) if m.contains("MTU")));

    // Assert: その後も送受信できる
    let message = numbered(7, 1, 100);
    network.now = 2000.0;
    send(&mut network, CLIENT, &message, Default::default());
    network.run_for(1000.0);
    assert_eq!(network.peers[SERVER].seen.messages, [message]);
}

#[test]
fn associations_share_one_library_and_leave_nothing_behind() {
    // Arrange: 1 つのライブラリに 2 組の association
    let library = Library::load().unwrap();
    let mut first = Network::connected(&library, Path::default(), 1);
    let mut second = Network::connected(&library, Path::default(), 2);

    // Act: 片方を破棄し、もう片方で送る
    send(&mut first, CLIENT, &numbered(1, 1, 10), Default::default());
    drop(first);
    send(&mut second, CLIENT, &numbered(1, 2, 10), Default::default());
    second.run_for(100.0);

    // Assert: 残した組には、自分のメッセージだけが届く
    let numbers: Vec<u32> = second.peers[SERVER].seen.messages.iter().map(number).collect();
    assert_eq!(numbers, [2]);
}

#[test]
fn an_output_stays_as_it_is_while_its_reader_uses_other_sessions() {
    // Arrange: 2 組の接続と、a の client に送信待ちのメッセージ
    let library = Library::load().unwrap();
    let mut a = Network::connected(&library, Path::default(), 1);
    let mut b = Network::connected(&library, Path::default(), 2);
    let mut random = Random::new(3);
    let now = a.now.max(b.now);

    for n in 0..200 {
        let message = numbered(0, n, 1 + random.below(3000) as usize);
        let other = numbered(1, n, 1 + random.below(3000) as usize);
        let [client, server] = &mut a.peers;
        let (sender, receiver) = (&mut client.session, &mut server.session);
        sender
            .send(
                now,
                message.stream_id,
                message.ppid,
                &message.data,
                Default::default(),
            )
            .unwrap();
        let relay = &mut b.peers[CLIENT].session;

        // Act: 出力を読んでいる間に、ほかの session を任意に使う
        while sender
            .poll(|output| {
                let before = format!("{output:?}");
                if let SctpOutput::Packet { data } = output {
                    receiver.handle_packet(now, data).unwrap();
                }
                while receiver.poll(|_| ()).is_some() {}
                relay
                    .send(now, other.stream_id, other.ppid, &other.data, Default::default())
                    .unwrap();
                while relay.poll(|_| ()).is_some() {}
                if random.below(2) == 0 {
                    relay.handle_timer(now + 10_000.0).unwrap();
                    while relay.poll(|_| ()).is_some() {}
                }
                // Assert: 借用している出力は変わらない
                assert_eq!(format!("{output:?}"), before);
            })
            .is_some()
        {}
    }
}

#[test]
fn a_closed_association_stays_closed() {
    // Arrange: 開始前に中断した client
    let library = Library::load().unwrap();
    let mut session = SctpSession::new(&library, &config(true)).unwrap();
    session.abort(1.0).unwrap();
    while session.poll(|_| ()).is_some() {}

    // Act: 開始する
    session.start(2.0, PORT).unwrap();

    // Assert: 出力も timer もない
    assert_eq!(session.poll(|output| format!("{output:?}")), None);
    assert_eq!(session.next_timeout(), None);
}
