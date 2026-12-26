//! Sessions of several kinds on one worker: what ends one of them, and that
//! the others neither notice nor wait.

use std::net::{SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};

use super::*;
use crate::testing::common::{self, UdpClient};
use crate::testing::{config, driver, pool, within, LIMIT};
use crate::{
    EventHandler, ServerEvent, SrtpError, SrtpMasterKey, SrtpOperation, SrtpProfile, SrtpSession, TurnConfig,
    TurnServerDriver, UdpTurnServer, UdpTurnServerAddresses, WorkerPool, SRTP_MAX_OVERHEAD,
};

mod neighbors;

const CHANNEL: u16 = 0x4000;

fn loopback() -> UdpTurnServerAddresses {
    UdpTurnServerAddresses {
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_ip: "127.0.0.1".parse().unwrap(),
        external_relay_ip: None,
    }
}

/// A server with a client that has a channel to a peer.
struct Relaying {
    server: Arc<UdpTurnServer>,
    client: UdpClient,
    peer: UdpSocket,
    relayed: SocketAddr,
    events: Receiver<ServerEvent>,
}

impl Relaying {
    fn new(pool: &WorkerPool) -> Self {
        Self::with(pool, &config())
    }

    fn with(pool: &WorkerPool, config: &TurnConfig<'_>) -> Self {
        let (sender, events) = channel();
        let handler: EventHandler = Box::new(move |event| drop(sender.send(event)));
        let server = UdpTurnServer::start_on(pool, config, loopback(), Some(handler)).unwrap();
        let client = UdpClient::new(server.local_address());
        let peer = UdpSocket::bind("127.0.0.1:0").unwrap();
        peer.set_read_timeout(Some(LIMIT)).unwrap();
        let (session, response) = client.allocate();
        client.exchange(&session.channel_bind(CHANNEL, peer.local_addr().unwrap()));
        let relayed = common::relayed_address(&response);
        assert_eq!(events.recv(), Ok(ServerEvent::RelayOpened { address: relayed }));
        Self {
            server: Arc::new(server),
            client,
            peer,
            relayed,
            events,
        }
    }

    /// Several packets each way, in order.
    fn relay(&self) {
        let mut buffer = [0; 100];
        for n in 0..10u8 {
            self.client.send(&common::channel_data(CHANNEL, &[n; 9]));
        }
        for n in 0..10u8 {
            let (len, from) = self.peer.recv_from(&mut buffer).unwrap();
            assert_eq!((&buffer[..len], from), (&[n; 9][..], self.relayed));
        }
        for n in 0..10u8 {
            self.peer.send_to(&[n; 9], self.relayed).unwrap();
        }
        for n in 0..10u8 {
            assert_eq!(self.client.receive(), common::channel_data(CHANNEL, &[n; 9]));
        }
    }

    /// The events until the server has dropped its handler.
    fn last_events(&self) -> Vec<ServerEvent> {
        let mut all = vec![];
        loop {
            match self.events.recv_timeout(LIMIT) {
                Ok(event) => all.push(event),
                Err(RecvTimeoutError::Disconnected) => return all,
                Err(RecvTimeoutError::Timeout) => panic!("the server did not end: {all:?}"),
            }
        }
    }

    fn assert_ports_free(&self) {
        for address in [self.server.local_address(), self.relayed] {
            UdpSocket::bind(address).unwrap_or_else(|error| panic!("{address}: {error}"));
        }
    }
}

fn is_trapped(error: &Error) -> bool {
    matches!(error, Error::Trapped(_))
}

fn timer(driver: &TurnServerDriver) -> Result<(), Error> {
    driver.handle_timer(0.0, &mut Vec::new())
}

