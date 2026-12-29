//! One thread with one library instance that runs the sessions given to it:
//! their sockets, their work and their timers.
//!
//! Nothing here depends on the kind of session. A kind implements [`Session`]
//! (on the worker) and [`Hooks`] (for the other threads, also after a trap).

use std::cell::Cell;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, Weak};
use std::thread;
use std::time::{Duration, Instant};

use mio::event::Source;
use mio::{Events, Interest, Poll, Token, Waker};

use crate::error::Error;
use crate::library::Library;
use crate::pool::{Inner, Reservation};
use crate::udp::RecvBatch;

const WAKER: Token = Token(0);

/// Commands taken before the sessions get their turns again: callers that keep
/// starting and stopping would else keep the others waiting.
const COMMANDS_PER_ROUND: usize = 32;

thread_local! {
    static ON_WORKER: Cell<bool> = const { Cell::new(false) };
}

/// Whether this thread is a worker, of any pool. It must not wait for a
/// session: that one may need this thread to go on.
pub(crate) fn on_worker() -> bool {
    ON_WORKER.get()
}

pub(crate) fn refuse_on_worker() -> Result<(), Error> {
    if on_worker() {
        Err(Error::OnWorkerThread)
    } else {
        Ok(())
    }
}

/// Creates a session on its worker. Whatever it holds is dropped when it is
/// never run.
pub(crate) type Start = Box<dyn FnOnce(&Library, &mut Io<'_>) -> Result<Box<dyn Session>, Error> + Send>;

/// A session on its worker. An error or a panic ends this session only.
/// Dropping it frees the library session and then closes the sockets.
pub(crate) trait Session {
    /// One of its sockets may be readable.
    fn socket_ready(&mut self, _token: Token) {}

    /// Handles what is ready, up to a bounded amount, so that no session keeps
    /// the others waiting. Returns whether some is left.
    fn turn(&mut self, io: &mut Io<'_>) -> Result<bool, Error>;

    /// When to call [`Session::timer`]. Read after every turn and timer.
    fn deadline(&self) -> Option<Instant> {
        None
    }

    fn timer(&mut self, _io: &mut Io<'_>) -> Result<(), Error> {
        Ok(())
    }
}

/// What other threads hold of a session. Called on the worker without any lock
/// of the pool or the worker. After a trap the session itself is out of reach:
/// these see only the state behind their own locks.
pub(crate) trait Hooks: Send + Sync {
    /// After a trap: closes the sockets the session can no longer close.
    fn close_sockets(&self) {}

    /// Answers every caller that waits, and the later ones, with `reason`.
    fn refuse(&self, _reason: &Error) {}

    /// The last call. `None` after a stop.
    fn ended(&self, _error: Option<&Error>) {}
}

/// Tells the threads outside how far a session is.
#[derive(Default)]
struct Life {
    state: Mutex<LifeState>,
    changed: Condvar,
}

#[derive(Default)]
struct LifeState {
    /// The first result wins.
    started: Option<Result<(), Error>>,
    ended: bool,
}

impl Life {
    fn started(&self, result: Result<(), Error>) {
        lock(&self.state).started.get_or_insert(result);
        self.changed.notify_all();
    }

    fn ended(&self, reason: Error) {
        let mut state = lock(&self.state);
        state.started.get_or_insert(Err(reason));
        state.ended = true;
        self.changed.notify_all();
    }

    fn wait<T>(&self, done: impl Fn(&LifeState) -> Option<T>) -> T {
        let mut state = lock(&self.state);
        loop {
            if let Some(result) = done(&state) {
                return result;
            }
            state = self.changed.wait(state).unwrap_or_else(PoisonError::into_inner);
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // No code panics while a lock is held with its data inconsistent.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

type SessionId = u64;

enum Command {
    Start(SessionId, Start),
    /// The session has work.
    Turn(SessionId),
    Stop(SessionId),
    /// The pool is gone, and with it every session.
    Exit,
    #[cfg(test)]
    PanicLoop,
}

/// A session as the other threads and the trap handler see it.
struct Registered {
    hooks: Arc<dyn Hooks>,
    life: Arc<Life>,
    /// Here and not with the session, so that a trap gives it back.
    reservation: Reservation,
}

#[derive(Default)]
struct Inbox {
    /// Taken one by one: a trap could not drop what the worker had taken.
    commands: VecDeque<Command>,
    registered: HashMap<SessionId, Registered>,
    next_session: SessionId,
    /// The worker failed or ended: no more commands.
    closed: bool,
}

/// The part of a worker that every thread may use.
pub(crate) struct Mailbox {
    pool: Weak<Inner>,
    worker: usize,
    inbox: Mutex<Inbox>,
    /// Stays open after a trap: a handle may still wake it, and must not write
    /// to a descriptor that reuses the number.
    waker: Waker,
}

impl Mailbox {
    /// Gives `start` back when the worker takes no more sessions.
    pub(crate) fn start(
        self: &Arc<Self>,
        reservation: Reservation,
        hooks: Arc<dyn Hooks>,
        start: Start,
    ) -> Result<SessionHandle, Start> {
        let life = Arc::new(Life::default());
        let mut inbox = lock(&self.inbox);
        if inbox.closed {
            // `reservation` takes the lock of the pool when it is dropped.
            drop(inbox);
            return Err(start);
        }
        let id = inbox.next_session;
        inbox.next_session += 1;
        let registered = Registered {
            hooks,
            life: life.clone(),
            reservation,
        };
        inbox.registered.insert(id, registered);
        self.push(inbox, Command::Start(id, start));
        Ok(SessionHandle {
            mailbox: self.clone(),
            id,
            life,
        })
    }

    pub(crate) fn exit(&self) {
        self.send(Command::Exit);
    }

    fn send(&self, command: Command) {
        let inbox = lock(&self.inbox);
        // A closed worker has ended its sessions.
        if !inbox.closed {
            self.push(inbox, command);
        }
    }

    fn push(&self, mut inbox: MutexGuard<'_, Inbox>, command: Command) {
        // The worker does not wait while commands are left, so only the first
        // command has to wake it.
        let wake = inbox.commands.is_empty();
        inbox.commands.push_back(command);
        drop(inbox);
        if wake {
            let _ = self.waker.wake();
        }
    }

    /// The session is gone from the worker. Its place is free before anybody
    /// hears of the end, so that whoever starts another one then finds it.
    fn finish(&self, id: SessionId, error: Option<Error>) {
        let Some(registered) = self.unregister(id) else {
            return;
        };
        let reason = error.clone().unwrap_or(Error::Stopped);
        registered.hooks.refuse(&reason);
        registered.hooks.ended(error.as_ref());
        registered.life.ended(reason);
    }

    fn start_failed(&self, id: SessionId, error: Error) {
        if let Some(registered) = self.unregister(id) {
            // Before the caller goes on: it still holds the hooks, so whatever
            // of the application they hold is dropped there and not here.
            drop(registered.hooks);
            registered.life.ended(error);
        }
    }

    fn unregister(&self, id: SessionId) -> Option<Ended> {
        let registered = lock(&self.inbox).registered.remove(&id)?;
        drop(registered.reservation);
        Some(Ended {
            hooks: registered.hooks,
            life: registered.life,
        })
    }

    /// Ends the worker with every session on it: after a trap (then on the
    /// stopped thread, which never runs again) or a failure of its loop.
    fn fail(&self, error: &Error) {
        if let Some(pool) = self.pool.upgrade() {
            pool.quarantine(self.worker);
        }
        let (commands, registered) = {
            let mut inbox = lock(&self.inbox);
            inbox.closed = true;
            (
                std::mem::take(&mut inbox.commands),
                std::mem::take(&mut inbox.registered),
            )
        };
        // With the sockets of the sessions that had not started.
        drop(commands);
        for session in registered.values() {
            session.hooks.close_sockets();
        }
        // Everybody who waits goes on before the first event handler runs: that
        // one may wait for them.
        for session in registered.values() {
            session.hooks.refuse(error);
            session.life.ended(error.clone());
        }
        for session in registered.into_values() {
            drop(session.reservation);
            session.hooks.ended(Some(error));
        }
    }
}

struct Ended {
    hooks: Arc<dyn Hooks>,
    life: Arc<Life>,
}

/// A running session for the threads outside.
pub(crate) struct SessionHandle {
    mailbox: Arc<Mailbox>,
    id: SessionId,
    life: Arc<Life>,
}

impl SessionHandle {
    pub(crate) fn wait_started(&self) -> Result<(), Error> {
        self.life.wait(|state| state.started.clone())
    }

    /// Asks for a [`Session::turn`].
    pub(crate) fn wake(&self) {
        self.mailbox.send(Command::Turn(self.id));
    }

    /// Ends the session and waits until its sockets are closed and its place is
    /// free. On a worker it only asks for the end.
    pub(crate) fn stop(&self) {
        self.mailbox.send(Command::Stop(self.id));
        if !on_worker() {
            self.life.wait(|state| state.ended.then_some(()));
        }
    }

    #[cfg(test)]
    pub(crate) fn worker(&self) -> usize {
        self.mailbox.worker
    }

    /// Whether the session has not ended yet, whatever was already asked of it.
    #[cfg(test)]
    pub(crate) fn is_running(&self) -> bool {
        !lock(&self.life.state).ended
    }

    /// Sessions the worker knows of, also those that wait for their start.
    #[cfg(test)]
    pub(crate) fn registered(&self) -> usize {
        lock(&self.mailbox.inbox).registered.len()
    }

    #[cfg(test)]
    pub(crate) fn panic_loop(&self) {
        self.mailbox.send(Command::PanicLoop);
    }
}

/// Starts the thread of a worker.
pub(crate) fn spawn(pool: Weak<Inner>, worker: usize) -> io::Result<Arc<Mailbox>> {
    let poll = Poll::new()?;
    let mailbox = Arc::new(Mailbox {
        pool,
        worker,
        inbox: Mutex::default(),
        waker: Waker::new(poll.registry(), WAKER)?,
    });
    thread::Builder::new().name("werift-worker".into()).spawn({
        let mailbox = mailbox.clone();
        move || run(&mailbox, poll)
    })?;
    Ok(mailbox)
}

fn run(mailbox: &Arc<Mailbox>, poll: Poll) {
    ON_WORKER.set(true);
    let on_trap = {
        let mailbox = mailbox.clone();
        Arc::new(move |message: &str| mailbox.fail(&Error::Trapped(message.into())))
    };
    // Kept for the life of the thread: dropping the last handle would reset the
    // instance.
    let library = match Library::load_with(on_trap) {
        Ok(library) => library,
        Err(error) => return mailbox.fail(&error),
    };
    let mut worker = Worker {
        mailbox,
        library: &library,
        sessions: BTreeMap::new(),
        ready: VecDeque::new(),
        sockets: Sockets {
            poll,
            next_token: WAKER.0 + 1,
            owners: HashMap::new(),
        },
        batch: RecvBatch::new(),
    };
    let result = catch_unwind(AssertUnwindSafe(|| worker.run())).unwrap_or(Err(Error::Panicked));
    // Frees what is left while its owners can still do it.
    let _ = catch_unwind(AssertUnwindSafe(|| drop(worker)));
    match result {
        Ok(()) => lock(&mailbox.inbox).closed = true,
        Err(error) => mailbox.fail(&error),
    }
}

struct Sockets {
    poll: Poll,
    /// Only grows: a late event of a closed socket reaches no other one.
    next_token: usize,
    owners: HashMap<Token, SessionId>,
}

/// What a worker lends to the session it runs.
pub(crate) struct Io<'a> {
    session: SessionId,
    sockets: &'a mut Sockets,
    /// Receive buffers, shared by the sessions.
    pub(crate) batch: &'a mut RecvBatch,
}

impl Io<'_> {
    /// Reports the socket to [`Session::socket_ready`] when it gets readable.
    pub(crate) fn register(&mut self, socket: &mut impl Source) -> io::Result<Token> {
        let token = Token(self.sockets.next_token);
        self.sockets
            .poll
            .registry()
            .register(socket, token, Interest::READABLE)?;
        self.sockets.next_token += 1;
        self.sockets.owners.insert(token, self.session);
        Ok(token)
    }

    pub(crate) fn deregister(&mut self, socket: &mut impl Source, token: Token) {
        let _ = self.sockets.poll.registry().deregister(socket);
        self.sockets.owners.remove(&token);
    }
}

struct Running {
    session: Box<dyn Session>,
    /// Is in `Worker::ready`.
    queued: bool,
    deadline: Option<Instant>,
}

struct Worker<'a> {
    mailbox: &'a Mailbox,
    library: &'a Library,
    sessions: BTreeMap<SessionId, Running>,
    /// Sessions that wait for a turn, in order.
    ready: VecDeque<SessionId>,
    sockets: Sockets,
    batch: RecvBatch,
}

impl Worker<'_> {
    fn run(&mut self) -> Result<(), Error> {
        let mut events = Events::with_capacity(128);
        loop {
            // Commands of the last round that are left woke nobody.
            let idle = self.ready.is_empty() && lock(&self.mailbox.inbox).commands.is_empty();
            let timeout = if idle {
                let next = self.sessions.values().filter_map(|s| s.deadline).min();
                next.map(|at| at.saturating_duration_since(Instant::now()))
            } else {
                Some(Duration::ZERO)
            };
            match self.sockets.poll.poll(&mut events, timeout) {
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                result => result?,
            }
            for event in &events {
                let Some(&id) = self.sockets.owners.get(&event.token()) else {
                    // The waker, or a socket closed after the event was reported.
                    continue;
                };
                if let Some(running) = self.sessions.get_mut(&id) {
                    running.session.socket_ready(event.token());
                    self.queue(id);
                }
            }
            for _ in 0..COMMANDS_PER_ROUND {
                let command = lock(&self.mailbox.inbox).commands.pop_front();
                match command {
                    None => break,
                    Some(Command::Start(id, start)) => self.start(id, start),
                    Some(Command::Turn(id)) => self.queue(id),
                    Some(Command::Stop(id)) => self.end(id, None),
                    Some(Command::Exit) => return Ok(()),
                    #[cfg(test)]
                    Some(Command::PanicLoop) => panic!("injected panic of the loop"),
                }
            }
            // One turn each, then their timers: both go on under any load, also
            // under one of starts and stops.
            for _ in 0..self.ready.len() {
                let Some(id) = self.ready.pop_front() else { break };
                let more = self.with(id, |session, io| session.turn(io));
                if let Some(running) = self.sessions.get_mut(&id) {
                    running.queued = false;
                    if more == Some(true) {
                        self.queue(id);
                    }
                }
            }
            let now = Instant::now();
            let due = |running: &Running| running.deadline.is_some_and(|at| at <= now);
            let due: Vec<_> = self
                .sessions
                .iter()
                .filter(|(_, running)| due(running))
                .map(|(id, _)| *id)
                .collect();
            for id in due {
                self.with(id, |session, io| session.timer(io));
            }
        }
    }

    fn queue(&mut self, id: SessionId) {
        if let Some(running) = self.sessions.get_mut(&id) {
            if !running.queued {
                running.queued = true;
                self.ready.push_back(id);
            }
        }
    }

    fn start(&mut self, id: SessionId, start: Start) {
        let mut io = Io {
            session: id,
            sockets: &mut self.sockets,
            batch: &mut self.batch,
        };
        let result = catch_unwind(AssertUnwindSafe(|| {
            let session = start(self.library, &mut io)?;
            let deadline = session.deadline();
            Ok((session, deadline))
        }));
        match result.unwrap_or(Err(Error::Panicked)) {
            Ok((session, deadline)) => {
                let running = Running {
                    session,
                    queued: false,
                    deadline,
                };
                self.sessions.insert(id, running);
                let life = lock(&self.mailbox.inbox)
                    .registered
                    .get(&id)
                    .map(|registered| registered.life.clone());
                if let Some(life) = life {
                    life.started(Ok(()));
                }
            }
            Err(error) => {
                self.sockets.owners.retain(|_, owner| *owner != id);
                self.mailbox.start_failed(id, error);
            }
        }
    }

    /// Runs a part of a session, which ends when that fails.
    fn with<T>(
        &mut self,
        id: SessionId,
        body: impl FnOnce(&mut dyn Session, &mut Io<'_>) -> Result<T, Error>,
    ) -> Option<T> {
        let running = self.sessions.get_mut(&id)?;
        let mut io = Io {
            session: id,
            sockets: &mut self.sockets,
            batch: &mut self.batch,
        };
        let result = catch_unwind(AssertUnwindSafe(|| {
            let result = body(&mut *running.session, &mut io)?;
            running.deadline = running.session.deadline();
            Ok(result)
        }));
        match result.unwrap_or(Err(Error::Panicked)) {
            Ok(result) => Some(result),
            Err(error) => {
                self.end(id, Some(error));
                None
            }
        }
    }

    fn end(&mut self, id: SessionId, error: Option<Error>) {
        let Some(running) = self.sessions.remove(&id) else {
            return;
        };
        // The panic hook has printed the message.
        let _ = catch_unwind(AssertUnwindSafe(|| drop(running)));
        self.sockets.owners.retain(|_, owner| *owner != id);
        self.mailbox.finish(id, error);
    }
}

#[cfg(test)]
mod tests;
