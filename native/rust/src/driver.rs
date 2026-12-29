//! A library session on a worker thread, usable from any thread.

use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};

use crate::error::Error;
use crate::generated::schema::TurnConfig;
use crate::pool::WorkerPool;
use crate::turn::TurnServer;
use crate::udp::BATCH;
use crate::worker::{self, Hooks, Io, Session, SessionHandle};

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
    #[cfg(test)]
    Panic,
    /// Keeps the worker busy until the sender is dropped.
    #[cfg(test)]
    Hold(std::sync::mpsc::Receiver<()>),
    /// The same, and then traps.
    #[cfg(test)]
    HoldAndTrap(std::sync::mpsc::Receiver<()>),
    #[cfg(test)]
    AtThreadExit(std::sync::mpsc::Sender<()>),
}

#[derive(Default)]
struct State {
    queue: VecDeque<(Work, Arc<Slot>)>,
    /// Being handled by the worker; a trap has to answer it.
    in_flight: Option<Arc<Slot>>,
    /// The worker knows that there is work.
    scheduled: bool,
    next_timeout: Option<f64>,
    /// Why no more work is accepted.
    closed: Option<Error>,
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
}

impl Hooks for Shared {
    fn refuse(&self, reason: &Error) {
        let mut state = lock(&self.state);
        let reason = state.closed.get_or_insert_with(|| reason.clone()).clone();
        let in_flight = state.in_flight.take();
        let queue = std::mem::take(&mut state.queue);
        drop(state);
        for slot in in_flight
            .into_iter()
            .chain(queue.into_iter().map(|(_, slot)| slot))
        {
            slot.complete((Vec::new(), Err(reason.clone())));
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // No code panics while a lock is held with its data inconsistent.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A [`TurnServer`] on a worker of a [`WorkerPool`]. Any number of threads can
/// hand it batches; one crossing costs far more than one packet, so pass many
/// inputs per call.
///
/// The worker may run other sessions as well. It then takes turns, also within
/// a long batch, and a fatal trap of one ends them all.
pub struct TurnServerDriver {
    shared: Arc<Shared>,
    session: SessionHandle,
}

impl TurnServerDriver {
    /// Starts it on the pool of the process ([`WorkerPool::process`]).
    pub fn spawn(config: &TurnConfig<'_>) -> Result<Self, Error> {
        Self::spawn_on(WorkerPool::process(), config)
    }

    /// Fails with [`Error::OnWorkerThread`] in an [`crate::EventHandler`].
    pub fn spawn_on(pool: &WorkerPool, config: &TurnConfig<'_>) -> Result<Self, Error> {
        let encoded = config.encode();
        let shared = Arc::new(Shared::default());
        let session = pool.start(shared.clone(), {
            let shared = shared.clone();
            Box::new(move |library, _io| {
                Ok(Box::new(DriverSession {
                    server: TurnServer::from_encoded(library, &encoded)?,
                    shared,
                    current: None,
                }))
            })
        })?;
        Ok(Self { shared, session })
    }

    /// Handles a batch of encoded [`crate::TurnInput`]s and appends the encoded
    /// outputs to `out` (read them with [`crate::outputs`]). Like
    /// [`TurnServer::handle_batch`], `out` keeps the outputs of the inputs
    /// before a failure: carry them out, the server has already moved on.
    /// Batches of different threads are handled one after another. Fails with
    /// [`Error::OnWorkerThread`] in an [`crate::EventHandler`].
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
        worker::refuse_on_worker()?;
        let slot = Arc::new(Slot::default());
        let mut state = lock(&self.shared.state);
        if let Some(reason) = &state.closed {
            return Err(reason.clone());
        }
        state.queue.push_back((work, slot.clone()));
        let wake = !std::mem::replace(&mut state.scheduled, true);
        drop(state);
        if wake {
            self.session.wake();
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
        self.session.stop();
    }
}

/// Work that was begun, with its outputs so far.
struct Current {
    work: Work,
    slot: Arc<Slot>,
    /// Encoded length of the inputs that were handled.
    done: usize,
    out: Vec<u8>,
}

struct DriverSession {
    server: TurnServer,
    shared: Arc<Shared>,
    current: Option<Current>,
}

impl DriverSession {
    /// The work to go on with. Without any, the next caller wakes the worker.
    fn next(&mut self) -> Option<Current> {
        if self.current.is_some() {
            return self.current.take();
        }
        let mut state = lock(&self.shared.state);
        let Some((work, slot)) = state.queue.pop_front() else {
            state.scheduled = false;
            return None;
        };
        state.in_flight = Some(slot.clone());
        Some(Current {
            work,
            slot,
            done: 0,
            out: Vec::new(),
        })
    }

    /// Whether there is more; if not, the next caller wakes the worker.
    fn has_more(&self) -> bool {
        let mut state = lock(&self.shared.state);
        state.scheduled = self.current.is_some() || !state.queue.is_empty();
        state.scheduled
    }

    /// Runs a part of the work; `None` when the budget ended first.
    fn run(&mut self, current: &mut Current, budget: &mut usize) -> Option<Result<(), Error>> {
        match &current.work {
            Work::Inputs { now_ms, inputs } => {
                let rest = &inputs[current.done..];
                if rest.is_empty() {
                    // Not free either, or callers could keep a turn from ending.
                    *budget -= 1;
                    return Some(Ok(()));
                }
                let handled = self.server.handle_some(*now_ms, rest, budget, &mut current.out);
                match handled {
                    Ok(done) => current.done += done,
                    Err(error) => return Some(Err(error)),
                }
                (current.done == inputs.len()).then_some(Ok(()))
            }
            Work::Timer { now_ms } => {
                *budget -= 1;
                Some(self.server.handle_timer(*now_ms, &mut current.out))
            }
            #[cfg(test)]
            Work::Trap => Some(crate::testing::trap()),
            #[cfg(test)]
            Work::TrapInNextTimeout => {
                crate::testing::arm_next_timeout();
                Some(Ok(()))
            }
            #[cfg(test)]
            Work::Panic => panic!("injected panic"),
            #[cfg(test)]
            Work::Hold(released) => {
                let _ = released.recv();
                Some(Ok(()))
            }
            #[cfg(test)]
            Work::HoldAndTrap(released) => {
                let _ = released.recv();
                Some(crate::testing::trap())
            }
            #[cfg(test)]
            Work::AtThreadExit(sender) => {
                crate::testing::at_thread_exit(sender.clone());
                Some(Ok(()))
            }
        }
    }
}

impl Session for DriverSession {
    fn turn(&mut self, _io: &mut Io<'_>) -> Result<bool, Error> {
        let mut budget = BATCH;
        while budget > 0 {
            let Some(mut current) = self.next() else {
                return Ok(false);
            };
            let Some(result) = self.run(&mut current, &mut budget) else {
                self.current = Some(current);
                break;
            };
            // Never call the library with the lock held: its trap handler takes it.
            let next_timeout = self.server.next_timeout();
            {
                let mut state = lock(&self.shared.state);
                state.in_flight = None;
                state.next_timeout = next_timeout;
            }
            current.slot.complete((current.out, result));
        }
        Ok(self.has_more())
    }
}

#[cfg(test)]
mod tests;
