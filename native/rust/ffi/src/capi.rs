//! C functions for packets, declared in `native/include/weriftrs.h`. The JNI
//! functions call these, so both languages share one behavior.

use std::cell::RefCell;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::{ptr, slice, thread};

use crate::session::{SessionError, SrtpSession, ThreadBound, TurnSession};

const FAILED: i64 = -1;
const WRONG_THREAD: i64 = -2;

thread_local! {
    static LAST_ERROR: RefCell<String> = const { RefCell::new(String::new()) };
}

fn fail(error: &SessionError) -> i64 {
    let (code, message) = match error {
        SessionError::WrongThread => (WRONG_THREAD, "the session belongs to another thread".into()),
        SessionError::Library(error) => (FAILED, error.to_string()),
    };
    LAST_ERROR.set(message);
    code
}

/// Runs `body`; an error or a panic becomes a code and the last error.
fn guard<T>(failed: impl FnOnce(i64) -> T, body: impl FnOnce() -> Result<T, SessionError>) -> T {
    match catch_unwind(AssertUnwindSafe(body)) {
        Ok(Ok(value)) => value,
        Ok(Err(error)) => failed(fail(&error)),
        Err(_) => {
            // The panic hook has printed the message.
            LAST_ERROR.set("internal error (panic)".into());
            failed(FAILED)
        }
    }
}

/// # Safety
/// `data` must be valid for reads of `len` bytes, or `len` must be 0.
unsafe fn input<'a>(data: *const u8, len: usize) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        // SAFETY: the caller's contract.
        unsafe { slice::from_raw_parts(data, len) }
    }
}

/// # Safety
/// `data` must be aligned and valid for writes of `len` items, or `len` must
/// be 0.
unsafe fn output<'a, T>(data: *mut T, len: usize) -> &'a mut [T] {
    if len == 0 {
        &mut []
    } else {
        // SAFETY: the caller's contract. Writing never exposes old contents.
        unsafe { slice::from_raw_parts_mut(data, len) }
    }
}

/// Checks the thread before any exclusive borrow of the session exists.
///
/// # Safety
/// `session` must come from the function that makes a `T` and not be freed.
unsafe fn exclusive<'a, T: ThreadBound>(session: *mut T) -> Result<&'a mut T, SessionError> {
    // SAFETY: the thread of a session never changes.
    if unsafe { &*session }.thread() != thread::current().id() {
        return Err(SessionError::WrongThread);
    }
    // SAFETY: only this thread gets here, and it runs one call at a time.
    Ok(unsafe { &mut *session })
}

/// # Safety
/// See `weriftrs.h`.
#[no_mangle]
pub unsafe extern "C" fn weriftrs_last_error(out: *mut u8, capacity: usize) -> usize {
    LAST_ERROR.with_borrow(|message| {
        // SAFETY: the caller's contract.
        if let Some(out) = unsafe { output(out, capacity) }.get_mut(..message.len()) {
            out.copy_from_slice(message.as_bytes());
        }
        message.len()
    })
}

/// # Safety
/// See `weriftrs.h`.
#[no_mangle]
pub unsafe extern "C" fn weriftrs_turn_new(config: *const u8, config_len: usize) -> *mut TurnSession {
    guard(
        |_| ptr::null_mut(),
        || {
            // SAFETY: the caller's contract.
            let config = unsafe { input(config, config_len) };
            Ok(Box::into_raw(Box::new(TurnSession::new(config)?)))
        },
    )
}

/// # Safety
/// See `weriftrs.h`.
#[no_mangle]
pub unsafe extern "C" fn weriftrs_turn_step(
    session: *mut TurnSession,
    now_ms: f64,
    inputs: *const u8,
    inputs_len: usize,
    out: *mut u8,
    out_capacity: usize,
) -> i64 {
    guard(
        |code| code,
        || {
            // SAFETY: the caller's contract; the buffers do not overlap.
            let (session, inputs, out) = unsafe {
                (
                    exclusive(session)?,
                    input(inputs, inputs_len),
                    output(out, out_capacity),
                )
            };
            Ok(session.step(now_ms, inputs, out)? as i64)
        },
    )
}

/// # Safety
/// See `weriftrs.h`.
#[no_mangle]
pub unsafe extern "C" fn weriftrs_turn_take(session: *mut TurnSession, out: *mut u8, capacity: usize) -> i64 {
    guard(
        |code| code,
        || {
            // SAFETY: the caller's contract.
            let (session, out) = unsafe { (exclusive(session)?, output(out, capacity)) };
            Ok(session.take(out) as i64)
        },
    )
}

