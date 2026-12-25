//! The server on real UDP sockets (loopback).

mod common;

use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use common::UdpClient;
use werift::{Error, EventHandler, ServerEvent, TurnConfig, UdpTurnServer, UdpTurnServerAddresses};

fn loopback() -> UdpTurnServerAddresses {
    UdpTurnServerAddresses {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_ip: "127.0.0.1".parse().unwrap(),
        external_relay_ip: None,
    }
}

fn collect_events() -> (EventHandler, mpsc::Receiver<ServerEvent>) {
    let (sender, receiver) = mpsc::channel();
    let handler = move |event| {
        let _ = sender.send(event);
    };
    (Box::new(handler), receiver)
}

fn next(events: &mpsc::Receiver<ServerEvent>) -> ServerEvent {
    events.recv_timeout(Duration::from_secs(5)).expect("an event")
}

#[test]
fn binding_allocate_and_relay() {
    // Arrange
    let (handler, events) = collect_events();
    let server = UdpTurnServer::start(&common::config(), loopback(), Some(handler)).unwrap();
    let client = UdpClient::new(server.local_address());
    let peer = UdpSocket::bind("127.0.0.1:0").unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let peer_address = peer.local_addr().unwrap();

    // Act / Assert: STUN Binding は client の送信元を返す
    let response = client.exchange(&common::binding_request());
    assert_eq!(
        common::mapped_address(&response),
        client.socket.local_addr().unwrap()
    );

    // Act / Assert: Allocate で relay が開く
    let (session, response) = client.allocate();
    assert_eq!(
        common::message_type(&response),
        common::ALLOCATE | common::SUCCESS
    );
    let relayed = common::relayed_address(&response);
    assert_eq!(next(&events), ServerEvent::RelayOpened { address: relayed });

    // Act / Assert: permission の前は peer からの packet を捨てる
    peer.send_to(b"denied", relayed).unwrap();
    // The relay and the server have separate sockets, so wait for this one.
    let deadline = Instant::now() + Duration::from_secs(5);
    while server.stats().packets_ignored == 0 {
        assert!(Instant::now() < deadline, "the packet was not handled");
        std::thread::sleep(Duration::from_millis(1));
    }
    let response = client.exchange(&session.create_permission(peer_address));
    assert_eq!(
        common::message_type(&response),
        common::CREATE_PERMISSION | common::SUCCESS
    );

    // Act / Assert: 両方向に中継する
    client.send(&common::send_indication(peer_address, b"to the peer"));
    let mut buffer = [0; 100];
    let (len, from) = peer.recv_from(&mut buffer).unwrap();
    assert_eq!((&buffer[..len], from), (&b"to the peer"[..], relayed));
    peer.send_to(b"from the peer", relayed).unwrap();
    assert_eq!(common::indication_data(&client.receive()), b"from the peer");

    // Act / Assert: 件数を数えている
    server.network_changed();
    let stats = server.stats();
    assert_eq!(stats.client_packets_received, 5);
    assert_eq!(stats.relay_packets_received, 2);
    assert_eq!((stats.packets_dropped, stats.packets_ignored), (0, 1));
    assert_eq!((stats.open_relays, stats.network_changes), (1, 1));

    // Act / Assert: allocation を消すと relay が閉じる
    client.exchange(&session.deallocate());
    assert_eq!(next(&events), ServerEvent::RelayClosed { address: relayed });
    assert_eq!(server.stats().open_relays, 0);

    // Act / Assert: 停止が最後のイベントになり、何度呼んでもよい
    let (_, response) = client.allocate();
    let address = common::relayed_address(&response);
    assert_eq!(next(&events), ServerEvent::RelayOpened { address });
    server.stop();
    server.stop();
    assert_eq!(next(&events), ServerEvent::Stopped { error: None });
    // Act / Assert: relay を開いたまま止めても、開いている relay は 0 になる
    assert_eq!(server.stats().open_relays, 0);
    assert!(events.recv().is_err(), "the handler is released");
}

