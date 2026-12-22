//! A library session on a thread of its own, usable from any thread.

use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};

use crate::error::Error;
use crate::exit::Exit;
use crate::generated::schema::TurnConfig;
use crate::library::Library;
use crate::turn::TurnServer;

/// The outputs of one piece of work, and the failure that ended it.
type Reply = (Vec<u8>, Result<(), Error>);

/// One caller waiting for its batch.
#[derive(Default)]
struct Slot {
    reply: Mutex<Option<Reply>>,
    ready: Condvar,
}

impl Slot {
    fn complete(&self, reply: Reply) {
        let mut slot = lock(&self.reply);
        if slot.is_none() {
            *slot = Some(reply);
            self.ready.notify_one();
        }
    }

    fn wait(&self) -> Reply {
        let mut slot = lock(&self.reply);
        loop {
            if let Some(reply) = slot.take() {
                return reply;
            }
            slot = self.ready.wait(slot).unwrap_or_else(PoisonError::into_inner);
        }
    }
}

enum Work {
    Inputs {
        now_ms: f64,
        inputs: Vec<u8>,
    },
    Timer {
        now_ms: f64,
    },
    #[cfg(test)]
    Trap,
    /// Traps in the `next_timeout` after the work.
    #[cfg(test)]
    TrapInNextTimeout,
}

#[derive(Default)]
struct State {
    queue: VecDeque<(Work, Arc<Slot>)>,
    /// Being handled by the driver thread; a trap has to answer it.
    in_flight: Option<Arc<Slot>>,
    next_timeout: Option<f64>,
    /// Why no more work is accepted.
    closed: Option<Error>,
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    work: Condvar,
    exit: Exit,
}