/// # Safety
/// See `weriftrs.h`.
#[no_mangle]
pub unsafe extern "C" fn weriftrs_turn_next_timeout(session: *mut TurnSession) -> f64 {
    guard(
        |code| code as f64,
        || {
            // SAFETY: the caller's contract.
            Ok(unsafe { exclusive(session)? }
                .next_timeout()
                .unwrap_or(f64::INFINITY))
        },
    )
}

/// # Safety
/// See `weriftrs.h`.
#[no_mangle]
pub unsafe extern "C" fn weriftrs_turn_free(session: *mut TurnSession) -> i64 {
    // SAFETY: the caller's contract.
    unsafe { free(session) }
}

/// # Safety
/// See [`exclusive`]; NULL is fine.
unsafe fn free<T: ThreadBound>(session: *mut T) -> i64 {
    if session.is_null() {
        return 0;
    }
    guard(
        |code| code,
        || {
            // SAFETY: the caller's contract; the pointer came from `Box::into_raw`.
            drop(unsafe { Box::from_raw(exclusive(session)?) });
            Ok(0)
        },
    )
}

/// # Safety
/// See `weriftrs.h`.
#[no_mangle]
pub unsafe extern "C" fn weriftrs_srtp_new(
    profile: u32,
    keys: *const u8,
    keys_len: usize,
) -> *mut SrtpSession {
    guard(
        |_| ptr::null_mut(),
        || {
            // SAFETY: the caller's contract.
            let keys = unsafe { input(keys, keys_len) };
            Ok(Box::into_raw(Box::new(SrtpSession::new(profile, keys)?)))
        },
    )
}

/// # Safety
/// See `weriftrs.h`.
#[no_mangle]
pub unsafe extern "C" fn weriftrs_srtp_process(
    session: *mut SrtpSession,
    operation: u32,
    packets: *mut u8,
    packets_len: usize,
    stride: usize,
    lengths: *mut i32,
    count: usize,
) -> i64 {
    guard(
        |code| code,
        || {
            // SAFETY: the caller's contract; the buffers do not overlap.
            let (session, packets, lengths) = unsafe {
                (
                    exclusive(session)?,
                    output(packets, packets_len),
                    output(lengths, count),
                )
            };
            Ok(session.process(operation, packets, stride, lengths)? as i64)
        },
    )
}