#[test]
fn the_end_of_one_session_does_not_reach_the_others() {
    // Arrange: 1 本のワーカーに、server を 4 つと driver を 2 つ置く
    let pool = pool(1, 0);
    let staying = Relaying::new(&pool);
    let (stopped, panicked) = (Relaying::new(&pool), Relaying::new(&pool));
    let short = TurnConfig {
        allocation_lifetime: Some(1),
        ..config()
    };
    let expiring = Relaying::with(&pool, &short);
    let (staying_driver, panicking_driver) = (driver(&pool), driver(&pool));
    staying.relay();
    assert_eq!((pool.stats().created, pool.stats().sessions), (1, 6));

    // Act: 停止する
    stopped.server.stop();
    // Assert: 戻った時点で、最後のイベントが届き、socket が閉じている
    let events: Vec<_> = stopped.events.try_iter().collect();
    assert_eq!(events, [ServerEvent::Stopped { error: None }]);
    stopped.assert_ports_free();
    assert_eq!(pool.stats().sessions, 5);
    staying.relay();

    // Act: server と driver を 1 つずつ panic させる
    panicked.server.panic();
    panicking_driver.panic();
    // Assert: そのセッションだけが、理由の付いたイベントで終わる
    assert_eq!(
        panicked.last_events(),
        [ServerEvent::Stopped {
            error: Some(Error::Panicked)
        }]
    );
    panicked.assert_ports_free();
    staying.relay();
    assert_eq!(timer(&staying_driver), Ok(()));

    // Assert: 残りの server では、timer だけで allocation が期限切れになる
    assert_eq!(
        expiring.events.recv_timeout(LIMIT),
        Ok(ServerEvent::RelayClosed {
            address: expiring.relayed
        })
    );
    // Assert: 統計は自分の分だけで、relay は開いたままである
    let stats = staying.server.stats();
    assert_eq!(
        (stats.client_packets_received, stats.relay_packets_received),
        (33, 30)
    );
    assert_eq!((stats.packets_sent, stats.packets_dropped), (63, 0));
    assert_eq!((stats.packets_ignored, stats.open_relays), (0, 1));
    assert_eq!(staying.events.try_recv().ok(), None);
    assert_eq!((pool.stats().live, pool.stats().sessions), (1, 3));
}

#[test]
fn a_trap_ends_every_session_of_the_worker_and_no_other() {
    // Arrange: ワーカー 2 本に交互に入る。0 番に server 2 つと driver、1 番に server と driver 2 つ
    let pool = pool(2, 0);
    let first = Relaying::new(&pool);
    let other = Relaying::new(&pool);
    let second = Relaying::new(&pool);
    let other_driver = driver(&pool);
    let lost_driver = Arc::new(driver(&pool));
    let another_driver = driver(&pool);
    assert_eq!((lost_driver.worker(), another_driver.worker()), (0, 1));
    // Arrange: ワーカーを塞ぎ、停止・batch・開始を待たせておく
    let held = lost_driver.hold_and_trap();
    let stopping = thread::spawn({
        let server = second.server.clone();
        move || server.stop()
    });
    let calling = thread::spawn({
        let driver = lost_driver.clone();
        move || timer(&driver)
    });
    let starting = thread::spawn({
        let pool = pool.clone();
        // Both workers have three sessions, so this one goes to number 0.
        move || UdpTurnServer::start_on(&pool, &config(), loopback(), None).map(drop)
    });
    let deadline = Instant::now() + LIMIT;
    // Until the start has reached the worker: before that it would move on.
    while lost_driver.sessions_of_worker() < 4 {
        assert!(Instant::now() < deadline, "{:?}", pool.stats());
        thread::yield_now();
    }
    // Act: 待たせたまま trap させる
    drop(held);
    // Assert: 待っていた呼び出しがすべて戻り、開始と batch には理由が付く
    within("stop", move || stopping.join().unwrap());
    let called = within("handle_timer", move || calling.join().unwrap());
    let started = within("start", move || starting.join().unwrap());
    assert!(called.as_ref().err().is_some_and(is_trapped), "{called:?}");
    assert!(started.as_ref().err().is_some_and(is_trapped), "{started:?}");
    // Assert: どの server にも Stopped が 1 回ずつ届き、socket が閉じている
    for lost in [&first, &second] {
        let events = lost.last_events();
        assert!(
            matches!(&events[..], [ServerEvent::Stopped { error: Some(error) }] if is_trapped(error)),
            "{events:?}"
        );
    }
    first.assert_ports_free();
    second.assert_ports_free();
    assert!(timer(&lost_driver).as_ref().err().is_some_and(is_trapped));
    assert_eq!(first.server.stats().open_relays, 0);
    // Assert: 別のワーカーは中継を続ける
    other.relay();
    assert_eq!(timer(&other_driver), Ok(()));
    let stats = pool.stats();
    assert_eq!((stats.live, stats.quarantined, stats.sessions), (1, 1, 3));
    // Act / Assert: 失われた server の停止と破棄も戻る
    within("the drop", move || {
        first.server.stop();
        drop((first, second, lost_driver));
    });
}

