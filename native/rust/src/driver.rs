//! A library session on a thread of its own, usable from any thread.

use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};

use crate::error::Error;
use crate::generated::schema::TurnConfig;
use crate::library::Library;
use crate::turn::TurnServer;

type Reply = Result<Vec<u8>, Error>;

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
            slot.complete(Err(reason.clone()));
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
    thread: Option<JoinHandle<()>>,
}

impl TurnServerDriver {
    pub fn spawn(config: &TurnConfig<'_>) -> Result<Self, Error> {
        let mut encoded = Vec::new();
        config.write(&mut encoded);
        let shared = Arc::new(Shared::default());
        let started = Arc::new(Slot::default());
        // The slot also hears about a trap during the start.
        lock(&shared.state).in_flight = Some(started.clone());
        let thread = thread::Builder::new().name("werift-turn".into()).spawn({
            let shared = shared.clone();
            let started = started.clone();
            move || match start(&shared, &encoded) {
                Ok(server) => {
                    lock(&shared.state).in_flight = None;
                    started.complete(Ok(Vec::new()));
                    run(&shared, server);
                }
                Err(error) => shared.close(error),
            }
        })?;
        let driver = Self {
            shared,
            thread: Some(thread),
        };
        started.wait()?;
        Ok(driver)
    }

    /// Handles a batch of encoded [`crate::TurnInput`]s and returns the encoded
    /// outputs (read them with [`crate::outputs`]). Batches of different
    /// threads are handled one after another.
    pub fn handle_batch(&self, now_ms: f64, inputs: Vec<u8>) -> Result<Vec<u8>, Error> {
        self.submit(Work::Inputs { now_ms, inputs })
    }

    /// See [`TurnServer::handle_timer`].
    pub fn handle_timer(&self, now_ms: f64) -> Result<Vec<u8>, Error> {
        self.submit(Work::Timer { now_ms })
    }

    /// See [`TurnServer::next_timeout`].
    pub fn next_timeout(&self) -> Option<f64> {
        lock(&self.shared.state).next_timeout
    }

    fn submit(&self, work: Work) -> Reply {
        let slot = Arc::new(Slot::default());
        {
            let mut state = lock(&self.shared.state);
            if let Some(reason) = &state.closed {
                return Err(reason.clone());
            }
            state.queue.push_back((work, slot.clone()));
            self.shared.work.notify_one();
        }
        slot.wait()
    }
}

impl Drop for TurnServerDriver {
    fn drop(&mut self) {
        self.shared.close(Error::Stopped);
        let trapped = matches!(lock(&self.shared.state).closed, Some(Error::Trapped(_)));
        // A trapped thread never ends.
        if let (false, Some(thread)) = (trapped, self.thread.take()) {
            let _ = thread.join();
        }
    }
}

fn start(shared: &Arc<Shared>, config: &[u8]) -> Result<TurnServer, Error> {
    let library = Library::load_with({
        let shared = shared.clone();
        Arc::new(move |message| shared.close(Error::Trapped(message.into())))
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
            Work::Trap => tests::trap(),
        };
        {
            let mut state = lock(&shared.state);
            state.in_flight = None;
            state.next_timeout = server.next_timeout();
        }
        slot.complete(result.map(|()| out));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generated::ffi;

    /// Breaks the ABI contract with an impossible length: a fatal trap.
    pub(super) fn trap() -> Result<(), Error> {
        // SAFETY: the library checks the length before it reads the pointer.
        unsafe { ffi::werift_turn_new(std::ptr::null(), i64::MAX) };
        unreachable!("the sink does not return");
    }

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

    #[test]
    fn a_trap_ends_the_driver_but_not_the_process() {
        // Arrange: trap の処理中に、別の thread の呼び出しも待たせておく
        let driver = Arc::new(TurnServerDriver::spawn(&config()).unwrap());
        // Act
        let waiting = thread::spawn({
            let driver = driver.clone();
            move || (0..).find_map(|_| driver.handle_timer(0.0).err()).unwrap()
        });
        let reply = driver.submit(Work::Trap);
        // Assert: 呼び出し側には trap の内容が返り、以後の呼び出しも同じエラーになる
        assert!(
            matches!(&reply, Err(Error::Trapped(message)) if message.contains("werift_turn_new")),
            "{reply:?}"
        );
        assert_eq!(waiting.join().unwrap(), reply.clone().unwrap_err());
        assert_eq!(driver.handle_timer(0.0), reply);
        // Assert: 新しい駆動 thread は、独立した instance で動く
        let next = TurnServerDriver::spawn(&config()).unwrap();
        assert_eq!(next.handle_timer(0.0), Ok(vec![]));
    }

    #[test]
    fn a_failed_start_is_reported() {
        // Arrange / Act: 範囲外の設定で起動する
        let config = TurnConfig {
            password_algorithms: Some(vec![99]),
            ..config()
        };
        // Assert
        assert_eq!(
            TurnServerDriver::spawn(&config).err(),
            Some(Error::Config("unknown password algorithm 99".into()))
        );
    }
}
