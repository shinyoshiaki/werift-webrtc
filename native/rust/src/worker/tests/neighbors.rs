//! What one session, or the code of the application that runs with it, does to
//! the others on its worker.
//!
//! The property draws one sequence of operations per seed on a pool of one
//! worker: after each of them a bystander answers, and only a trap or a panic of
//! the loop loses a worker. Replay with `WERIFT_NATIVE_NEIGHBOR_SEED=N
//! WERIFT_NATIVE_NEIGHBOR_SEEDS=1`. A trapped thread keeps its descriptors, so
//! one process takes about 60 seeds under the usual limit of 1024: search more
//! with several first seeds.

use std::panic::panic_any;

use super::*;
use crate::server::tests::start_trapping;
use crate::testing::{env, Random};

/// A value of the application that panics when it is dropped.
struct Bomb;

impl Drop for Bomb {
    fn drop(&mut self) {
        if !thread::panicking() {
            panic!("injected panic of a drop");
        }
    }
}

/// Refused on the worker, after the start has reached it.
fn refused_config() -> TurnConfig<'static> {
    TurnConfig {
        password_algorithms: Some(vec![99]),
        ..config()
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Misbehaviour {
    None,
    Panics,
    /// With a payload that panics again when it is dropped.
    PanicsWithBomb,
    BombInDrop,
}

impl Misbehaviour {
    const ALL: [Self; 4] = [Self::None, Self::Panics, Self::PanicsWithBomb, Self::BombInDrop];
}

/// A handler that reports each event and then misbehaves. It stops `victim`
/// at its first event.
fn handler(
    misbehaviour: Misbehaviour,
    mut victim: Option<Arc<UdpTurnServer>>,
) -> (EventHandler, Receiver<ServerEvent>) {
    let (sender, events) = channel();
    let bomb = (misbehaviour == Misbehaviour::BombInDrop).then(|| Bomb);
    let handler: EventHandler = Box::new(move |event| {
        let _ = &bomb;
        sender.send(event).unwrap();
        if let Some(victim) = victim.take() {
            victim.stop();
        }
        match misbehaviour {
            Misbehaviour::Panics => panic!("injected panic of a handler"),
            Misbehaviour::PanicsWithBomb => panic_any(Bomb),
            Misbehaviour::None | Misbehaviour::BombInDrop => {}
        }
    });
    (handler, events)
}

#[test]
fn a_failed_start_runs_no_code_of_the_application_on_the_worker() {
    // Arrange: 1 本しかないワーカーに、中継中の server を置く
    let pool = pool(1, 0);
    let neighbor = Relaying::new(&pool);
    // The drop raced with the caller, so one round would not tell.
    for _ in 0..200 {
        let (handler, _events) = handler(Misbehaviour::BombInDrop, None);
        // Act: 破棄で panic する handler を持つ開始を失敗させる
        let result = catch_unwind(AssertUnwindSafe(|| {
            UdpTurnServer::start_on(&pool, &refused_config(), loopback(), Some(handler)).map(drop)
        }));
        // Assert: handler は呼び出した側の thread で破棄される
        assert!(result.is_err(), "{result:?}");
    }
    // Assert: ワーカーは失われず、隣は中継を続ける
    neighbor.relay();
    let stats = pool.stats();
    assert_eq!((stats.live, stats.quarantined, stats.sessions), (1, 0, 1));
}

/// A session that only counts that it started.
struct Idle;

impl Session for Idle {
    fn turn(&mut self, _io: &mut Io<'_>) -> Result<bool, Error> {
        Ok(false)
    }
}

/// Always has work, and reports at each turn how many starts have run.
struct Ticker {
    started: Arc<AtomicUsize>,
    seen: std::sync::mpsc::Sender<usize>,
    last: usize,
}

impl Session for Ticker {
    fn turn(&mut self, _io: &mut Io<'_>) -> Result<bool, Error> {
        let started = self.started.load(Ordering::Relaxed);
        let _ = self.seen.send(started);
        Ok(started < self.last)
    }
}

#[test]
fn commands_that_pile_up_leave_the_sessions_their_turns() {
    const STARTS: usize = 100;
    // Without the ticker nothing but the commands themselves keeps the worker going.
    for ticking in [true, false] {
        // Arrange: ワーカーを塞ぎ、ticker の番と多数の開始を待たせる
        let pool = pool(1, 0);
        let held = Arc::new(driver(&pool));
        let started = Arc::new(AtomicUsize::new(0));
        let (seen, turns) = channel();
        let ticker = ticking.then(|| {
            let ticker = Ticker {
                started: started.clone(),
                seen,
                last: STARTS,
            };
            let start: Start = Box::new(move |_, _| Ok(Box::new(ticker)));
            pool.start(Arc::new(NoHooks), start).unwrap()
        });
        let release = held.hold();
        if let Some(ticker) = &ticker {
            ticker.wake();
        }
        let threads: Vec<_> = (0..STARTS)
            .map(|_| {
                let (pool, started) = (pool.clone(), started.clone());
                thread::spawn(move || {
                    let start: Start = Box::new(move |_, _| {
                        started.fetch_add(1, Ordering::Relaxed);
                        Ok(Box::new(Idle))
                    });
                    pool.start(Arc::new(NoHooks), start).unwrap()
                })
            })
            .collect();
        let deadline = Instant::now() + LIMIT;
        while held.sessions_of_worker() < 1 + usize::from(ticking) + STARTS {
            assert!(Instant::now() < deadline, "{:?}", pool.stats());
            thread::yield_now();
        }
        // Act: ワーカーを動かす
        drop(release);
        // Assert: 追加の wake がなくても、待っていた開始がすべて終わる
        let handles = within("the starts", move || {
            let handles = threads.into_iter().map(|thread| thread.join().unwrap());
            handles.collect::<Vec<_>>()
        });
        // Assert: 番と番の間に処理する命令は、上限までである
        if ticking {
            let mut before = 0;
            while before < STARTS {
                let now = turns.recv_timeout(LIMIT).unwrap();
                assert!(now - before <= COMMANDS_PER_ROUND, "{before} -> {now}");
                before = now;
            }
        }
        for handle in handles {
            handle.stop();
        }
    }
}

struct Server {
    server: Arc<UdpTurnServer>,
    events: Receiver<ServerEvent>,
    relayed: Option<SocketAddr>,
}

impl Server {
    fn start(pool: &WorkerPool, misbehaviour: Misbehaviour, victim: Option<Arc<UdpTurnServer>>) -> Self {
        let (handler, events) = handler(misbehaviour, victim);
        let server = UdpTurnServer::start_on(pool, &config(), loopback(), Some(handler)).unwrap();
        Self {
            server: Arc::new(server),
            events,
            relayed: None,
        }
    }
}

/// Every operation has to be drawn at least once over the default seeds.
const OPERATIONS: usize = 9;

/// The worker answers. A start cannot tell: it would move to a new worker.
fn assert_answers(server: &Server, what: &str) {
    let client = UdpClient::new(server.server.local_address());
    let response = client.exchange(&common::binding_request());
    assert_eq!(
        common::message_type(&response),
        common::BINDING | common::SUCCESS,
        "{what}"
    );
}

/// Exactly one `Stopped`, and last.
fn assert_stopped_once(events: &Receiver<ServerEvent>, what: &str) {
    let mut all = vec![];
    loop {
        match events.recv_timeout(LIMIT) {
            Ok(event) => all.push(event),
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => panic!("{what}: the server did not end: {all:?}"),
        }
    }
    let stopped = |event: &&ServerEvent| matches!(event, ServerEvent::Stopped { .. });
    assert_eq!(all.iter().filter(stopped).count(), 1, "{what}: {all:?}");
    assert!(all.last().is_some_and(|event| stopped(&event)), "{what}: {all:?}");
}

#[test]
fn no_session_reaches_its_neighbors_but_by_a_fatal_trap() {
    let first = env("WERIFT_NATIVE_NEIGHBOR_SEED", 1);
    let seeds = env("WERIFT_NATIVE_NEIGHBOR_SEEDS", 20);
    let mut drawn = [0; OPERATIONS];
    for seed in first..first + seeds {
        // Arrange: ワーカーは 1 本で、何もしない隣人を 1 つ置く
        let mut random = Random::seeded(seed);
        let pool = pool(1, 100);
        let mut bystander = Server::start(&pool, Misbehaviour::None, None);
        let mut servers: Vec<Server> = vec![];
        let mut lost = 0;
        for step in 0..25 {
            let what = format!("seed {seed} step {step}");
            let operation = random.below(OPERATIONS);
            drawn[operation] += 1;
            let misbehaviour = Misbehaviour::ALL[random.below(Misbehaviour::ALL.len())];
            let chosen = (!servers.is_empty()).then(|| random.below(servers.len()));
            // Act: ランダムな操作を 1 つ行う
            match operation {
                // A start, sometimes of a server whose handler stops another one.
                0 => {
                    let victim = chosen
                        .filter(|_| random.below(2) == 0)
                        .map(|at| servers[at].server.clone());
                    servers.push(Server::start(&pool, misbehaviour, victim));
                }
                // A start that fails on the worker.
                1 => {
                    let (handler, events) = handler(misbehaviour, None);
                    let result = catch_unwind(AssertUnwindSafe(|| {
                        UdpTurnServer::start_on(&pool, &refused_config(), loopback(), Some(handler)).map(drop)
                    }));
                    assert!(!matches!(result, Ok(Ok(()))), "{what}");
                    assert_eq!(events.try_recv().ok(), None, "{what}");
                }
                // An event: the handler runs, and may stop its victim.
                2 => {
                    if let Some(at) = chosen {
                        let server = &mut servers[at];
                        // A server that has ended gets no request: nothing answers.
                        if server.relayed.is_none() && server.server.is_running() {
                            let client = UdpClient::new(server.server.local_address());
                            let (_, response) = client.allocate();
                            server.relayed = Some(common::relayed_address(&response));
                        }
                    }
                }
                3 => {
                    if let Some(at) = chosen {
                        servers[at].server.stop();
                    }
                }
                4 => {
                    if let Some(at) = chosen {
                        // It only asks for the panic: the next operation must
                        // not find the server still answering.
                        servers[at].server.panic();
                        let deadline = Instant::now() + LIMIT;
                        while servers[at].server.is_running() {
                            assert!(Instant::now() < deadline, "{what}");
                            thread::yield_now();
                        }
                    }
                }
                // A driver that panics, or gets a long batch.
                5 => {
                    let driver = driver(&pool);
                    if random.below(2) == 0 {
                        driver.panic();
                    } else {
                        let mut one = Vec::new();
                        crate::TurnInput::ClientData {
                            transport: crate::Transport::Udp,
                            address: common::address("192.0.2.10", 50000),
                            data: &common::binding_request(),
                        }
                        .write(&mut one);
                        let batch = one.repeat(1000);
                        driver.handle_batch(0.0, batch, &mut Vec::new()).unwrap();
                    }
                }
                // Many starts and stops at once.
                6 => thread::scope(|scope| {
                    for _ in 0..4 {
                        scope.spawn(|| (0..5).for_each(|_| drop(driver(&pool))));
                    }
                    assert_answers(&bystander, &what);
                }),
                // The worker is lost: by a trap, also during a start, or by its loop.
                _ => {
                    match operation {
                        7 => driver(&pool).trap(),
                        _ if random.below(2) == 0 => {
                            let (handler, events) = handler(misbehaviour, None);
                            let result =
                                catch_unwind(AssertUnwindSafe(|| start_trapping(&pool, handler).map(drop)));
                            assert!(!matches!(result, Ok(Ok(()))), "{what}");
                            assert_stopped_once(&events, &what);
                        }
                        _ => {
                            let driver = driver(&pool);
                            driver.panic_loop();
                            assert_eq!(timer(&driver), Err(Error::Panicked), "{what}");
                        }
                    }
                    lost += 1;
                    for server in servers.drain(..).chain([bystander]) {
                        assert_stopped_once(&server.events, &what);
                    }
                    bystander = Server::start(&pool, Misbehaviour::None, None);
                }
            }
            // Assert: 隣人は応答し、失われたワーカーは trap と loop の panic の分だけである
            assert_answers(&bystander, &what);
            assert_eq!(pool.stats().quarantined, lost, "{what}");
        }
        // Act: すべて終える
        servers.push(bystander);
        for server in &servers {
            server.server.stop();
        }
        // Assert: どの server も Stopped が 1 回だけ最後に届き、予約も socket も残らない
        for server in &servers {
            let what = format!("seed {seed} at the end");
            assert_stopped_once(&server.events, &what);
            for address in [Some(server.server.local_address()), server.relayed]
                .into_iter()
                .flatten()
            {
                UdpSocket::bind(address).unwrap_or_else(|error| panic!("{what}: {address}: {error}"));
            }
        }
        let deadline = Instant::now() + LIMIT;
        while pool.stats().sessions > 0 {
            assert!(Instant::now() < deadline, "seed {seed}: {:?}", pool.stats());
            thread::yield_now();
        }
    }
    if seeds >= 20 {
        assert!(drawn.iter().all(|count| *count > 0), "{drawn:?}");
    }
}