#[test]
fn a_panic_of_the_loop_ends_the_worker_like_a_trap() {
    // Arrange
    let pool = pool(1, 1);
    let lost = Relaying::new(&pool);
    let lost_driver = driver(&pool);
    // Act: セッションの外で panic させる
    lost_driver.panic_loop();
    // Assert: 全セッションが理由付きで終わり、socket が閉じる
    assert_eq!(
        lost.last_events(),
        [ServerEvent::Stopped {
            error: Some(Error::Panicked)
        }]
    );
    lost.assert_ports_free();
    assert_eq!(timer(&lost_driver), Err(Error::Panicked));
    // Assert: 新しいワーカーで再開できる
    Relaying::new(&pool).relay();
    let stats = pool.stats();
    assert_eq!((stats.live, stats.quarantined, stats.created), (1, 1, 2));
}

#[test]
fn a_handler_may_stop_any_session_but_start_none() {
    // Arrange: 同じワーカーに、止められる server と driver、使われる driver を置く
    let pool = pool(1, 0);
    let neighbor = Relaying::new(&pool);
    let (dropped, used) = (driver(&pool), driver(&pool));
    let (sender, results) = channel();
    let mut once = Some((dropped, neighbor.server.clone()));
    let handler: EventHandler = Box::new({
        let pool = pool.clone();
        move |event| {
            let Some((dropped, neighbor)) = once.take() else {
                return;
            };
            assert!(matches!(event, ServerEvent::RelayOpened { .. }));
            // Act: handler の中で、隣を止めて捨て、開始と batch も試みる
            neighbor.stop();
            drop((dropped, neighbor));
            let started = UdpTurnServer::start_on(&pool, &config(), loopback(), None).err();
            let spawned = TurnServerDriver::spawn_on(&pool, &config()).err();
            let handled = used.handle_batch(0.0, vec![], &mut Vec::new()).err();
            sender.send([started, spawned, handled]).unwrap();
        }
    });
    let server = UdpTurnServer::start_on(&pool, &config(), loopback(), Some(handler)).unwrap();
    let (_, response) = UdpClient::new(server.local_address()).allocate();
    // Assert: handler は固まらず、開始と batch はエラーになる
    let refused = Some(Error::OnWorkerThread);
    assert_eq!(
        results.recv_timeout(LIMIT).unwrap(),
        [refused.clone(), refused.clone(), refused]
    );
    assert_eq!(
        common::message_type(&response),
        common::ALLOCATE | common::SUCCESS
    );
    // Assert: 頼んだ停止は、handler が戻った後に行われる
    assert_eq!(neighbor.last_events(), [ServerEvent::Stopped { error: None }]);
    neighbor.assert_ports_free();
    server.stop();
    // Assert: handler が持っていた driver も、handler と一緒に終わる
    let deadline = Instant::now() + LIMIT;
    while pool.stats().sessions > 0 {
        assert!(Instant::now() < deadline, "{:?}", pool.stats());
        thread::yield_now();
    }
}

#[test]
fn a_flood_keeps_no_neighbor_waiting() {
    // Arrange: 大量の UDP を受ける server、巨大な batch の driver、期限の短い server を同居させる
    let pool = pool(1, 0);
    let flooded = UdpTurnServer::start_on(&pool, &config(), loopback(), None).unwrap();
    let busy = driver(&pool);
    let served = Relaying::new(&pool);
    let short = TurnConfig {
        allocation_lifetime: Some(1),
        ..config()
    };
    let expiring = Relaying::with(&pool, &short);
    let mut one = Vec::new();
    let input = crate::TurnInput::ClientData {
        transport: crate::Transport::Udp,
        address: common::address("192.0.2.10", 50000),
        data: &common::binding_request(),
    };
    input.write(&mut one);
    let huge = one.repeat(100_000);
    let (done, batches) = (AtomicBool::new(false), AtomicUsize::new(0));
    thread::scope(|scope| {
        for _ in 0..2 {
            scope.spawn(|| {
                let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
                while !done.load(Ordering::Relaxed) {
                    let _ = socket.send_to(&common::binding_request(), flooded.local_address());
                }
            });
            // Two callers, so that the driver always has work.
            scope.spawn(|| {
                while !done.load(Ordering::Relaxed) {
                    busy.handle_batch(0.0, huge.clone(), &mut Vec::new()).unwrap();
                    batches.fetch_add(1, Ordering::Relaxed);
                }
            });
        }
        let stop = OnDrop(|| done.store(true, Ordering::Relaxed));
        // Act: 負荷の中で、応答を続けて求める
        while batches.load(Ordering::Relaxed) == 0 {
            thread::yield_now();
        }
        let before = batches.load(Ordering::Relaxed);
        served.relay();
        let during = batches.load(Ordering::Relaxed) - before;
        // Assert: 1 つの batch が終わるのを待たずに、中継が往復する
        assert!(during <= 1, "{during} batches went first");
        // Assert: timer も進み、期限切れの relay が閉じる
        assert_eq!(
            expiring.events.recv_timeout(LIMIT),
            Ok(ServerEvent::RelayClosed {
                address: expiring.relayed
            })
        );
        drop(stop);
    });
    assert!(flooded.stats().client_packets_received > 0);
}

