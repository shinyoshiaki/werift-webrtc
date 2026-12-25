//! Crypto the library asks for through its callbacks: key derivation and, later,
//! handshakes. Packets never take this way (8.5 D2 of the follow-up plan).

use std::cell::{Cell, RefCell};
use std::ffi::c_void;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::{ptr, slice};

use aws_lc_rs::cipher::{EncryptingKey, UnboundCipherKey, AES_128};

use crate::generated::ffi;
use crate::generated::schema::HostCryptoOperation;

const FAILED: f64 = -1.0;
/// A result is read in pieces an `f64` holds exactly.
const PIECE: usize = 6;

thread_local! {
    /// The result of the last operation, until the library has read it.
    static RESULT: RefCell<[u8; 16]> = const { RefCell::new([0; 16]) };
    static CALLS: Cell<u64> = const { Cell::new(0) };
}

/// How often the library asked this thread for crypto. For the tests: it must
/// not move while packets are handled.
#[doc(hidden)]
pub fn host_crypto_calls() -> u64 {
    CALLS.get()
}

/// Registers the callbacks for the library instance of this thread.
pub(crate) fn register() {
    // SAFETY: both functions have the signature profile.json gives their name,
    // and they use no context.
    unsafe {
        ffi::werift_callback(
            ffi::HOST_CRYPTO.as_ptr(),
            crypto as ffi::HostCryptoFn as *const c_void,
            ptr::null_mut(),
        );
        ffi::werift_callback(
            ffi::HOST_CRYPTO_READ.as_ptr(),
            read as ffi::HostCryptoReadFn as *const c_void,
            ptr::null_mut(),
        );
    }
}

/// Wipes the last result.
pub(crate) fn clear() {
    RESULT.set([0; 16]);
}

unsafe extern "C" fn crypto(
    _ctx: *mut c_void,
    operation: u32,
    key: *const u8,
    key_len: i64,
    input: *const u8,
    input_len: i64,
) -> f64 {
    CALLS.set(CALLS.get() + 1);
    // SAFETY: the library lends both buffers for this call.
    let (key, input) = unsafe {
        (
            slice::from_raw_parts(key, key_len as usize),
            slice::from_raw_parts(input, input_len as usize),
        )
    };
    // A panic must not unwind into the library.
    catch_unwind(AssertUnwindSafe(|| run(operation, key, input)))
        .ok()
        .flatten()
        .map_or(FAILED, |len| len as f64)
}

fn run(operation: u32, key: &[u8], input: &[u8]) -> Option<usize> {
    match HostCryptoOperation::from_u8(operation.try_into().ok()?)? {
        HostCryptoOperation::Aes128Ecb => {
            let mut block: [u8; 16] = input.try_into().ok()?;
            let key = EncryptingKey::ecb(UnboundCipherKey::new(&AES_128, key).ok()?).ok()?;
            key.encrypt(&mut block).ok()?;
            RESULT.set(block);
            Some(block.len())
        }
    }
}

unsafe extern "C" fn read(_ctx: *mut c_void, offset: u32) -> f64 {
    CALLS.set(CALLS.get() + 1);
    RESULT.with_borrow(|result| {
        let rest = result.get(offset as usize..).unwrap_or(&[]);
        rest.iter()
            .take(PIECE)
            .fold(0.0, |value, byte| value * 256.0 + f64::from(*byte))
    })
}
