//! How the thread of a server ends, for the callers that wait for it.

use std::sync::{Condvar, Mutex, PoisonError};
use std::thread::JoinHandle;

/// Signalled once: when the thread ends, or when it traps. A trapped thread
/// stays parked for good, so joining it would never return.
#[derive(Default)]
pub(crate) struct Exit {
    trapped: Mutex<Option<bool>>,
    signalled: Condvar,
}

impl Exit {
    /// The first signal wins.
    pub(crate) fn signal(&self, trapped: bool) {
        self.trapped
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get_or_insert(trapped);
        self.signalled.notify_all();
    }

    /// Waits until the thread ended or trapped, and joins one that ended.
    /// Every caller returns only then. Never call it on that thread.
    pub(crate) fn join(&self, thread: &Mutex<Option<JoinHandle<()>>>) {
        let mut trapped = self.trapped.lock().unwrap_or_else(PoisonError::into_inner);
        while trapped.is_none() {
            trapped = self
                .signalled
                .wait(trapped)
                .unwrap_or_else(PoisonError::into_inner);
        }
        // Release it: shadowing would keep the guard while joining.
        let ended = *trapped != Some(true);
        drop(trapped);
        // Held while joining: the thread itself never takes it, and the other
        // callers have to wait for the end as well.
        let mut thread = thread.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(thread) = thread.take() {
            if ended {
                let _ = thread.join();
            }
        }
    }
}