/// `WERIFT_NATIVE_TEST_IPV6` is another address of the host to use, such as one
/// with two runs of zeros (`fd00:0:0:1::1`).
#[test]
fn an_ipv6_client_and_peer_reach_each_other() {
    // Arrange: client・server・relay・peer がすべて IPv6
    let ip = std::env::var("WERIFT_NATIVE_TEST_IPV6").unwrap_or("::1".into());
    let ip: IpAddr = ip.parse().unwrap();
    let addresses = UdpTurnServerAddresses {
        listen: (ip, 0).into(),
        relay_ip: ip,
        external_relay_ip: None,
    };
    let server = UdpTurnServer::start(&common::config(), addresses, None).unwrap();
    let client = UdpClient::on(ip, server.local_address());
    let peer = UdpSocket::bind((ip, 0)).unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let peer_address = peer.local_addr().unwrap();
    let (session, response) = client.allocate();
    let relayed = common::relayed_address(&response);
    client.exchange(&session.create_permission(peer_address));
    // Act: client から peer へ送る
    client.send(&common::send_indication(peer_address, b"to the peer"));
    // Assert: relay を送信元として届く
    let mut buffer = [0; 100];
    let (len, from) = peer.recv_from(&mut buffer).unwrap();
    assert_eq!((&buffer[..len], from), (&b"to the peer"[..], relayed));
    // Act: peer から、Data indication と channel の両方で返す
    peer.send_to(b"from the peer", relayed).unwrap();
    let indication = client.receive();
    client.exchange(&session.channel_bind(0x4000, peer_address));
    peer.send_to(b"by the channel", relayed).unwrap();
    // Assert: permission と channel に合い、client に届く
    assert_eq!(common::indication_data(&indication), b"from the peer");
    assert_eq!(common::peer_address(&indication), peer_address);
    assert_eq!(client.receive(), common::channel_data(0x4000, b"by the channel"));
    assert_eq!(server.stats().packets_ignored, 0);
}

#[test]
fn a_burst_of_many_clients_is_answered() {
    // Arrange: 1 回の受信の上限（32 件）を超える client から同時に送る
    let server = UdpTurnServer::start(&common::config(), loopback(), None).unwrap();
    let clients: Vec<_> = (0..100).map(|_| UdpClient::new(server.local_address())).collect();
    // Act: 複数の client が同時に Binding を送る
    for client in &clients {
        client.send(&common::binding_request());
    }
    // Assert: それぞれに、自分の送信元アドレスが返る
    for client in &clients {
        let mapped = common::mapped_address(&client.receive());
        assert_eq!(mapped, client.socket.local_addr().unwrap());
    }
}

#[test]
fn an_expired_allocation_closes_its_relay() {
    // Arrange: 有効期間 1 秒
    let (handler, events) = collect_events();
    let config = TurnConfig {
        allocation_lifetime: Some(1),
        ..common::config()
    };
    let server = UdpTurnServer::start(&config, loopback(), Some(handler)).unwrap();
    // Act: 確立した後は何も送らない
    let (_, response) = UdpClient::new(server.local_address()).allocate();
    let address = common::relayed_address(&response);
    // Assert: timer だけで relay が閉じる
    assert_eq!(next(&events), ServerEvent::RelayOpened { address });
    assert_eq!(next(&events), ServerEvent::RelayClosed { address });
}

#[test]
fn a_relay_that_cannot_open_is_an_error_response() {
    // Arrange: このホストにないアドレスを relay に使う
    let (handler, events) = collect_events();
    let addresses = UdpTurnServerAddresses {
        relay_ip: "192.0.2.1".parse().unwrap(),
        ..loopback()
    };
    let server = UdpTurnServer::start(&common::config(), addresses, Some(handler)).unwrap();
    // Act: relay を開けない設定で Allocate する
    let (_, response) = UdpClient::new(server.local_address()).allocate();
    // Assert: client にはエラーが返り、失敗のイベントが届く
    assert_eq!(common::message_type(&response), common::ALLOCATE | common::ERROR);
    assert!(matches!(next(&events), ServerEvent::RelayFailed { .. }));
}

#[test]
fn the_external_address_is_advertised() {
    // Arrange
    let addresses = UdpTurnServerAddresses {
        external_relay_ip: Some("203.0.113.9".parse().unwrap()),
        ..loopback()
    };
    let server = UdpTurnServer::start(&common::config(), addresses, None).unwrap();
    // Act: external relay IP を設定して Allocate する
    let (_, response) = UdpClient::new(server.local_address()).allocate();
    // Assert: client には外向きの IP が知らされる
    assert_eq!(common::relayed_address(&response).ip().to_string(), "203.0.113.9");
}

#[test]
fn an_unreachable_relay_address_is_refused() {
    for (relay_ip, external) in [
        ("0.0.0.0", None),
        ("::", None),
        ("::ffff:0.0.0.0", None),
        ("127.0.0.1", Some("0.0.0.0")),
    ] {
        // Arrange: client に知らせるアドレスが未指定アドレスになる設定
        let addresses = UdpTurnServerAddresses {
            relay_ip: relay_ip.parse().unwrap(),
            external_relay_ip: external.map(|ip| ip.parse().unwrap()),
            ..loopback()
        };
        // Act / Assert: 起動の時点で、設定のエラーになる
        assert!(
            matches!(
                UdpTurnServer::start(&common::config(), addresses, None).err(),
                Some(Error::Config(_))
            ),
            "{addresses:?}"
        );
    }
}