impl Shared {
    /// Refuses further work and answers every waiting caller with `reason`.
    fn close(&self, reason: Error) {
        let mut state = lock(&self.state);
        let reason = state.closed.get_or_insert(reason).clone();
        for slot in state
            .in_flight
            .take()
            .into_iter()
            .chain(std::mem::take(&mut state.queue).into_iter().map(|(_, slot)| slot))
        {
            slot.complete((Vec::new(), Err(reason.clone())));
        }
        self.work.notify_all();
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // No code panics while a lock is held with its data inconsistent.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A [`TurnServer`] on its own thread. Any number of threads can hand it
/// batches; one crossing costs far more than one packet, so pass many inputs
/// per call.
pub struct TurnServerDriver {
    shared: Arc<Shared>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

/// Runs when the driver thread ends, also by a panic: nobody is left waiting.
struct Ended(Arc<Shared>);

impl Drop for Ended {
    fn drop(&mut self) {
        self.0.close(Error::Stopped);
        self.0.exit.signal(false);
    }
}

impl TurnServerDriver {
    pub fn spawn(config: &TurnConfig<'_>) -> Result<Self, Error> {
        let encoded = config.encode();
        let shared = Arc::new(Shared::default());
        let started = Arc::new(Slot::default());
        // The slot also hears about a trap during the start.
        lock(&shared.state).in_flight = Some(started.clone());
        let thread = thread::Builder::new().name("werift-turn".into()).spawn({
            let shared = shared.clone();
            let started = started.clone();
            move || {
                let _ended = Ended(shared.clone());
                match start(&shared, &encoded) {
                    Ok(server) => {
                        lock(&shared.state).in_flight = None;
                        started.complete((Vec::new(), Ok(())));
                        run(&shared, server);
                    }
                    Err(error) => shared.close(error),
                }
            }
        })?;
        let driver = Self {
            shared,
            thread: Mutex::new(Some(thread)),
        };
        started.wait().1?;
        Ok(driver)
    }

    /// Handles a batch of encoded [`crate::TurnInput`]s and appends the encoded
    /// outputs to `out` (read them with [`crate::outputs`]). Like
    /// [`TurnServer::handle_batch`], `out` keeps the outputs of the inputs
    /// before a failure: carry them out, the server has already moved on.
    /// Batches of different threads are handled one after another.
    pub fn handle_batch(&self, now_ms: f64, inputs: Vec<u8>, out: &mut Vec<u8>) -> Result<(), Error> {
        self.submit(Work::Inputs { now_ms, inputs }, out)
    }

    /// See [`TurnServer::handle_timer`].
    pub fn handle_timer(&self, now_ms: f64, out: &mut Vec<u8>) -> Result<(), Error> {
        self.submit(Work::Timer { now_ms }, out)
    }

    /// See [`TurnServer::next_timeout`].
    pub fn next_timeout(&self) -> Option<f64> {
        lock(&self.shared.state).next_timeout
    }

    fn submit(&self, work: Work, out: &mut Vec<u8>) -> Result<(), Error> {
        let slot = Arc::new(Slot::default());
        {
            let mut state = lock(&self.shared.state);
            if let Some(reason) = &state.closed {
                return Err(reason.clone());
            }
            state.queue.push_back((work, slot.clone()));
            self.shared.work.notify_one();
        }
        let (mut outputs, result) = slot.wait();
        if out.is_empty() {
            // No copy for the usual caller, who passes an empty buffer.
            std::mem::swap(out, &mut outputs);
        } else {
            out.append(&mut outputs);
        }
        result
    }
}

impl Drop for TurnServerDriver {
    fn drop(&mut self) {
        self.shared.close(Error::Stopped);
        self.shared.exit.join(&self.thread);
    }
}

fn start(shared: &Arc<Shared>, config: &[u8]) -> Result<TurnServer, Error> {
    let library = Library::load_with({
        let shared = shared.clone();
        Arc::new(move |message| {
            shared.close(Error::Trapped(message.into()));
            shared.exit.signal(true);
        })
    })?;
    TurnServer::from_encoded(&library, config)
}

fn run(shared: &Shared, mut server: TurnServer) {
    loop {
        let (work, slot) = {
            let mut state = lock(&shared.state);
            loop {
                if state.closed.is_some() {
                    return;
                }
                if let Some((work, slot)) = state.queue.pop_front() {
                    state.in_flight = Some(slot.clone());
                    break (work, slot);
                }
                state = shared.work.wait(state).unwrap_or_else(PoisonError::into_inner);
            }
        };
        let mut out = Vec::new();
        let result = match work {
            Work::Inputs { now_ms, inputs } => server.handle_batch(now_ms, &inputs, &mut out),
            Work::Timer { now_ms } => server.handle_timer(now_ms, &mut out),
            #[cfg(test)]
            Work::Trap => crate::testing::trap(),
            #[cfg(test)]
            Work::TrapInNextTimeout => {
                crate::testing::arm_next_timeout();
                Ok(())
            }
        };
        // Never call the library with the lock held: its trap handler takes it.
        let next_timeout = server.next_timeout();
        {
            let mut state = lock(&shared.state);
            state.in_flight = None;
            state.next_timeout = next_timeout;
        }
        slot.complete((out, result));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> TurnConfig<'static> {
        TurnConfig {
            realm: "werift",
            credentials: vec![],
            software: None,
            allocation_lifetime: None,
            permission_lifetime: None,
            channel_lifetime: None,
            nonce_lifetime: None,
            max_allocations: None,
            password_algorithms: None,
        }
    }

    fn timer(driver: &TurnServerDriver) -> Result<(), Error> {
        driver.handle_timer(0.0, &mut Vec::new())
    }

    #[test]
    fn a_trap_ends_the_driver_but_not_the_process() {
        // Arrange: trap の処理中に、別の thread の呼び出しも待たせておく
        let driver = Arc::new(TurnServerDriver::spawn(&config()).unwrap());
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
        // Assert: 新しい駆動 thread は、独立した instance で動く
        let next = TurnServerDriver::spawn(&config()).unwrap();
        assert_eq!(timer(&next), Ok(()));
        // Act / Assert: trap した driver の破棄は、止まった thread を待たずに戻る
        drop(driver);
    }

    #[test]
    fn a_trap_in_next_timeout_answers_the_caller() {
        // Arrange
        let driver = TurnServerDriver::spawn(&config()).unwrap();
        // Act: 入力の処理の後、次の timer を読むところで trap させる
        let (sender, reply) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let reply = driver.submit(Work::TrapInNextTimeout, &mut Vec::new());
            drop(driver);
            sender.send(reply).unwrap();
        });
        // Assert: 呼び出しも破棄も戻り、trap の内容が返る
        let reply = reply.recv_timeout(std::time::Duration::from_secs(20));
        assert!(matches!(&reply, Ok(Err(Error::Trapped(_)))), "{reply:?}");
    }

    #[test]
    fn a_failed_start_is_reported() {
        // Arrange / Act: 範囲外の設定で起動する
        let config = TurnConfig {
            password_algorithms: Some(vec![99]),
            ..config()
        };
        // Assert: 起動の失敗の理由が返る
        assert_eq!(
            TurnServerDriver::spawn(&config).err(),
            Some(Error::Config("unknown password algorithm 99".into()))
        );
    }
}
