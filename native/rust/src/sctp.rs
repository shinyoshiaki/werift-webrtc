//! SCTP association on the calling thread.

use crate::error::Error;
use crate::generated::ffi;
use crate::generated::schema::{SctpConfig, SctpOutput};
use crate::library::Library;
use crate::wire::Reader;

const RESULT_UNKNOWN_SESSION: f64 = -2.0;
const RESULT_INVALID_ARGUMENT: f64 = -3.0;

/// How [`SctpSession::send`] delivers a message. The default is ordered and
/// reliable. The two limits (PR-SCTP) apply only to a peer that supports them.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SctpSendOptions {
    pub ordered: bool,
    /// Give the message up when it is not acknowledged within this many
    /// milliseconds.
    pub lifetime_ms: Option<f64>,
    /// Give the message up after this many retransmissions.
    pub max_retransmits: Option<u32>,
}

impl Default for SctpSendOptions {
    fn default() -> Self {
        Self {
            ordered: true,
            lifetime_ms: None,
            max_retransmits: None,
        }
    }
}

/// The Sans-I/O SCTP association that also runs in the JavaScript `werift-sctp`.
/// It does no I/O and reads no clock: the caller passes received packets with
/// the time (a monotonic clock in milliseconds, never negative), carries them
/// over DTLS, and calls [`SctpSession::handle_timer`] at
/// [`SctpSession::next_timeout`].
///
/// After every input, call [`SctpSession::poll`] until it returns `None` and
/// act on each [`SctpOutput`] before the next. A packet is built when it is
/// polled: a message sent when the state becomes connected still travels in the
/// packet that ends the handshake.
///
/// A message waits in the library until the peer has room for it. Limit how
/// many sends you start before their [`SctpOutput::SendResult`].
///
/// ```compile_fail
/// let library = werift::Library::load().unwrap();
/// let config = werift::SctpConfig { client: true, port: 5000, mtu: None };
/// let session = werift::SctpSession::new(&library, &config).unwrap();
/// std::thread::spawn(move || drop(session));
/// ```
pub struct SctpSession {
    library: Library,
    id: f64,
    /// The output `poll` shows, copied out of the library: its buffers live
    /// until the next call of any session of the thread releases them.
    output: Vec<u8>,
}

impl SctpSession {
    pub fn new(library: &Library, config: &SctpConfig) -> Result<Self, Error> {
        let mut encoded = Vec::new();
        config.write(&mut encoded);
        // SAFETY: `encoded` outlives the call.
        let id = unsafe { ffi::werift_sctp_new(encoded.as_ptr(), encoded.len() as i64) };
        if id <= 0.0 {
            return Err(Error::Config(library.last_error()));
        }
        Ok(Self {
            library: library.clone(),
            id,
            output: Vec::new(),
        })
    }

    /// The client sends the INIT, the server waits for it. `remote_port` is the
    /// SCTP port of the peer (WebRTC: 5000).
    pub fn start(&mut self, now_ms: f64, remote_port: u16) -> Result<(), Error> {
        // SAFETY: plain values.
        self.done(unsafe { ffi::werift_sctp_start(self.id, now_ms, remote_port.into()) })
    }

    /// A packet from the peer. A malformed one is dropped and leaves a
    /// [`SctpOutput::Error`].
    pub fn handle_packet(&mut self, now_ms: f64, packet: &[u8]) -> Result<(), Error> {
        // SAFETY: `packet` outlives the call.
        self.done(unsafe { ffi::werift_sctp_packet(self.id, now_ms, packet.as_ptr(), packet.len() as i64) })
    }

