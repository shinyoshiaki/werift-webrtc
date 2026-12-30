//! TURN / STUN server session on the calling thread.

use crate::error::Error;
use crate::generated::ffi;
use crate::generated::schema::{TurnConfig, TurnInput, TurnOutput};
use crate::library::Library;
use crate::wire::{DecodeError, Reader};

const RESULT_UNKNOWN_SESSION: f64 = -2.0;
const RESULT_INVALID_ARGUMENT: f64 = -3.0;

/// The Sans-I/O TURN / STUN server. It does no I/O and reads no clock: the
/// caller passes received data with the time, carries out the outputs and
/// calls [`TurnServer::handle_timer`] at [`TurnServer::next_timeout`].
///
/// A client is known by its transport and address alone: connect at most one
/// listening socket per transport, and use a `TurnServer` of its own for every
/// other one.
///
/// Outputs are appended to a caller-owned buffer as encoded [`TurnOutput`]s;
/// read them with [`outputs`]. A protocol error is a [`TurnOutput::Error`] in
/// that buffer and leaves the session usable.
pub struct TurnServer {
    library: Library,
    id: f64,
}

impl<'a> TurnConfig<'a> {
    /// The encoding defined by `native/schema.json`.
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::new();
        self.write(&mut out);
        out
    }

    pub fn decode(encoded: &'a [u8]) -> Result<Self, DecodeError> {
        let mut reader = Reader::new(encoded);
        let config = Self::read(&mut reader)?;
        if reader.is_empty() {
            Ok(config)
        } else {
            Err(DecodeError::InvalidValue)
        }
    }
}

impl TurnServer {
    pub fn new(library: &Library, config: &TurnConfig<'_>) -> Result<Self, Error> {
        Self::from_encoded(library, &config.encode())
    }

    /// Same as [`TurnServer::new`] for an encoded [`TurnConfig`].
    pub(crate) fn from_encoded(library: &Library, encoded: &[u8]) -> Result<Self, Error> {
        // SAFETY: `encoded` outlives the call.
        let id = unsafe { ffi::werift_turn_new(encoded.as_ptr(), encoded.len() as i64) };
        if id <= 0.0 {
            return Err(Error::Config(library.last_error()));
        }
        Ok(Self {
            library: library.clone(),
            id,
        })
    }

    /// Handles one input at `now_ms` (a monotonic clock in milliseconds, never
    /// negative: that is an [`Error::InvalidArgument`]).
    pub fn handle(&mut self, now_ms: f64, input: &TurnInput<'_>, out: &mut Vec<u8>) -> Result<(), Error> {
        let id = self.id;
        // SAFETY: every pointer comes from a live slice with its length.
        let result = unsafe {
            match input {
                TurnInput::ClientData {
                    transport,
                    address,
                    data,
                } => ffi::werift_turn_client_datagram(
                    id,
                    now_ms,
                    *transport as u32,
                    address.ip.as_ptr(),
                    address.ip.len() as i64,
                    address.port.into(),
                    data.as_ptr(),
                    data.len() as i64,
                ),
                TurnInput::ClientClosed { transport, address } => ffi::werift_turn_client_closed(
                    id,
                    now_ms,
                    *transport as u32,
                    address.ip.as_ptr(),
                    address.ip.len() as i64,
                    address.port.into(),
                ),
                TurnInput::RelayPacket {
                    relay_id,
                    address,
                    data,
                } => ffi::werift_turn_relay_packet(
                    id,
                    now_ms,
                    relay_id.as_ptr(),
                    relay_id.len() as i64,
                    address.ip.as_ptr(),
                    address.ip.len() as i64,
                    address.port.into(),
                    data.as_ptr(),
                    data.len() as i64,
                ),
                TurnInput::RelayBound {
                    allocation_id,
                    relay_id,
                    address,
                } => ffi::werift_turn_relay_bound(
                    id,
                    now_ms,
                    allocation_id.as_ptr(),
                    allocation_id.len() as i64,
                    relay_id.as_ptr(),
                    relay_id.len() as i64,
                    address.ip.as_ptr(),
                    address.ip.len() as i64,
                    address.port.into(),
                ),
                TurnInput::RelayBindFailed { allocation_id } => ffi::werift_turn_relay_bind_failed(
                    id,
                    now_ms,
                    allocation_id.as_ptr(),
                    allocation_id.len() as i64,
                ),
            }
        };
        self.finish(result, out)
    }

