//! A protocol session as the data entry points hand it out: bound to the
//! thread that made it, with outputs kept until the caller has room for them.

use std::thread::{self, ThreadId};

use werift::{Error, Library, TurnConfig, TurnServer};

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

    pub fn check_thread(&self) -> Result<(), SessionError> {
        if self.thread == thread::current().id() {
            Ok(())
        } else {
            Err(SessionError::WrongThread)
        }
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
