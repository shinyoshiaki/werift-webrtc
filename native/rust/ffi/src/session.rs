//! Protocol sessions as the data entry points hand them out: bound to the
//! thread that made them. TURN outputs are kept until the caller has room.

use std::thread::{self, ThreadId};

use werift::{Error, Library, SrtpMasterKey, SrtpOperation, SrtpProfile, TurnConfig, TurnServer};

#[derive(Debug)]
pub enum SessionError {
    /// The session belongs to another thread.
    WrongThread,
    Library(Error),
}

impl From<Error> for SessionError {
    fn from(error: Error) -> Self {
        Self::Library(error)
    }
}

/// A session of the thread that made it.
pub trait ThreadBound {
    fn thread(&self) -> ThreadId;
}

pub struct TurnSession {
    thread: ThreadId,
    server: TurnServer,
    outputs: Vec<u8>,
}

impl TurnSession {
    /// Creates the session on the library instance of the calling thread.
    pub fn new(config: &[u8]) -> Result<Self, SessionError> {
        let config = TurnConfig::decode(config).map_err(Error::from)?;
        Ok(Self {
            thread: thread::current().id(),
            server: TurnServer::new(&Library::current()?, &config)?,
            outputs: Vec::new(),
        })
    }

    /// Handles the encoded inputs, then the timer when it is due. The outputs
    /// before a failure stay available.
    pub fn step(&mut self, now_ms: f64, inputs: &[u8], out: &mut [u8]) -> Result<usize, SessionError> {
        self.server.handle_batch(now_ms, inputs, &mut self.outputs)?;
        if self.server.next_timeout().is_some_and(|at| at <= now_ms) {
            self.server.handle_timer(now_ms, &mut self.outputs)?;
        }
        Ok(self.take(out))
    }

    /// Moves every waiting output to `out` when all of them fit; returns their
    /// size either way.
    pub fn take(&mut self, out: &mut [u8]) -> usize {
        let len = self.outputs.len();
        if let Some(out) = out.get_mut(..len) {
            out.copy_from_slice(&self.outputs);
            self.outputs.clear();
        }
        len
    }

    pub fn next_timeout(&self) -> Option<f64> {
        self.server.next_timeout()
    }
}

impl ThreadBound for TurnSession {
    fn thread(&self) -> ThreadId {
        self.thread
    }
}

pub struct SrtpSession {
    thread: ThreadId,
    session: werift::SrtpSession,
}

impl SrtpSession {
    /// `keys` holds the local key and salt, then the remote ones.
    pub fn new(profile: u32, keys: &[u8]) -> Result<Self, SessionError> {
        const KEY: usize = 16;
        let profile = [SrtpProfile::Aes128CmHmacSha1_80, SrtpProfile::AeadAes128Gcm]
            .into_iter()
            .find(|known| *known as u32 == profile)
            .ok_or_else(|| Error::Config("unknown SRTP profile".into()))?;
        let side = KEY + profile.salt_length();
        if keys.len() != 2 * side {
            return Err(Error::Config("invalid SRTP master key or salt length".into()).into());
        }
        let master = |keys| {
            let (key, salt) = <[u8]>::split_at(keys, KEY);
            SrtpMasterKey { key, salt }
        };
        Ok(Self {
            thread: thread::current().id(),
            session: werift::SrtpSession::new(
                &Library::current()?,
                profile,
                master(&keys[..side]),
                master(&keys[side..]),
            )?,
        })
    }

    /// See [`werift::SrtpSession::process_batch`].
    pub fn process(
        &mut self,
        operation: u32,
        packets: &mut [u8],
        stride: usize,
        lengths: &mut [i32],
    ) -> Result<usize, SessionError> {
        let operation = SrtpOperation::from_u32(operation).ok_or(Error::InvalidArgument)?;
        Ok(self.session.process_batch(operation, packets, stride, lengths)?)
    }
}

impl ThreadBound for SrtpSession {
    fn thread(&self) -> ThreadId {
        self.thread
    }
}
