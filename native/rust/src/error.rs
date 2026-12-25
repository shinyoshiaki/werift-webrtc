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
    /// A batch could not be decoded.
    Decode(DecodeError),
    /// The library hit a fatal trap; its thread and every session on it are lost.
    Trapped(String),
    /// The driver thread was stopped.
    Stopped,
    /// The thread of a server panicked.
    Panicked,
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
            Self::Decode(error) => error.fmt(f),
            Self::Trapped(message) => write!(f, "fatal trap in the library: {message}"),
            Self::Stopped => f.write_str("the driver was stopped"),
            Self::Panicked => f.write_str("the server thread panicked"),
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
