//! What the unit tests share.

#[path = "../tests/common/mod.rs"]
pub(crate) mod common;

use std::cell::{Cell, RefCell};
use std::num::NonZeroUsize;
use std::sync::mpsc::{channel, Sender};
use std::thread;
use std::time::Duration;

use crate::error::Error;
use crate::generated::ffi;
use crate::{TurnServerDriver, WorkerPool, WorkerPoolConfig};

pub(crate) use common::{config, Random};

/// How long a call may take before the tests say that it hangs.
pub(crate) const LIMIT: Duration = Duration::from_secs(20);

/// A pool of its own: a trap in the pool of the process would end the sessions
/// of other tests.
pub(crate) fn pool(max_workers: usize, max_replacements: usize) -> WorkerPool {
    WorkerPool::new(WorkerPoolConfig {
        max_workers: NonZeroUsize::new(max_workers).unwrap(),
        max_replacements,
    })
}

pub(crate) fn driver(pool: &WorkerPool) -> TurnServerDriver {
    TurnServerDriver::spawn_on(pool, &config()).unwrap()
}

/// Fails instead of hanging when `body` does not return.
pub(crate) fn within<T: Send + 'static>(what: &str, body: impl FnOnce() -> T + Send + 'static) -> T {
    let (done, result) = channel();
    thread::spawn(move || done.send(body()));
    result
        .recv_timeout(LIMIT)
        .unwrap_or_else(|_| panic!("{what} did not return"))
}

pub(crate) fn env(name: &str, default: u64) -> u64 {
    std::env::var(name).map_or(default, |value| value.parse().expect("a number"))
}

/// Breaks the ABI contract with an impossible length: a fatal trap.
pub(crate) fn trap() -> Result<(), Error> {
    // SAFETY: the library checks the length before it reads the pointer.
    unsafe { ffi::werift_turn_new(std::ptr::null(), i64::MAX) };
    unreachable!("the sink does not return");
}

thread_local! {
    static NEXT_TIMEOUT_TRAPS: Cell<bool> = const { Cell::new(false) };
    static AT_EXIT: RefCell<Option<Sender<()>>> = const { RefCell::new(None) };
}

/// Drops `sender` when this thread ends.
pub(crate) fn at_thread_exit(sender: Sender<()>) {
    AT_EXIT.set(Some(sender));
}

/// Makes the next `TurnServer::next_timeout` of this thread trap.
pub(crate) fn arm_next_timeout() {
    NEXT_TIMEOUT_TRAPS.set(true);
}

pub(crate) fn trap_if_armed() {
    if NEXT_TIMEOUT_TRAPS.take() {
        let _ = trap();
    }
}
