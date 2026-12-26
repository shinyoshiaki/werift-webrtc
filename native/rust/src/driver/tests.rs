use std::sync::mpsc::{channel, Receiver, Sender};
use std::thread;

use super::*;
use crate::testing::{self, common, driver, pool, within, LIMIT};
use crate::{outputs, Transport, TurnInput};

/// What the tests do on the worker of a driver.
impl TurnServerDriver {
    pub(crate) fn worker(&self) -> usize {
        self.session.worker()
    }

    pub(crate) fn sessions_of_worker(&self) -> usize {
        self.session.registered()
    }

    pub(crate) fn trap(&self) {
        let reply = self.submit(Work::Trap, &mut Vec::new());
        assert!(matches!(reply, Err(Error::Trapped(_))), "{reply:?}");
    }

    pub(crate) fn panic(&self) {
        let reply = self.submit(Work::Panic, &mut Vec::new());
        assert_eq!(reply, Err(Error::Panicked));
    }

    pub(crate) fn panic_loop(&self) {
        self.session.panic_loop();
    }

    /// Returns when the worker is held; it goes on when the result is dropped.
    pub(crate) fn hold(self: &Arc<Self>) -> Sender<()> {
        self.occupy(Work::Hold)
    }

    /// The same, but the worker traps when the result is dropped.
    pub(crate) fn hold_and_trap(self: &Arc<Self>) -> Sender<()> {
        self.occupy(Work::HoldAndTrap)
    }

    fn occupy(self: &Arc<Self>, work: impl FnOnce(Receiver<()>) -> Work) -> Sender<()> {
        let (sender, released) = channel();
        let driver = self.clone();
        let work = work(released);
        thread::spawn(move || driver.submit(work, &mut Vec::new()));
        while lock(&self.shared.state).in_flight.is_none() {
            thread::yield_now();
        }
        sender
    }

    pub(crate) fn at_thread_exit(&self, sender: Sender<()>) {
        self.submit(Work::AtThreadExit(sender), &mut Vec::new()).unwrap();
    }
}

fn timer(driver: &TurnServerDriver) -> Result<(), Error> {
    driver.handle_timer(0.0, &mut Vec::new())
}

/// Encoded Binding requests of clients with the ports `ports`.
fn bindings(ports: impl Iterator<Item = u16>) -> Vec<u8> {
    let request = common::binding_request();
    let mut batch = Vec::new();
    for port in ports {
        let input = TurnInput::ClientData {
            transport: Transport::Udp,
            address: common::address("192.0.2.10", port),
            data: &request,
        };
        input.write(&mut batch);
    }
    batch
}

/// The ports the outputs go to.
fn answered(out: &[u8]) -> Vec<u16> {
    outputs(out)
        .map(|output| match output.unwrap() {
            crate::TurnOutput::SendClient { address, .. } => address.port,
            other => panic!("unexpected output {other:?}"),
        })
        .collect()
}

#[test]
fn a_trap_ends_the_driver_but_not_the_process() {
    // Arrange: trap の処理中に、別の thread の呼び出しも待たせておく
    let pool = pool(1, 1);
    let driver = Arc::new(testing::driver(&pool));
    // Act: timer を呼び続ける thread がある状態で trap させる
    let waiting = thread::spawn({
        let driver = driver.clone();
        move || (0..).find_map(|_| timer(&driver).err()).unwrap()
    });
    let reply = driver.submit(Work::Trap, &mut Vec::new());
    // Assert: 呼び出し側には trap の内容が返り、以後の呼び出しも同じエラーになる
    assert!(
        matches!(&reply, Err(Error::Trapped(message)) if message.contains("werift_turn_new")),
        "{reply:?}"
    );
    assert_eq!(waiting.join().unwrap(), reply.clone().unwrap_err());
    assert_eq!(timer(&driver), reply);
    // Assert: 新しいワーカーは、独立した instance で動く
    let next = testing::driver(&pool);
    assert_eq!(timer(&next), Ok(()));
    // Act / Assert: trap した driver の破棄は、止まった thread を待たずに戻る
    drop(driver);
}

