use std::{fmt, io};

use crate::wire::DecodeError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// This thread already has a [`crate::Library`].
    AlreadyLoaded,
    /// The linked archive was built from another ABI definition.
    SchemaMismatch { expected: &'static str, actual: String },
    /// The session could not be created from its configuration.
    Config(String),
    /// An argument is outside its documented range.
    InvalidArgument,
    /// The library failed while taking an input. A session that can fail this
    /// way leaves the cause in its `error` output.
    Failed,
    /// A batch could not be decoded.
    Decode(DecodeError),
    /// The library hit a fatal trap; its worker and every session on it are lost.
    Trapped(String),
    /// The driver was stopped.
    Stopped,
    /// The server or driver panicked, or the loop of its worker did.
    Panicked,
    /// Every worker of the pool was lost and its limit of replacements is reached.
    NoWorker,
    /// Called on a worker thread, from an [`crate::EventHandler`]: waiting there
    /// for a session could wait for itself.
    OnWorkerThread,
    /// The pool of the process is already in use or configured.
    PoolConfigured,
    /// A socket or thread operation failed.
    Io(io::ErrorKind, String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AlreadyLoaded => f.write_str("this thread already has a Library"),
            Self::SchemaMismatch { expected, actual } => write!(
                f,
                "archive was built from another ABI definition (expected {expected}, got {actual})"
            ),
            Self::Config(message) => write!(f, "invalid configuration: {message}"),
            Self::InvalidArgument => f.write_str("invalid argument"),
            Self::Failed => f.write_str("the library failed; see the error output of the session"),
            Self::Decode(error) => error.fmt(f),
            Self::Trapped(message) => write!(f, "fatal trap in the library: {message}"),
            Self::Stopped => f.write_str("the driver was stopped"),
            Self::Panicked => f.write_str("the server or driver panicked"),
            Self::NoWorker => f.write_str("no worker is left and the pool may not start another one"),
            Self::OnWorkerThread => f.write_str("not possible on a worker thread (from an event handler)"),
            Self::PoolConfigured => f.write_str("the worker pool of the process is already in use"),
            Self::Io(_, message) => f.write_str(message),
        }
    }
}

impl std::error::Error for Error {}

impl From<DecodeError> for Error {
    fn from(error: DecodeError) -> Self {
        Self::Decode(error)
    }
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Io(error.kind(), error.to_string())
    }
}
