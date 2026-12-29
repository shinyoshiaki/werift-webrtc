//! The life of a [`UdpTurnServer`]: stop, drop, traps and panics, also from
//! several threads and from the event handler.
//!
//! The property draws one interleaving per seed: threads that stop, drop,
//! count and inject failures, and a handler that reacts to events. Every call
//! has to return, `Stopped` arrives exactly once and last, and the port is
//! free again. Replay with `WERIFT_NATIVE_LIFECYCLE_SEED=N
//! WERIFT_NATIVE_LIFECYCLE_SEEDS=1`.

use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::atomic::Ordering;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::thread;
use std::time::{Duration, Instant};

use super::*;
use crate::testing::common::{self, UdpClient};
use crate::testing::{env, pool, within, Random, LIMIT};

const TRAP: u8 = 1;
const PANIC: u8 = 2;
/// Traps after a while, so that a `stop` can already wait for the end.
const LATE_TRAP: u8 = 3;

pub(super) fn run_fault(fault: u8) {
    match fault {
        LATE_TRAP => {
            thread::sleep(Duration::from_millis(50));
            let _ = crate::testing::trap();
        }
        TRAP => {
            let _ = crate::testing::trap();
        }
        PANIC => panic!("injected panic"),
        _ => {}
    }
}

fn addresses() -> UdpTurnServerAddresses {
    UdpTurnServerAddresses {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_ip: "127.0.0.1".parse().unwrap(),
        external_relay_ip: None,
    }
}

/// Every event until the server has dropped its handler.
fn all_events(events: &Receiver<ServerEvent>, what: &str) -> Vec<ServerEvent> {
    let deadline = Instant::now() + LIMIT;
    let mut all = Vec::new();
    loop {
        match events.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(event) => all.push(event),
            Err(RecvTimeoutError::Disconnected) => return all,
            Err(RecvTimeoutError::Timeout) => panic!("{what}: the server did not end, got {all:?}"),
        }
    }
}

fn inject(server: &UdpTurnServer, fault: u8) {
    server.shared.fault.store(fault, Ordering::Release);
    server.session.wake();
}

impl UdpTurnServer {
    /// Asks for a panic of this session.
    pub(crate) fn panic(&self) {
        inject(self, PANIC);
    }

    pub(crate) fn is_running(&self) -> bool {
        self.session.is_running()
    }
}

/// A start whose worker traps in the middle of it.
pub(crate) fn start_trapping(pool: &WorkerPool, events: EventHandler) -> Result<UdpTurnServer, Error> {
    UdpTurnServer::launch(pool, &common::config(), addresses(), Some(events), TRAP)
}

/// On a pool of its own, because most of these tests trap.
fn start(events: Option<EventHandler>) -> UdpTurnServer {
    UdpTurnServer::start_on(&pool(1, 0), &common::config(), addresses(), events).unwrap()
}

fn stopped_with(events: &[ServerEvent]) -> Vec<&Option<Error>> {
    events
        .iter()
        .filter_map(|event| match event {
            ServerEvent::Stopped { error } => Some(error),
            _ => None,
        })
        .collect()
}

#[test]
fn the_handler_may_stop_while_another_thread_waits_for_the_end() {
    // Arrange: 最後のイベントで、後始末として stop() を呼ぶ handler
    let slot = Arc::new(OnceLock::<Weak<UdpTurnServer>>::new());
    let (sender, events) = channel();
    let handler: EventHandler = Box::new({
        let slot = slot.clone();
        move |event| {
            if let Some(server) = slot.get().and_then(Weak::upgrade) {
                server.stop();
            }
            sender.send(event).unwrap();
        }
    });
    let server = Arc::new(start(Some(handler)));
    slot.set(Arc::downgrade(&server)).unwrap();
    // Act: ワーカーの外で終了を待つ側から止める
    within("stop", {
        let server = server.clone();
        move || server.stop()
    });
    // Assert: デッドロックせず、Stopped が 1 回だけ届いている
    assert_eq!(
        events.try_iter().collect::<Vec<_>>(),
        [ServerEvent::Stopped { error: None }]
    );
}