#[test]
fn a_trap_in_next_timeout_answers_the_caller() {
    // Arrange
    let driver = driver(&pool(1, 0));
    // Act: 入力の処理の後、次の timer を読むところで trap させる
    let reply = within("the call or the drop", move || {
        let reply = driver.submit(Work::TrapInNextTimeout, &mut Vec::new());
        drop(driver);
        reply
    });
    // Assert: 呼び出しも破棄も戻り、trap の内容が返る
    assert!(matches!(&reply, Err(Error::Trapped(_))), "{reply:?}");
}

#[test]
fn a_failed_start_is_reported() {
    // Arrange: 範囲外の設定
    let pool = pool(1, 0);
    let config = TurnConfig {
        password_algorithms: Some(vec![99]),
        ..testing::config()
    };
    // Act: 起動する
    let result = TurnServerDriver::spawn_on(&pool, &config);
    // Assert: 起動の失敗の理由が返り、場所は空く
    assert_eq!(
        result.err(),
        Some(Error::Config("unknown password algorithm 99".into()))
    );
    assert_eq!((pool.stats().idle, pool.stats().created), (1, 1));
}

#[test]
fn a_long_batch_keeps_its_order_and_its_outputs_before_a_failure() {
    // Arrange: 1 回の番で処理する量を超える batch と、その途中の壊れた入力
    let driver = driver(&pool(1, 0));
    let ports = 1..=(BATCH as u16 * 5 + 7);
    let mut broken = bindings(ports.clone());
    broken.push(0xff);
    broken.extend(bindings(1..=50));
    let mut out = Vec::new();
    // Act / Assert: すべての出力が、入力の順に返る
    assert_eq!(
        driver.handle_batch(0.0, bindings(ports.clone()), &mut out),
        Ok(())
    );
    assert_eq!(answered(&out), ports.clone().collect::<Vec<_>>());
    // Act: 途中で失敗する batch を渡す
    out.clear();
    let result = driver.handle_batch(0.0, broken, &mut out);
    // Assert: 失敗の前の出力は残り、driver は使い続けられる
    assert!(matches!(result, Err(Error::Decode(_))), "{result:?}");
    assert_eq!(answered(&out), ports.collect::<Vec<_>>());
    assert_eq!(timer(&driver), Ok(()));
}

#[test]
fn a_panic_answers_the_callers_and_frees_the_place() {
    // Arrange: 同じワーカーに 2 つの driver を置く
    let pool = pool(1, 0);
    let (failing, other) = (driver(&pool), driver(&pool));
    // Act: 片方だけを panic させる
    failing.panic();
    // Assert: 以後の呼び出しも同じエラーになり、もう片方とワーカーは残る
    assert_eq!(timer(&failing), Err(Error::Panicked));
    assert_eq!(timer(&other), Ok(()));
    let stats = pool.stats();
    assert_eq!((stats.sessions, stats.live, stats.quarantined), (1, 1, 0));
    // Act / Assert: 終わった driver の破棄は、場所を二重に返さない
    drop(failing);
    assert_eq!(pool.stats().sessions, 1);
}

#[test]
fn stopping_waits_for_the_neighbor_only_as_long_as_its_turn() {
    // Arrange: 隣の driver がワーカーを塞いでいる
    let pool = pool(1, 0);
    let (busy, stopped) = (Arc::new(driver(&pool)), driver(&pool));
    let held = busy.hold();
    let (sender, done) = channel();
    // Act: 別の driver を破棄し、その後で隣を進める
    thread::spawn(move || {
        drop(stopped);
        sender.send(()).unwrap();
    });
    drop(held);
    // Assert: 破棄が戻り、隣は動き続ける
    done.recv_timeout(LIMIT).unwrap();
    assert_eq!(timer(&busy), Ok(()));
}
