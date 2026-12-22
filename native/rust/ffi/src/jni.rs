//! JNI functions of the Kotlin object `werift.NativeData`. Buffers are direct
//! `ByteBuffer`s, read and written in place; the rest is [`crate::capi`].

use std::ptr;

use jni_sys::{jclass, jdouble, jint, jlong, jobject, JNIEnv};

use crate::capi;
use crate::session::{SrtpSession, TurnSession};

/// Address and capacity (in elements) of a direct buffer, limited to `len`. A
/// buffer that is not direct, or not aligned for `T`, gives a length of 0.
///
/// # Safety
/// `env` and `buffer` must be the arguments of the current JNI call.
unsafe fn buffer<T>(env: *mut JNIEnv, buffer: jobject, len: jint) -> (*mut T, usize) {
    // SAFETY: the caller's contract; the functions exist since JNI 1.4.
    let (data, capacity) = unsafe {
        let functions = &(**env).v1_4;
        (
            (functions.GetDirectBufferAddress)(env, buffer).cast::<T>(),
            (functions.GetDirectBufferCapacity)(env, buffer),
        )
    };
    if data.is_null() || !data.is_aligned() || capacity < 0 {
        return (ptr::null_mut(), 0);
    }
    (data, usize::try_from(len).unwrap_or(0).min(capacity as usize))
}

/// # Safety
/// Called by the JVM.
#[no_mangle]
pub unsafe extern "system" fn Java_werift_NativeData_lastError(
    env: *mut JNIEnv,
    _class: jclass,
    out: jobject,
) -> jint {
    // SAFETY: JNI arguments; the buffer stays valid during the call.
    unsafe {
        let (data, len) = buffer(env, out, jint::MAX);
        capi::weriftrs_last_error(data, len) as jint
    }
}

/// # Safety
/// Called by the JVM.
#[no_mangle]
pub unsafe extern "system" fn Java_werift_NativeData_turnNew(
    env: *mut JNIEnv,
    _class: jclass,
    config: jobject,
    config_len: jint,
) -> jlong {
    // SAFETY: JNI arguments; the buffer stays valid during the call.
    unsafe {
        let (data, len) = buffer(env, config, config_len);
        capi::weriftrs_turn_new(data, len) as jlong
    }
}

/// # Safety
/// Called by the JVM. `session` must come from `turnNew` and not be freed; the
/// buffers must be distinct.
#[no_mangle]
pub unsafe extern "system" fn Java_werift_NativeData_turnStep(
    env: *mut JNIEnv,
    _class: jclass,
    session: jlong,
    now_ms: jdouble,
    inputs: jobject,
    inputs_len: jint,
    out: jobject,
) -> jlong {
    // SAFETY: JNI arguments; the buffers stay valid during the call.
    unsafe {
        let (inputs, inputs_len) = buffer(env, inputs, inputs_len);
        let (out, capacity) = buffer(env, out, jint::MAX);
        capi::weriftrs_turn_step(
            session as *mut TurnSession,
            now_ms,
            inputs,
            inputs_len,
            out,
            capacity,
        )
    }
}

/// # Safety
/// See `turnStep`.
#[no_mangle]
pub unsafe extern "system" fn Java_werift_NativeData_turnTake(
    env: *mut JNIEnv,
    _class: jclass,
    session: jlong,
    out: jobject,
) -> jlong {
    // SAFETY: JNI arguments; the buffer stays valid during the call.
    unsafe {
        let (out, capacity) = buffer(env, out, jint::MAX);
        capi::weriftrs_turn_take(session as *mut TurnSession, out, capacity)
    }
}

/// # Safety
/// See `turnStep`.
#[no_mangle]
pub unsafe extern "system" fn Java_werift_NativeData_turnNextTimeout(
    _env: *mut JNIEnv,
    _class: jclass,
    session: jlong,
) -> jdouble {
    // SAFETY: the caller's contract.
    unsafe { capi::weriftrs_turn_next_timeout(session as *mut TurnSession) }
}

/// # Safety
/// See `turnStep`.
#[no_mangle]
pub unsafe extern "system" fn Java_werift_NativeData_turnFree(
    _env: *mut JNIEnv,
    _class: jclass,
    session: jlong,
) -> jlong {
    // SAFETY: the caller's contract.
    unsafe { capi::weriftrs_turn_free(session as *mut TurnSession) }
}

/// # Safety
/// Called by the JVM.
#[no_mangle]
pub unsafe extern "system" fn Java_werift_NativeData_srtpNew(
    env: *mut JNIEnv,
    _class: jclass,
    profile: jint,
    keys: jobject,
    keys_len: jint,
) -> jlong {
    // SAFETY: JNI arguments; the buffer stays valid during the call.
    unsafe {
        let (data, len) = buffer(env, keys, keys_len);
        capi::weriftrs_srtp_new(profile as u32, data, len) as jlong
    }
}

/// # Safety
/// Called by the JVM. `session` must come from `srtpNew` and not be freed; the
/// buffers must be distinct.
#[no_mangle]
pub unsafe extern "system" fn Java_werift_NativeData_srtpProcess(
    env: *mut JNIEnv,
    _class: jclass,
    session: jlong,
    operation: jint,
    packets: jobject,
    stride: jint,
    lengths: jobject,
    count: jint,
) -> jlong {
    // SAFETY: JNI arguments; the buffers stay valid during the call.
    unsafe {
        let (packets, packets_len) = buffer(env, packets, jint::MAX);
        let (lengths, count) = buffer(env, lengths, count);
        capi::weriftrs_srtp_process(
            session as *mut SrtpSession,
            operation as u32,
            packets,
            packets_len,
            usize::try_from(stride).unwrap_or(0),
            lengths,
            count,
        )
    }
}

/// # Safety
/// See `srtpProcess`.
#[no_mangle]
pub unsafe extern "system" fn Java_werift_NativeData_srtpFree(
    _env: *mut JNIEnv,
    _class: jclass,
    session: jlong,
) -> jlong {
    // SAFETY: the caller's contract.
    unsafe { capi::weriftrs_srtp_free(session as *mut SrtpSession) }
}