#[test]
fn a_trap_during_the_start_is_returned() {
    for _ in 0..20 {
        // Arrange
        let (sender, events) = channel();
        let handler: EventHandler = Box::new(move |event| sender.send(event).unwrap());
        // Act: 起動の途中で trap させる
        let result = within("start", move || {
            UdpTurnServer::launch(&pool(1, 0), &common::config(), addresses(), Some(handler), TRAP).map(drop)
        });
        // Assert: start はエラーを返し、handler にも理由が 1 回届く
        assert!(matches!(&result, Err(Error::Trapped(_))), "{result:?}");
        let events = all_events(&events, "trap at start");
        assert!(
            matches!(stopped_with(&events)[..], [Some(Error::Trapped(_))]),
            "{events:?}"
        );
    }
}

#[test]
fn a_trap_while_a_stop_waits_releases_it() {
    // Arrange
    let server = Arc::new(start(None));
    let address = server.local_address();
    inject(&server, LATE_TRAP);
    while server.shared.fault.load(Ordering::Acquire) != 0 {
        thread::yield_now();
    }
    // Act: trap の直前に、stop() が終了を待ち始める
    within("stop", move || server.stop());
    // Assert: 戻った時点で socket は閉じている
    std::net::UdpSocket::bind(address).unwrap();
}

#[test]
fn no_relay_is_counted_as_open_after_a_trap_or_a_panic() {
    for fault in [TRAP, PANIC] {
        // Arrange: relay を 1 つ開いておく
        let (sender, events) = channel();
        let handler: EventHandler = Box::new(move |event| sender.send(event).unwrap());
        let server = start(Some(handler));
        UdpClient::new(server.local_address()).allocate();
        assert_eq!(server.stats().open_relays, 1);
        // Act: 異常終了させる
        inject(&server, fault);
        all_events(&events, "fault");
        // Assert: socket は閉じているので 0 になる
        assert_eq!(server.stats().open_relays, 0);
    }
}

/// The rule of `NodeTurnServer` (`normalizeRelayRemoteAddress`), but for one
/// case: with a `relay_ip` that is one address, it also takes the other addresses
/// of the host for a relay. No relay sends from those, so here they stay as they are.
fn node_rule(
    from: SocketAddr,
    addresses: &UdpTurnServerAddresses,
    relay_ports: &HashSet<u16>,
    interfaces: &[IpAddr],
) -> SocketAddr {
    let advertised = addresses.advertised_ip().to_canonical();
    let bound = addresses.relay_ip.to_canonical();
    let is_local = |ip: IpAddr| ip == advertised || interfaces.contains(&ip);
    let ours = bound == from.ip() || (bound.is_unspecified() && is_local(from.ip()));
    if relay_ports.contains(&from.port()) && ours {
        SocketAddr::new(advertised, from.port())
    } else {
        from
    }
}