    /// Handles a batch: [`TurnInput`] encodings back to back. Stops at the
    /// first undecodable or invalid input; `out` keeps the outputs before it.
    pub fn handle_batch(&mut self, now_ms: f64, inputs: &[u8], out: &mut Vec<u8>) -> Result<(), Error> {
        let mut unlimited = usize::MAX;
        self.handle_some(now_ms, inputs, &mut unlimited, out).map(drop)
    }

    /// The first inputs of a batch, at most `budget`, which it lowers. Returns
    /// their encoded length: the batch goes on from there.
    pub(crate) fn handle_some(
        &mut self,
        now_ms: f64,
        inputs: &[u8],
        budget: &mut usize,
        out: &mut Vec<u8>,
    ) -> Result<usize, Error> {
        let mut reader = Reader::new(inputs);
        while *budget > 0 {
            let Some(input) = TurnInput::read(&mut reader)? else {
                break;
            };
            self.handle(now_ms, &input, out)?;
            *budget -= 1;
        }
        Ok(inputs.len() - reader.remaining())
    }

    /// Runs the work that is due at `now_ms`.
    pub fn handle_timer(&mut self, now_ms: f64, out: &mut Vec<u8>) -> Result<(), Error> {
        // SAFETY: plain values.
        let result = unsafe { ffi::werift_turn_timer(self.id, now_ms) };
        self.finish(result, out)
    }

    /// When to call [`TurnServer::handle_timer`], on the clock of `now_ms`.
    pub fn next_timeout(&self) -> Option<f64> {
        #[cfg(test)]
        crate::testing::trap_if_armed();
        // SAFETY: plain values.
        let at = unsafe { ffi::werift_turn_poll_timeout(self.id) };
        (at >= 0.0).then_some(at)
    }

    fn finish(&mut self, result: f64, out: &mut Vec<u8>) -> Result<(), Error> {
        if result == RESULT_INVALID_ARGUMENT {
            return Err(Error::InvalidArgument);
        }
        // The session lives as long as `self`.
        assert_ne!(result, RESULT_UNKNOWN_SESSION, "session {} is gone", self.id);
        let mut pending = result;
        // A failure (< 0) queued at least the `error` output; read to the end.
        while pending != 0.0 {
            let id = self.id;
            // SAFETY: the signature of a `bytes` result.
            let taken = unsafe {
                self.library.read_buffer(
                    |data, len| ffi::werift_turn_poll_output(id, data, len),
                    |output| {
                        out.extend_from_slice(output);
                        output.len()
                    },
                )
            };
            if taken == 0 {
                break;
            }
            pending -= 1.0;
        }
        Ok(())
    }
}

impl Drop for TurnServer {
    fn drop(&mut self) {
        // SAFETY: plain values, on the thread of the instance.
        unsafe { ffi::werift_turn_free(self.id) };
    }
}

/// Decodes a buffer of outputs, borrowing strings and data from it.
pub fn outputs(encoded: &[u8]) -> impl Iterator<Item = Result<TurnOutput<'_>, DecodeError>> {
    let mut reader = Reader::new(encoded);
    let mut failed = false;
    std::iter::from_fn(move || {
        if failed {
            return None;
        }
        let output = TurnOutput::read(&mut reader).transpose();
        failed = matches!(output, Some(Err(_)));
        output
    })
}
