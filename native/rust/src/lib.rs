//! Native library of werift.
//!
//! The protocol code is TypeScript from `packages/*/src`, compiled to a static
//! archive with `scriptc build --lib` (`native/entry.mts`). This crate adds the
//! parts that code leaves out: threads and I/O.
//!
//! - [`Library`] + [`TurnServer`]: the protocol on the calling thread.
//! - [`TurnServerDriver`]: the same on a thread of its own, for any thread.

mod driver;
mod error;
/// Generated declarations of the scriptc archive and of its byte encoding.
#[doc(hidden)]
pub mod generated;
mod library;
mod turn;
mod wire;

pub use driver::TurnServerDriver;
pub use error::Error;
pub use generated::schema::{
    Address, Transport, TurnConfig, TurnCredential, TurnIgnoreReason, TurnInput, TurnOutput,
};
pub use library::Library;
pub use turn::{outputs, TurnServer};
pub use wire::{DecodeError, Reader};