/// Replay with `WERIFT_NATIVE_SOURCE_SEED=N WERIFT_NATIVE_SOURCE_SEEDS=1`.
#[test]
fn only_a_relay_of_this_host_gets_the_advertised_address() {
    let first = env("WERIFT_NATIVE_SOURCE_SEED", 1);
    let seeds = env("WERIFT_NATIVE_SOURCE_SEEDS", 20_000);
    let (mut replaced, mut strangers) = (0, 0);
    for seed in first..first + seeds {
        // Arrange: 自分のアドレス、外部のアドレス、開いている relay をランダムに選ぶ
        let mut random = Random::seeded(seed);
        // Few values, so that equal ones are common.
        let mut ip = || -> IpAddr {
            let last = random.below(6) as u8;
            match random.below(3) {
                0 => Ipv4Addr::new(192, 0, 2, last).into(),
                1 => Ipv4Addr::new(192, 0, 2, last).to_ipv6_mapped().into(),
                _ => Ipv6Addr::new(0xfd00, 0, 0, 1, 0, 0, 0, last.into()).into(),
            }
        };
        let interfaces: Vec<_> = (0..3).map(|_| ip().to_canonical()).collect();
        // Received addresses are canonical (`udp.rs`).
        let (specific, external, other) = (ip(), ip(), ip().to_canonical());
        let relay_ip = match random.below(4) {
            0 => specific,
            1 => Ipv6Addr::UNSPECIFIED.into(),
            2 => Ipv4Addr::UNSPECIFIED.to_ipv6_mapped().into(),
            _ => Ipv4Addr::UNSPECIFIED.into(),
        };
        let external_relay_ip =
            (relay_ip.to_canonical().is_unspecified() || random.below(2) == 0).then_some(external);
        let addresses = UdpTurnServerAddresses {
            relay_ip,
            external_relay_ip,
            ..addresses()
        };
        let relay_ports: HashSet<u16> = (0..random.below(4))
            .map(|_| 1000 + random.below(4) as u16)
            .collect();
        let source = if random.below(2) == 0 {
            interfaces[random.below(3)]
        } else {
            other
        };
        let from = SocketAddr::new(source, 1000 + random.below(4) as u16);
        // Act: 送信元を、client から見えるアドレスに直す
        let actual = advertised_source(from, &addresses, &relay_ports, |ip| interfaces.contains(&ip));
        // Assert: Node.js の host の規則と一致する
        let what = format!("seed {seed}: {from} {addresses:?} {relay_ports:?} {interfaces:?}");
        let canonical = SocketAddr::new(actual.ip().to_canonical(), actual.port());
        assert_eq!(
            canonical,
            node_rule(from, &addresses, &relay_ports, &interfaces),
            "{what}"
        );
        // Assert: 読み替えるのは、port が開いた relay で、IP が自分のものであるときだけである
        if actual != from {
            assert!(relay_ports.contains(&from.port()), "{what}");
            assert!(
                interfaces.contains(&from.ip()) || from.ip() == relay_ip.to_canonical(),
                "{what}"
            );
            replaced += 1;
        } else if relay_ports.contains(&from.port()) && !interfaces.contains(&from.ip()) {
            strangers += 1;
        }
    }
    // Assert: 読み替える場合も、relay の port を使う外部の送信元も、十分に通っている
    if seeds >= 1000 {
        assert!(
            replaced > seeds / 50 && strangers > seeds / 50,
            "{replaced} {strangers}"
        );
    }
}

#[test]
fn a_panic_of_the_server_ends_with_stopped() {
    // Arrange
    let (sender, events) = channel();
    let handler: EventHandler = Box::new(move |event| sender.send(event).unwrap());
    let server = start(Some(handler));
    // Act: server を panic させる
    inject(&server, PANIC);
    // Assert: 理由の付いた Stopped が届き、stop() は戻る
    assert_eq!(
        all_events(&events, "panic"),
        [ServerEvent::Stopped {
            error: Some(Error::Panicked)
        }]
    );
    within("stop", move || server.stop());
}

#[test]
fn a_panic_of_the_handler_does_not_hide_later_events() {
    // Arrange: relay が開いた通知で panic する handler
    let (sender, events) = channel();
    let handler: EventHandler = Box::new(move |event| {
        sender.send(event.clone()).unwrap();
        assert!(!matches!(event, ServerEvent::RelayOpened { .. }), "handler panic");
    });
    let server = start(Some(handler));
    let client = UdpClient::new(server.local_address());
    // Act: panic の後も中継の処理を続けて、止める
    let (_, response) = client.allocate();
    server.stop();
    // Assert: 応答が返り、最後に Stopped が届く
    assert_eq!(
        common::message_type(&response),
        common::ALLOCATE | common::SUCCESS
    );
    let events = all_events(&events, "handler panic");
    assert!(matches!(events[0], ServerEvent::RelayOpened { .. }), "{events:?}");
    assert_eq!(events.last(), Some(&ServerEvent::Stopped { error: None }));
}

/// A reference to the server that the handler or a worker may drop.
type Held = Arc<Mutex<Option<Arc<UdpTurnServer>>>>;

/// Releases the lock before the caller drops the server: that stops it, and
/// its handler takes the same lock.
fn take(held: &Held) -> Option<Arc<UdpTurnServer>> {
    held.lock().unwrap().take()
}