/// Every address of 127.0.0.0/8 reaches the host only on Linux.
#[cfg(target_os = "linux")]
#[test]
fn two_relays_of_one_server_reach_each_other_at_the_external_address() {
    // Arrange: すべての interface で待ち、送信元（127.0.0.1）と違うアドレスを client に知らせる
    let addresses = UdpTurnServerAddresses {
        relay_ip: "0.0.0.0".parse().unwrap(),
        external_relay_ip: Some("127.0.0.2".parse().unwrap()),
        ..loopback()
    };
    let server = UdpTurnServer::start(&common::config(), addresses, None).unwrap();
    let clients = [(); 2].map(|()| UdpClient::new(server.local_address()));
    let [(first, first_response), (second, second_response)] =
        [&clients[0], &clients[1]].map(UdpClient::allocate);
    let [first_relay, second_relay] =
        [&first_response, &second_response].map(|response| common::relayed_address(response));
    // Act: 互いの relayed address に permission を作り、片方から送る
    clients[0].exchange(&first.create_permission(second_relay));
    clients[1].exchange(&second.create_permission(first_relay));
    clients[0].send(&common::send_indication(second_relay, b"hello"));
    // Assert: 相手には、permission を作ったアドレスからのデータとして届く
    let indication = clients[1].receive();
    assert_eq!(common::indication_data(&indication), b"hello");
    assert_eq!(common::peer_address(&indication), first_relay);
}

/// A datagram with a made-up source, as another host would send it.
#[cfg(target_os = "linux")]
fn send_from(source: SocketAddrV4, to: SocketAddrV4, data: &[u8]) {
    let udp_len = (8 + data.len()) as u16;
    let mut packet = vec![0x45, 0];
    packet.extend_from_slice(&(20 + udp_len).to_be_bytes());
    // The kernel fills in the checksum of the IP header; UDP goes without.
    packet.extend_from_slice(&[0, 0, 0, 0, 64, libc::IPPROTO_UDP as u8, 0, 0]);
    packet.extend_from_slice(&source.ip().octets());
    packet.extend_from_slice(&to.ip().octets());
    for field in [source.port(), to.port(), udp_len, 0] {
        packet.extend_from_slice(&field.to_be_bytes());
    }
    packet.extend_from_slice(data);
    let address = libc::sockaddr_in {
        sin_family: libc::AF_INET as _,
        sin_port: 0,
        sin_addr: libc::in_addr {
            s_addr: u32::from_ne_bytes(to.ip().octets()),
        },
        sin_zero: [0; 8],
    };
    // SAFETY: the packet and the address are live and have the stated lengths.
    let sent = unsafe {
        let socket = libc::socket(libc::AF_INET, libc::SOCK_RAW, libc::IPPROTO_RAW);
        assert!(socket >= 0, "a raw socket: {}", std::io::Error::last_os_error());
        let sent = libc::sendto(
            socket,
            packet.as_ptr().cast(),
            packet.len(),
            0,
            std::ptr::from_ref(&address).cast(),
            size_of_val(&address) as _,
        );
        libc::close(socket);
        sent
    };
    assert_eq!(sent, packet.len() as isize, "{}", std::io::Error::last_os_error());
}

/// With `net.ipv4.ip_nonlocal_bind=1` any address can be bound, so a trial bind
/// would take the stranger for a relay of this server. `native/README.md` has
/// the command.
#[cfg(target_os = "linux")]
#[test]
#[ignore = "needs a raw socket and net.ipv4.ip_nonlocal_bind=1"]
fn a_stranger_at_the_port_of_a_relay_has_no_permission() {
    // Arrange: どのアドレスでも bind できるホストで、すべての interface で待つ relay
    let stranger: Ipv4Addr = "198.51.100.7".parse().unwrap();
    UdpSocket::bind((stranger, 0)).expect("net.ipv4.ip_nonlocal_bind=1");
    let addresses = UdpTurnServerAddresses {
        relay_ip: "0.0.0.0".parse().unwrap(),
        external_relay_ip: Some("203.0.113.9".parse().unwrap()),
        ..loopback()
    };
    let server = UdpTurnServer::start(&common::config(), addresses, None).unwrap();
    let client = UdpClient::new(server.local_address());
    let (session, response) = client.allocate();
    let relayed = common::relayed_address(&response);
    // Arrange: 許可するのは、この server の relay（external の IP）だけ
    client.exchange(&session.create_permission(relayed));
    let relay = SocketAddrV4::new("127.0.0.1".parse().unwrap(), relayed.port());
    // Act: relay と同じ port を使う外部のホストから送る
    send_from(SocketAddrV4::new(stranger, relayed.port()), relay, b"stranger");
    // Assert: permission がないので捨てられる
    let deadline = Instant::now() + Duration::from_secs(5);
    while server.stats().relay_packets_received == 0 {
        assert!(Instant::now() < deadline, "the packet did not reach the relay");
        std::thread::sleep(Duration::from_millis(1));
    }
    let response = client.exchange(&common::binding_request());
    assert_eq!(common::message_type(&response), common::BINDING | common::SUCCESS);
    assert_eq!(server.stats().packets_ignored, 1);
    // Act: 同じ port で、このホストのアドレスから送る
    send_from(relay, relay, b"relay");
    // Assert: 自分の relay からのデータとして届く
    let indication = client.receive();
    assert_eq!(common::indication_data(&indication), b"relay");
    assert_eq!(common::peer_address(&indication), relayed);
}

