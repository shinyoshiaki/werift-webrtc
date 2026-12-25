//! Entry points of the `werift` crate for other languages.
//!
//! - [`control`] (UniFFI): create, start and stop servers, events, statistics.
//! - [`capi`] (C, `native/include/weriftrs.h`, for Swift) and [`jni`] (Kotlin):
//!   packets in batches, encoded as `native/schema.json` defines.

mod capi;
mod control;
mod jni;
mod session;

uniffi::setup_scaffolding!();
