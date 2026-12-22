//! Native library of werift.
//!
//! The protocol code is TypeScript from `packages/*/src`, compiled to a static
//! archive with `scriptc build --lib` (`native/entry.mts`). This crate adds the
//! parts that code leaves out: threads and I/O.
//!
//! - [`Library`] + [`TurnServer`]: the protocol on the calling thread.
//! - [`TurnServerDriver`]: the same on a thread of its own, for any thread.
//! - [`UdpTurnServer`]: the server with its UDP sockets and timer.
//! - [`Library`] + [`SrtpSession`]: SRTP / SRTCP, with the ciphers of aws-lc.

mod crypto;
mod driver;
mod error;
/// Generated declarations of the scriptc archive and of its byte encoding.
#[doc(hidden)]
pub mod generated;
mod library;
mod server;
mod srtp;
mod turn;
mod udp;
mod wire;

pub use crypto::host_crypto_calls;
pub use driver::TurnServerDriver;
pub use error::Error;
pub use generated::schema::{
    Address, Transport, TurnConfig, TurnCredential, TurnIgnoreReason, TurnInput, TurnOutput,
};
pub use library::Library;
pub use server::{EventHandler, ServerEvent, ServerStats, UdpTurnServer, UdpTurnServerAddresses};
pub use srtp::{SrtpError, SrtpMasterKey, SrtpOperation, SrtpProfile, SrtpSession, SRTP_MAX_OVERHEAD};
pub use turn::{outputs, TurnServer};
pub use wire::{DecodeError, Reader};