    /// Queues a message and returns the ID its [`SctpOutput::SendResult`]
    /// carries. On a closed association that result is `Discarded`.
    /// [`Error::Failed`] means that no result will follow; the cause is in an
    /// [`SctpOutput::Error`] that [`SctpSession::poll`] returns.
    pub fn send(
        &mut self,
        now_ms: f64,
        stream_id: u16,
        ppid: u32,
        data: &[u8],
        options: SctpSendOptions,
    ) -> Result<u64, Error> {
        // Below 0 means "no limit" in the library.
        let lifetime_ms = match options.lifetime_ms {
            Some(ms) if ms.is_nan() || ms < 0.0 => return Err(Error::InvalidArgument),
            Some(ms) => ms,
            None => -1.0,
        };
        // SAFETY: `data` outlives the call.
        let result = unsafe {
            ffi::werift_sctp_send(
                self.id,
                now_ms,
                stream_id.into(),
                ppid,
                options.ordered,
                lifetime_ms,
                options.max_retransmits.map_or(-1.0, f64::from),
                data.as_ptr(),
                data.len() as i64,
            )
        };
        self.done(result)?;
        // An ID, unless the library failed: then no result will follow.
        if result > 0.0 {
            Ok(result as u64)
        } else {
            Err(Error::Failed)
        }
    }

    /// Resets outgoing streams (RFC 6525), as WebRTC does to close a data
    /// channel. A [`SctpOutput::StreamReset`] follows when the peer agreed; a
    /// reset asked before the association is connected is sent once it is. A
    /// closed association reports nothing.
    ///
    /// Messages may be sent on the stream without waiting: they are held back
    /// until the peer agreed and arrive after the reset. Their lifetime goes
    /// on meanwhile.
    pub fn reset_streams(&mut self, now_ms: f64, stream_ids: &[u16]) -> Result<(), Error> {
        let encoded: Vec<u8> = stream_ids.iter().flat_map(|id| id.to_be_bytes()).collect();
        // SAFETY: `encoded` outlives the call.
        self.done(unsafe {
            ffi::werift_sctp_reset_streams(self.id, now_ms, encoded.as_ptr(), encoded.len() as i64)
        })
    }

    /// Does what is due at `now_ms`.
    pub fn handle_timer(&mut self, now_ms: f64) -> Result<(), Error> {
        // SAFETY: plain values.
        self.done(unsafe { ffi::werift_sctp_timer(self.id, now_ms) })
    }

    /// When to call [`SctpSession::handle_timer`]. A time that has passed means
    /// that a SACK is owed: pass the packets that are already there first, and
    /// they share it.
    pub fn next_timeout(&self) -> Option<f64> {
        // SAFETY: plain values.
        let at = unsafe { ffi::werift_sctp_poll_timeout(self.id) };
        (at >= 0.0).then_some(at)
    }

    /// Ends the association at once: an ABORT for the peer, the state closed,
    /// and `Discarded` for every send that waits.
    pub fn abort(&mut self, now_ms: f64) -> Result<(), Error> {
        // SAFETY: plain values.
        self.done(unsafe { ffi::werift_sctp_abort(self.id, now_ms) })
    }

    /// Lets `read` see the next output; `None` when there is none. `read` may
    /// use every other session of the thread, for example to pass a packet on.
    pub fn poll<T>(&mut self, read: impl FnOnce(SctpOutput<'_>) -> T) -> Option<T> {
        let id = self.id;
        let output = &mut self.output;
        output.clear();
        // SAFETY: the signature of a `bytes` result, and the closure only copies it.
        unsafe {
            self.library.read_buffer(
                |data, len| ffi::werift_sctp_poll_output(id, data, len),
                |encoded| output.extend_from_slice(encoded),
            )
        }
        SctpOutput::read(&mut Reader::new(output))
            .expect("the library encodes its outputs")
            .map(read)
    }

    fn done(&self, result: f64) -> Result<(), Error> {
        if result == RESULT_INVALID_ARGUMENT {
            return Err(Error::InvalidArgument);
        }
        // The session lives as long as `self`.
        assert_ne!(result, RESULT_UNKNOWN_SESSION, "session {} is gone", self.id);
        // Another failure left an `error` output.
        Ok(())
    }
}

impl Drop for SctpSession {
    fn drop(&mut self) {
        // SAFETY: plain values, on the thread of the instance.
        unsafe { ffi::werift_sctp_free(self.id) };
    }
}