/// Runs also when an assertion fails, so that the scope does not wait forever.
struct OnDrop<F: Fn()>(F);

impl<F: Fn()> Drop for OnDrop<F> {
    fn drop(&mut self) {
        (self.0)();
    }
}

/// Media on a worker: a session of another kind than the TURN servers.
struct SrtpVectors {
    library: Library,
    session: Option<SrtpSession>,
    lines: std::str::Lines<'static>,
    checked: Arc<AtomicUsize>,
    done: std::sync::mpsc::Sender<()>,
}

struct NoHooks;

impl Hooks for NoHooks {}

fn hex(text: &str) -> Vec<u8> {
    let digits = text.trim_matches('-').as_bytes().chunks(2);
    digits
        .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

impl SrtpVectors {
    fn check(&mut self, line: &str) {
        let fields: Vec<_> = line.split(' ').collect();
        if fields[0] == "session" {
            let profile = match fields[1] {
                "1" => SrtpProfile::Aes128CmHmacSha1_80,
                _ => SrtpProfile::AeadAes128Gcm,
            };
            let keys: Vec<_> = fields[2..].iter().map(|text| hex(text)).collect();
            let master = |at: usize| SrtpMasterKey {
                key: &keys[at],
                salt: &keys[at + 1],
            };
            let session = SrtpSession::new(&self.library, profile, master(0), master(2));
            self.session = Some(session.unwrap());
            return;
        }
        let operation = match fields[0] {
            "protect_rtp" => SrtpOperation::ProtectRtp,
            "unprotect_rtp" => SrtpOperation::UnprotectRtp,
            "protect_rtcp" => SrtpOperation::ProtectRtcp,
            "unprotect_rtcp" => SrtpOperation::UnprotectRtcp,
            other => panic!("unknown operation {other}"),
        };
        let mut buffer = hex(fields[1]);
        let len = buffer.len();
        buffer.resize(len + SRTP_MAX_OVERHEAD, 0);
        let result = self
            .session
            .as_mut()
            .unwrap()
            .process(operation, &mut buffer, len);
        let expected = match fields[2] {
            "failed" => Err(SrtpError::Failed),
            "replayed" => Err(SrtpError::Replayed),
            bytes => Ok(hex(bytes)),
        };
        assert_eq!(result.map(|len| buffer[..len].to_vec()), expected, "{line}");
        self.checked.fetch_add(1, Ordering::Relaxed);
    }
}

impl Session for SrtpVectors {
    /// One vector per turn, so that the sessions alternate.
    fn turn(&mut self, _io: &mut Io<'_>) -> Result<bool, Error> {
        match self.lines.next() {
            Some(line) if line.starts_with('#') => Ok(true),
            Some(line) => {
                self.check(line);
                Ok(true)
            }
            None => {
                self.done.send(()).unwrap();
                Ok(false)
            }
        }
    }
}

#[test]
fn an_srtp_session_shares_a_worker_with_turn_servers() {
    // Arrange: 1 本のワーカーに、TURN server と、記録済みの vector を処理する SRTP のセッションを置く
    let pool = pool(1, 0);
    let turn = Relaying::new(&pool);
    let checked = Arc::new(AtomicUsize::new(0));
    let (done, finished) = channel();
    let session = pool.start(Arc::new(NoHooks), {
        let checked = checked.clone();
        Box::new(move |library, _io| {
            Ok(Box::new(SrtpVectors {
                library: library.clone(),
                session: None,
                lines: include_str!("../../../smoke/srtp_vectors.txt").lines(),
                checked,
                done,
            }))
        })
    });
    let session = session.unwrap();
    assert_eq!(pool.stats().created, 1);
    // Act: 中継と交互に、全件を処理する
    session.wake();
    turn.relay();
    // Assert: すべての vector が、Node.js の結果とバイト単位で一致する
    finished.recv_timeout(LIMIT).unwrap();
    assert!(checked.load(Ordering::Relaxed) > 200, "{checked:?}");
    // Act / Assert: SRTP のセッションを終えても、TURN の中継は続く
    session.stop();
    turn.relay();
    assert_eq!(pool.stats().sessions, 1);
}
