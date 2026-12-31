//! The scriptc library instance of the calling thread.

use std::cell::RefCell;
use std::ffi::c_void;
use std::marker::PhantomData;
use std::rc::{Rc, Weak};
use std::sync::Arc;
use std::{ptr, slice, thread};

use crate::error::Error;
use crate::generated::ffi;

/// Told about a fatal trap on the trapping thread, before that thread stops
/// for good. It must not call the library.
pub(crate) type TrapHandler = Arc<dyn Fn(&str) + Send + Sync>;

thread_local! {
    static CURRENT: RefCell<Weak<Instance>> = const { RefCell::new(Weak::new()) };
    static TRAP_HANDLER: RefCell<Option<TrapHandler>> = const { RefCell::new(None) };
}

struct Instance {
    /// The instance belongs to this thread: neither `Send` nor `Sync`.
    _not_send: PhantomData<*mut ()>,
}

impl Drop for Instance {
    fn drop(&mut self) {
        // SAFETY: runs on the thread of the instance (`!Send`). `init` drops
        // every session and result.
        unsafe { ffi::werift_init() };
    }
}

/// Handle of the library instance of this thread. Sessions keep it alive.
///
/// A thread has one instance, and only that thread can use it: the type is not
/// `Send`, so moving it (or a session) to another thread does not compile.
///
/// ```compile_fail
/// let library = werift::Library::load().unwrap();
/// std::thread::spawn(move || drop(library));
/// ```
///
/// When the library hits a fatal trap (an internal error, not a rejected
/// input), the calling thread stops for good, because returning would abort
/// the process. Do not call it from a UI thread or a shared thread pool;
/// [`crate::TurnServerDriver`] and [`crate::UdpTurnServer`] run it on the
/// workers of a [`crate::WorkerPool`]. An ended thread leaves the memory of its
/// instance behind (about 51 KiB; 123 KiB with the feature `sctp`), so keep the
/// threads that use it.
#[derive(Clone)]
pub struct Library {
    _instance: Rc<Instance>,
}

impl Library {
    /// Starts the instance of the calling thread.
    pub fn load() -> Result<Self, Error> {
        Self::load_with(Arc::new(|message| {
            eprintln!("werift: fatal trap, stopping this thread: {message}");
        }))
    }

    /// The instance of the calling thread, started if there is none.
    pub fn current() -> Result<Self, Error> {
        match CURRENT.with_borrow(Weak::upgrade) {
            Some(instance) => Ok(Self { _instance: instance }),
            None => Self::load(),
        }
    }

    pub(crate) fn load_with(on_trap: TrapHandler) -> Result<Self, Error> {
        if CURRENT.with_borrow(Weak::upgrade).is_some() {
            return Err(Error::AlreadyLoaded);
        }
        TRAP_HANDLER.set(Some(on_trap));
        // SAFETY: the archive is built with `abi.instance_per_thread`, so this
        // thread is the only one that enters its instance. The sink takes no context.
        unsafe {
            ffi::werift_sink(Some(sink), ptr::null_mut());
            ffi::werift_init();
        }
        let library = Self {
            _instance: Rc::new(Instance {
                _not_send: PhantomData,
            }),
        };
        // SAFETY: the signature of a `string` result.
        let actual = unsafe { library.read_buffer(|out, len| ffi::werift_schema_hash(out, len), text) };
        if actual != ffi::SCHEMA_HASH {
            return Err(Error::SchemaMismatch {
                expected: ffi::SCHEMA_HASH,
                actual,
            });
        }
        CURRENT.set(Rc::downgrade(&library._instance));
        Ok(library)
    }

    pub(crate) fn last_error(&self) -> String {
        // SAFETY: the signature of a `string` result.
        unsafe { self.read_buffer(|out, len| ffi::werift_last_error(out, len), text) }
    }

    /// Runs an export with a `string` / `bytes` result, lets `read` see the
    /// result and releases it.
    ///
    /// # Safety
    /// `call` must pass both pointers to such an export and nothing else. `read`
    /// must not enter the library, and so must not run code of the caller: the
    /// `werift_reset` of a nested call would release the bytes it reads.
    pub(crate) unsafe fn read_buffer<T>(
        &self,
        call: impl FnOnce(*mut *const u8, *mut i64),
        read: impl FnOnce(&[u8]) -> T,
    ) -> T {
        let mut data = ptr::null();
        let mut len = 0i64;
        call(&mut data, &mut len);
        let result = if len > 0 && !data.is_null() {
            // SAFETY: the library returned `len` initialized bytes that stay
            // valid until `werift_reset`.
            read(unsafe { slice::from_raw_parts(data, len as usize) })
        } else {
            read(&[])
        };
        // SAFETY: `read` returned, and its closure cannot keep the borrow.
        unsafe { ffi::werift_reset() };
        result
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// Receives a fatal trap. The process aborts when a sink returns, so this one
/// reports the trap and keeps its thread parked.
unsafe extern "C" fn sink(_ctx: *mut c_void, msg: *const u8, msg_len: usize, _address: u64) {
    // SAFETY: the runtime passes a message that is valid during the call.
    let raw = unsafe { slice::from_raw_parts(msg, msg_len) };
    // 0x01 text 0x1F code 0x1F symbol [0x1F remediation]
    let message = String::from_utf8_lossy(raw.strip_prefix(b"\x01").unwrap_or(raw)).replace('\x1f', " ");
    let handler = TRAP_HANDLER.with(|slot| slot.try_borrow_mut().ok().and_then(|mut h| h.take()));
    if let Some(handler) = handler {
        // A panic must not unwind into the library.
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handler(message.trim())));
    }
    loop {
        thread::park();
    }
}
