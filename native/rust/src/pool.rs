//! Workers shared by the servers and drivers of a process.
//!
//! A thread that ends leaves the memory of its library instance behind, so
//! sessions do not get threads of their own: a pool keeps a bounded number of
//! workers and gives each session one of them for its whole life.

use std::collections::{BTreeMap, HashMap};
use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::thread;

use crate::error::Error;
use crate::worker::{self, Hooks, Mailbox, SessionHandle, Start};

/// Limits of a [`WorkerPool`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorkerPoolConfig {
    /// Workers at the same time. More sessions than that share them, and a
    /// fatal trap then ends every session of its worker.
    pub max_workers: NonZeroUsize,
    /// Workers the pool may start beyond `max_workers` over its life: at most
    /// `max_workers + max_replacements` are ever started, so this is how many
    /// lost ones can be replaced. A trapped worker keeps its memory, so this
    /// bounds what traps can cost. Places below `max_workers` that no session
    /// needed yet are still filled when it is 0.
    pub max_replacements: usize,
}

impl Default for WorkerPoolConfig {
    /// As many workers as the process has CPUs, and as many replacements.
    fn default() -> Self {
        let max_workers = thread::available_parallelism().unwrap_or(NonZeroUsize::MIN);
        Self {
            max_workers,
            max_replacements: max_workers.get(),
        }
    }
}

/// The workers of a [`WorkerPool`] and their sessions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct WorkerPoolStats {
    /// Workers that take sessions.
    pub live: usize,
    /// Those of them without a session.
    pub idle: usize,
    /// Workers lost to a trap or another failure of the whole worker.
    pub quarantined: usize,
    /// Every worker started so far; at most `max_workers + max_replacements`.
    pub created: usize,
    /// Sessions on the live workers.
    pub sessions: usize,
}

/// Threads that run the sessions of [`crate::UdpTurnServer`] and
/// [`crate::TurnServerDriver`]. Clones share the same workers.
///
/// A worker starts with the first session that needs it and stays for later
/// ones. A session goes to a worker without sessions, else to a new one, else
/// to the one with the fewest, and never moves.
///
/// The workers of a dropped pool end after its last session, but their memory
/// stays (about 51 KiB each, 123 KiB with the feature `sctp`): keep a pool
/// instead of making new ones.
#[derive(Clone)]
pub struct WorkerPool {
    inner: Arc<Inner>,
}

/// Process-wide by contract: the limit has to hold for every server of the
/// process, and the bindings (UniFFI) start servers without naming a pool.
static PROCESS: OnceLock<WorkerPool> = OnceLock::new();

impl WorkerPool {
    /// Starts no thread yet.
    pub fn new(config: WorkerPoolConfig) -> Self {
        let state = State {
            assignment: Assignment::new(config),
            workers: HashMap::new(),
        };
        Self {
            inner: Arc::new(Inner(Mutex::new(state))),
        }
    }

    /// The pool of [`crate::UdpTurnServer::start`] and
    /// [`crate::TurnServerDriver::spawn`]. It lasts until the process ends.
    pub fn process() -> &'static Self {
        PROCESS.get_or_init(|| Self::new(WorkerPoolConfig::default()))
    }

    /// Sets the limits of [`WorkerPool::process`]. Possible once, and only
    /// before its first use: later it is an [`Error::PoolConfigured`].
    pub fn configure_process(config: WorkerPoolConfig) -> Result<(), Error> {
        PROCESS.set(Self::new(config)).map_err(|_| Error::PoolConfigured)
    }

    pub fn stats(&self) -> WorkerPoolStats {
        self.inner.lock().assignment.stats()
    }

    /// Runs `start` on a worker and waits for its result.
    pub(crate) fn start(&self, hooks: Arc<dyn Hooks>, mut start: Start) -> Result<SessionHandle, Error> {
        worker::refuse_on_worker()?;
        loop {
            let (mailbox, reservation) = self.inner.reserve()?;
            match mailbox.start(reservation, hooks.clone(), start) {
                Ok(handle) => {
                    handle.wait_started()?;
                    return Ok(handle);
                }
                // The worker failed after it was chosen; it is not chosen again.
                Err(unused) => start = unused,
            }
        }
    }
}