fn interleaving(seed: u64) {
    let what =
        format!("seed {seed} (replay: WERIFT_NATIVE_LIFECYCLE_SEED={seed} WERIFT_NATIVE_LIFECYCLE_SEEDS=1)");
    let mut random = Random::seeded(seed);
    // Arrange: handler は、イベントごとに seed で決めた反応をする
    let held: Held = Arc::default();
    let (sender, events) = channel();
    let mut reactions = Random(random.next() | 1);
    let handler: EventHandler = Box::new({
        let held = held.clone();
        move |event| {
            sender.send(event).unwrap();
            let server = held.lock().unwrap().clone();
            match (server, reactions.below(6)) {
                (Some(server), 0) => server.stop(),
                (Some(server), 1) => {
                    server.stats();
                    server.network_changed();
                }
                (_, 2) => drop(take(&held)),
                (_, 3) => panic!("handler panic"),
                _ => {}
            }
        }
    });
    // Arrange: 同じワーカーに、操作しない server を置いておく
    let pool = pool(1, 0);
    let neighbors = random.below(3);
    let neighbors: Vec<_> = (0..neighbors)
        .map(|_| {
            let (sender, events) = channel();
            let handler: EventHandler = Box::new(move |event| sender.send(event).unwrap());
            let server = UdpTurnServer::start_on(&pool, &common::config(), addresses(), Some(handler));
            (server.unwrap(), events)
        })
        .collect();
    let start_fault = if random.below(8) == 0 { TRAP } else { 0 };
    let started = within(&what, move || {
        UdpTurnServer::launch(&pool, &common::config(), addresses(), Some(handler), start_fault)
    });
    let server = match started {
        Ok(server) => Arc::new(server),
        Err(error) => {
            assert!(matches!(error, Error::Trapped(_)), "{what}: {error:?}");
            assert_eq!(stopped_with(&all_events(&events, &what)).len(), 1, "{what}");
            return;
        }
    };
    let address = server.local_address();
    let client = UdpClient::new(address);
    if random.below(2) == 0 {
        // A relay, so that its events reach the handler too.
        let challenge = client.exchange(&common::first_allocate());
        client.send(&common::Session::from_challenge(&challenge).allocate());
    }
    *held.lock().unwrap() = Some(server.clone());
    // Act: 複数の thread が、ランダムな順で操作する
    let workers: Vec<_> = (0..1 + random.below(4))
        .map(|_| {
            let server = server.clone();
            let held = held.clone();
            let mut random = Random(random.next() | 1);
            let (done, finished) = channel();
            thread::spawn(move || {
                for _ in 0..random.below(6) {
                    match random.below(8) {
                        0 => server.stop(),
                        1 => server.network_changed(),
                        2 => drop(server.stats()),
                        3 => drop(take(&held)),
                        4 => inject(&server, [TRAP, PANIC, LATE_TRAP][random.below(3)]),
                        5 => client_noise(server.local_address()),
                        _ => thread::yield_now(),
                    }
                }
                drop(server);
                done.send(()).unwrap();
            });
            finished
        })
        .collect();
    drop(server);
    for finished in workers {
        finished
            .recv_timeout(LIMIT)
            .unwrap_or_else(|_| panic!("{what}: a call did not return"));
    }
    let last = take(&held);
    within(&what, move || drop(last));
    // Assert: Stopped はちょうど 1 回で最後に届き、port は空いている
    let events = all_events(&events, &what);
    assert_eq!(stopped_with(&events).len(), 1, "{what}: {events:?}");
    assert!(
        matches!(events.last(), Some(ServerEvent::Stopped { .. })),
        "{what}: {events:?}"
    );
    std::net::UdpSocket::bind(address).unwrap_or_else(|error| panic!("{what}: {error}"));
    // Assert: 同居する server は、trap で一緒に終わったのでなければ、応答を続けている
    let trapped = stopped_with(&events)
        .iter()
        .any(|error| matches!(error, Some(Error::Trapped(_))));
    for (server, events) in neighbors {
        if trapped {
            let events = all_events(&events, &what);
            assert!(
                matches!(stopped_with(&events)[..], [Some(Error::Trapped(_))]),
                "{what}: {events:?}"
            );
        } else {
            UdpClient::new(server.local_address()).exchange(&common::binding_request());
            within(&what, move || drop(server));
            assert_eq!(stopped_with(&all_events(&events, &what)), [&None], "{what}");
        }
    }
}

fn client_noise(server: SocketAddr) {
    let socket = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    // The server may be gone already.
    let _ = socket.send_to(&common::binding_request(), server);
}

#[test]
fn any_order_of_calls_ends_the_server_once() {
    let first = env("WERIFT_NATIVE_LIFECYCLE_SEED", 1);
    for seed in first..first + env("WERIFT_NATIVE_LIFECYCLE_SEEDS", 64) {
        interleaving(seed);
    }
}