/// # Safety
/// See `weriftrs.h`.
#[no_mangle]
pub unsafe extern "C" fn weriftrs_srtp_free(session: *mut SrtpSession) -> i64 {
    // SAFETY: the caller's contract.
    unsafe { free(session) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn last_error() -> String {
        let mut out = [0; 200];
        // SAFETY: a live buffer.
        let len = unsafe { weriftrs_last_error(out.as_mut_ptr(), out.len()) };
        String::from_utf8(out[..len].to_vec()).unwrap()
    }

    fn new_session() -> *mut TurnSession {
        let config = crate::control::encode_turn_server_config(crate::control::tests::config());
        // SAFETY: a live buffer.
        unsafe { weriftrs_turn_new(config.as_ptr(), config.len()) }
    }

    /// A Binding request from 192.0.2.1:7 as an encoded input.
    fn binding() -> Vec<u8> {
        let mut data = vec![0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42];
        data.extend([7; 12]);
        let mut out = Vec::new();
        werift::TurnInput::ClientData {
            transport: werift::Transport::Udp,
            address: werift::Address {
                ip: "192.0.2.1",
                port: 7,
            },
            data: &data,
        }
        .write(&mut out);
        out
    }

    #[test]
    fn outputs_wait_for_a_buffer_that_holds_them() {
        // Arrange
        let session = new_session();
        assert!(!session.is_null(), "{}", last_error());
        let inputs = binding().repeat(2);
        let mut out = [0; 1000];
        // SAFETY: live buffers and a live session throughout.
        unsafe {
            // Act: 入り切らない buffer では、必要な大きさだけが返る
            let needed =
                weriftrs_turn_step(session, 1.0, inputs.as_ptr(), inputs.len(), out.as_mut_ptr(), 10);
            // Assert: 必要な大きさが返り、buffer は書き換わらない
            assert!(needed > 10);
            assert_eq!(out[..10], [0; 10]);
            // Act: 足りる buffer で受け取る
            assert_eq!(weriftrs_turn_take(session, out.as_mut_ptr(), out.len()), needed);
            // Assert: 2 件とも応答で、2 回目の取り出しは空
            let count = werift::outputs(&out[..needed as usize])
                .filter(|o| matches!(o, Ok(werift::TurnOutput::SendClient { .. })))
                .count();
            assert_eq!(count, 2);
            assert_eq!(weriftrs_turn_take(session, out.as_mut_ptr(), out.len()), 0);
            assert_eq!(weriftrs_turn_next_timeout(session), f64::INFINITY);
            assert_eq!(weriftrs_turn_free(session), 0);
        }
    }

    #[test]
    fn errors_are_codes_with_a_message() {
        // Arrange
        let session = new_session();
        let mut inputs = binding();
        inputs.extend([0xff]);
        let mut out = [0; 1000];
        // SAFETY: live buffers and a live session throughout.
        unsafe {
            // Act: 2 件目が壊れた batch
            let code = weriftrs_turn_step(
                session,
                1.0,
                inputs.as_ptr(),
                inputs.len(),
                out.as_mut_ptr(),
                out.len(),
            );
            // Assert: 失敗の前の出力は残っている
            assert_eq!(
                (code, last_error().as_str()),
                (FAILED, "invalid value in encoding")
            );
            assert!(weriftrs_turn_take(session, out.as_mut_ptr(), out.len()) > 0);
            // Act / Assert: 別の thread からは使えず、解放もできない
            let address = session as usize;
            std::thread::spawn(move || {
                let session = address as *mut TurnSession;
                assert_eq!(weriftrs_turn_next_timeout(session), WRONG_THREAD as f64);
                assert_eq!(weriftrs_turn_free(session), WRONG_THREAD);
                assert_eq!(last_error(), "the session belongs to another thread");
            })
            .join()
            .unwrap();
            assert_eq!(weriftrs_turn_free(session), 0);
            // Act / Assert: 壊れた設定
            assert!(weriftrs_turn_new([0u8; 3].as_ptr(), 3).is_null());
            assert_eq!(last_error(), "truncated encoding");
        }
    }

    #[test]
    fn srtp_packets_are_replaced_in_place() {
        // Arrange: 送信と受信に同じ鍵を使う session と、2 件分の buffer
        const STRIDE: usize = 64;
        let keys = [5; 56];
        let mut packets = [0; 2 * STRIDE];
        let plain = [0x80, 96, 0, 1, 0, 0, 0, 0, 0, 0, 0, 9, 1, 2, 3];
        packets[..plain.len()].copy_from_slice(&plain);
        let mut lengths = [plain.len() as i32, 3];
        // SAFETY: live buffers and a live session throughout.
        unsafe {
            let session = weriftrs_srtp_new(7, keys.as_ptr(), keys.len());
            assert!(!session.is_null(), "{}", last_error());
            let mut process = |operation, stride, lengths: &mut [i32]| {
                weriftrs_srtp_process(
                    session,
                    operation,
                    packets.as_mut_ptr(),
                    packets.len(),
                    stride,
                    lengths.as_mut_ptr(),
                    lengths.len(),
                )
            };
            // Act / Assert: 1 件目は tag の分だけ伸び、短すぎる 2 件目だけが失敗する
            assert_eq!(process(0, STRIDE, &mut lengths), 1);
            assert_eq!(lengths, [plain.len() as i32 + 16, -1]);
            assert_eq!(process(1, STRIDE, &mut lengths), 1);
            assert_eq!(lengths, [plain.len() as i32, -1]);
            // Act / Assert: 知らない操作、入らない件数、別の profile の鍵
            assert_eq!(process(4, STRIDE, &mut lengths), FAILED);
            assert_eq!(last_error(), "invalid argument");
            assert_eq!(process(0, STRIDE + 1, &mut lengths), FAILED);
            assert_eq!(weriftrs_srtp_free(session), 0);
            assert_eq!(packets[..plain.len()], plain);
            assert!(weriftrs_srtp_new(1, keys.as_ptr(), keys.len()).is_null());
            assert_eq!(
                last_error(),
                "invalid configuration: invalid SRTP master key or salt length"
            );
        }
    }

    #[test]
    fn a_panic_does_not_leave_the_function() {
        // Act: guard の中で panic させる
        let code = guard(|code| code, || panic!("test"));
        // Assert: 失敗のコードと理由になる
        assert_eq!((code, last_error().as_str()), (FAILED, "internal error (panic)"));
    }
}