/// The relay socket is dual-stack; the client can name the peer only by its
/// IPv4-mapped address.
#[test]
fn an_ipv6_client_reaches_an_ipv4_peer() {
    for relay_ip in ["::", "0.0.0.0"] {
        // Arrange: IPv6 の client と、IPv4 の peer
        let ip: IpAddr = "::1".parse().unwrap();
        let addresses = UdpTurnServerAddresses {
            listen: (ip, 0).into(),
            relay_ip: relay_ip.parse().unwrap(),
            external_relay_ip: Some(ip),
        };
        let server = UdpTurnServer::start(&common::config(), addresses, None).unwrap();
        let client = UdpClient::on(ip, server.local_address());
        let peer = UdpSocket::bind("127.0.0.1:0").unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mapped: IpAddr = "::ffff:127.0.0.1".parse().unwrap();
        let mapped = SocketAddr::new(mapped, peer.local_addr().unwrap().port());
        let (session, response) = client.allocate();
        let relay = common::relayed_address(&response).port();
        client.exchange(&session.create_permission(mapped));
        // Act: 往復させる
        client.send(&common::send_indication(mapped, b"to the peer"));
        let mut buffer = [0; 100];
        let (len, from) = peer.recv_from(&mut buffer).unwrap();
        peer.send_to(b"from the peer", ("127.0.0.1", relay)).unwrap();
        let indication = client.receive();
        // Assert: 両方向に届き、client には自分が使った表記で知らされる
        assert_eq!((&buffer[..len], from.port()), (&b"to the peer"[..], relay));
        assert_eq!(common::indication_data(&indication), b"from the peer");
        assert_eq!(common::peer_address(&indication), mapped);
    }
}

#[test]
fn a_failed_start_reports_why() {
    // Arrange: 使用中の port と、範囲外の設定
    let used = UdpSocket::bind("127.0.0.1:0").unwrap();
    let addresses = UdpTurnServerAddresses {
        listen: used.local_addr().unwrap(),
        ..loopback()
    };
    let config = TurnConfig {
        password_algorithms: Some(vec![99]),
        ..common::config()
    };
    // Act / Assert: 使用中の port では起動に失敗する
    assert!(matches!(
        UdpTurnServer::start(&common::config(), addresses, None).err(),
        Some(Error::Io(std::io::ErrorKind::AddrInUse, _))
    ));
    assert!(matches!(
        UdpTurnServer::start(&config, loopback(), None).err(),
        Some(Error::Config(_))
    ));
}

#[test]
fn stop_from_an_event_handler_does_not_deadlock() {
    // Arrange: 最初のイベントで、server 自身の thread から停止を頼む
    let slot = std::sync::Arc::new(std::sync::Mutex::new(None::<std::sync::Arc<UdpTurnServer>>));
    let (sender, events) = mpsc::channel();
    let handler: EventHandler = Box::new({
        let slot = slot.clone();
        move |event| {
            if let Some(server) = slot.lock().unwrap().take() {
                server.stop();
            }
            let _ = sender.send(event);
        }
    });
    let server =
        std::sync::Arc::new(UdpTurnServer::start(&common::config(), loopback(), Some(handler)).unwrap());
    *slot.lock().unwrap() = Some(server.clone());
    // Act: Allocate の途中で停止する
    let client = UdpClient::new(server.local_address());
    let session = common::Session::from_challenge(&client.exchange(&common::first_allocate()));
    client.send(&session.allocate());
    // Assert: 停止のイベントまで届く
    assert!(matches!(next(&events), ServerEvent::RelayOpened { .. }));
    let last = loop {
        let event = next(&events);
        if matches!(event, ServerEvent::Stopped { .. }) {
            break event;
        }
    };
    assert_eq!(last, ServerEvent::Stopped { error: None });
}
