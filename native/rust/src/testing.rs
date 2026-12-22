//! What the unit tests share.

use std::cell::Cell;

use crate::error::Error;
use crate::generated::ffi;

/// Breaks the ABI contract with an impossible length: a fatal trap.
pub(crate) fn trap() -> Result<(), Error> {
    // SAFETY: the library checks the length before it reads the pointer.
    unsafe { ffi::werift_turn_new(std::ptr::null(), i64::MAX) };
    unreachable!("the sink does not return");
}

thread_local! {
    static NEXT_TIMEOUT_TRAPS: Cell<bool> = const { Cell::new(false) };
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