/// Owned by the handles of the pool and by its sessions, not by the workers.
pub(crate) struct Inner(Mutex<State>);

struct State {
    assignment: Assignment,
    /// The live workers.
    workers: HashMap<usize, Arc<Mailbox>>,
}

impl Inner {
    /// Never held while the library runs: its trap handler takes it.
    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn reserve(self: &Arc<Self>) -> Result<(Arc<Mailbox>, Reservation), Error> {
        let mut state = self.lock();
        let worker = match state.assignment.reserve() {
            None => return Err(Error::NoWorker),
            Some(Choice::Existing(worker)) => worker,
            // Started with the lock held, so that nobody finds it half made.
            Some(Choice::New(worker)) => match worker::spawn(Arc::downgrade(self), worker) {
                Ok(mailbox) => {
                    state.workers.insert(worker, mailbox);
                    worker
                }
                Err(error) => {
                    state.assignment.not_created(worker);
                    return Err(error.into());
                }
            },
        };
        let mailbox = state.workers[&worker].clone();
        let reservation = Reservation {
            pool: self.clone(),
            worker,
        };
        Ok((mailbox, reservation))
    }

    /// Takes a failed worker out of use.
    pub(crate) fn quarantine(&self, worker: usize) {
        let mut state = self.lock();
        state.assignment.quarantine(worker);
        state.workers.remove(&worker);
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        let state = self.0.get_mut().unwrap_or_else(PoisonError::into_inner);
        for mailbox in state.workers.values() {
            mailbox.exit();
        }
    }
}

/// The place of a session on a worker, given back when it is dropped.
pub(crate) struct Reservation {
    pool: Arc<Inner>,
    worker: usize,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.pool.lock().assignment.release(self.worker);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Choice {
    Existing(usize),
    New(usize),
}

/// Which worker gets a session. Counts only; the caller starts the threads.
struct Assignment {
    config: WorkerPoolConfig,
    /// Sessions of each live worker, by its number.
    live: BTreeMap<usize, usize>,
    created: usize,
    quarantined: usize,
    next: usize,
}

impl Assignment {
    fn new(config: WorkerPoolConfig) -> Self {
        Self {
            config,
            live: BTreeMap::new(),
            created: 0,
            quarantined: 0,
            next: 0,
        }
    }

    /// Counts the session at once, so that two starts at the same time do not
    /// share a worker while another is free.
    fn reserve(&mut self) -> Option<Choice> {
        let max_workers = self.config.max_workers.get();
        let max_created = max_workers.saturating_add(self.config.max_replacements);
        // The first of equal ones, that is the lowest number.
        let least = self
            .live
            .iter()
            .min_by_key(|(_, sessions)| **sessions)
            .map(|(worker, sessions)| (*worker, *sessions));
        let may_create = self.live.len() < max_workers && self.created < max_created;
        match least {
            Some((worker, sessions)) if sessions == 0 || !may_create => {
                self.live.insert(worker, sessions + 1);
                Some(Choice::Existing(worker))
            }
            _ if may_create => {
                let worker = self.next;
                self.next += 1;
                self.created += 1;
                self.live.insert(worker, 1);
                Some(Choice::New(worker))
            }
            _ => None,
        }
    }

    /// The system could not start the thread, so it left nothing behind.
    fn not_created(&mut self, worker: usize) {
        self.live.remove(&worker);
        self.created -= 1;
    }

    fn release(&mut self, worker: usize) {
        // A quarantined worker is not counted any more.
        if let Some(sessions) = self.live.get_mut(&worker) {
            *sessions -= 1;
        }
    }

    fn quarantine(&mut self, worker: usize) {
        if self.live.remove(&worker).is_some() {
            self.quarantined += 1;
        }
    }

    fn stats(&self) -> WorkerPoolStats {
        WorkerPoolStats {
            live: self.live.len(),
            idle: self.live.values().filter(|sessions| **sessions == 0).count(),
            quarantined: self.quarantined,
            created: self.created,
            sessions: self.live.values().sum(),
        }
    }
}

#[cfg(test)]
mod tests;
