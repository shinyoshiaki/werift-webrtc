//! What the unit tests share.

use crate::error::Error;
use crate::generated::ffi;

/// Breaks the ABI contract with an impossible length: a fatal trap.
pub(crate) fn trap() -> Result<(), Error> {
    // SAFETY: the library checks the length before it reads the pointer.
    unsafe { ffi::werift_turn_new(std::ptr::null(), i64::MAX) };
    unreachable!("the sink does not return");
}
