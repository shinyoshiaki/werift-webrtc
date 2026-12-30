//! Control of servers through UniFFI. No packet passes here.

use std::net::{IpAddr, SocketAddr};
use std::num::NonZeroUsize;

use werift::{ServerEvent, TurnConfig, UdpTurnServerAddresses, WorkerPool};

#[derive(uniffi::Record)]
pub struct TurnCredential {
    pub username: String,
    pub password: String,
}

/// How a client may derive its key from the password (RFC 8489 14.11).
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum PasswordAlgorithm {
    Md5,
    Sha256,
}

/// Configuration of the TURN / STUN protocol. Lifetimes are in seconds; an
/// absent value uses the protocol default.
#[derive(uniffi::Record)]
pub struct TurnServerConfig {
    pub realm: String,
    pub credentials: Vec<TurnCredential>,
    #[uniffi(default = None)]
    pub software: Option<String>,
    #[uniffi(default = None)]
    pub allocation_lifetime: Option<u32>,
    #[uniffi(default = None)]
    pub permission_lifetime: Option<u32>,
    #[uniffi(default = None)]
    pub channel_lifetime: Option<u32>,
    #[uniffi(default = None)]
    pub nonce_lifetime: Option<u32>,
    #[uniffi(default = None)]
    pub max_allocations: Option<u32>,
    /// Algorithms offered to clients, the preferred first (default: SHA-256,
    /// then MD5). Empty turns the feature off, for clients that refuse it such
    /// as werift-ice before 0.29.4.
    #[uniffi(default = None)]
    pub password_algorithms: Option<Vec<PasswordAlgorithm>>,
}

impl TurnServerConfig {
    fn with<T>(&self, use_config: impl FnOnce(&TurnConfig<'_>) -> T) -> T {
        use_config(&TurnConfig {
            realm: &self.realm,
            credentials: self
                .credentials
                .iter()
                .map(|c| werift::TurnCredential {
                    username: &c.username,
                    password: &c.password,
                })
                .collect(),
            software: self.software.as_deref(),
            allocation_lifetime: self.allocation_lifetime,
            permission_lifetime: self.permission_lifetime,
            channel_lifetime: self.channel_lifetime,
            nonce_lifetime: self.nonce_lifetime,
            max_allocations: self.max_allocations,
            password_algorithms: self.password_algorithms.as_ref().map(|algorithms| {
                algorithms
                    .iter()
                    .map(|algorithm| match algorithm {
                        PasswordAlgorithm::Md5 => 1,
                        PasswordAlgorithm::Sha256 => 2,
                    })
                    .collect()
            }),
        })
    }
}

/// Where the server listens and opens its relays.
#[derive(uniffi::Record)]
pub struct TurnServerAddresses {
    /// `ip:port` of the UDP socket for clients; port 0 picks a free one.
    pub listen: String,
    /// Local IP address of the relay sockets. `0.0.0.0` / `::` needs an
    /// `external_relay_ip`, because this address is told to clients.
    pub relay_ip: String,
    /// IP address told to clients instead of `relay_ip` (1:1 NAT).
    #[uniffi(default = None)]
    pub external_relay_ip: Option<String>,
}

#[derive(Debug, uniffi::Enum)]
pub enum TurnServerEvent {
    RelayOpened {
        address: String,
    },
    RelayClosed {
        address: String,
    },
    RelayFailed {
        message: String,
    },
    /// The protocol code failed on one input; the server goes on.
    ProtocolError {
        message: String,
    },
    /// The last event: without `error` after a stop, otherwise why it ended.
    Stopped {
        error: Option<String>,
    },
}

#[derive(uniffi::Record)]
pub struct TurnServerStats {
    pub client_packets_received: u64,
    pub relay_packets_received: u64,
    pub packets_sent: u64,
    pub packets_dropped: u64,
    pub packets_ignored: u64,
    pub open_relays: u64,
    pub network_changes: u64,
}

#[derive(Debug, PartialEq, uniffi::Error)]
pub enum WeriftError {
    /// An address could not be parsed.
    InvalidAddress { address: String },
    /// The configuration was rejected.
    InvalidConfig { reason: String },
    /// A socket or thread operation failed.
    Io { reason: String },
    /// An error inside the library.
    Internal { reason: String },
}

impl std::fmt::Display for WeriftError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidAddress { address } => write!(f, "invalid address {address:?}"),
            Self::InvalidConfig { reason } | Self::Io { reason } | Self::Internal { reason } => {
                f.write_str(reason)
            }
        }
    }
}

impl std::error::Error for WeriftError {}

impl From<werift::Error> for WeriftError {
    fn from(error: werift::Error) -> Self {
        let reason = error.to_string();
        match error {
            werift::Error::Config(_) | werift::Error::PoolConfigured => Self::InvalidConfig { reason },
            werift::Error::Io(..) => Self::Io { reason },
            _ => Self::Internal { reason },
        }
    }
}

/// Limits of the native threads that all servers of the process share.
#[derive(Debug, Clone, Copy, uniffi::Record)]
pub struct WorkerPoolConfig {
    /// Threads at the same time, at least 1 (default: the CPUs of the device).
    /// More servers than that share them, and a fatal error inside the library
    /// then ends every server of its thread.
    pub max_workers: u32,
    /// Threads that may be started beyond `max_workers` over the life of the
    /// process, to replace those lost to such an error (default: the same
    /// number). At most `max_workers + max_replacements` are ever started.
    pub max_replacements: u32,
}

/// The native threads and their servers.
#[derive(Debug, PartialEq, uniffi::Record)]
pub struct WorkerPoolStats {
    /// Threads that take servers.
    pub live: u32,
    /// Those of them without a server.
    pub idle: u32,
    /// Threads lost to a fatal error inside the library.
    pub quarantined: u32,
    /// Every thread started so far.
    pub created: u32,
    /// Servers on the live threads.
    pub sessions: u32,
}

/// Sets the limits. Possible once, before the first server starts and before
/// `worker_pool_stats` is called.
#[uniffi::export]
pub fn configure_worker_pool(config: WorkerPoolConfig) -> Result<(), WeriftError> {
    let max_workers =
        NonZeroUsize::new(config.max_workers as usize).ok_or_else(|| WeriftError::InvalidConfig {
            reason: "max_workers must be at least 1".into(),
        })?;
    WorkerPool::configure_process(werift::WorkerPoolConfig {
        max_workers,
        max_replacements: config.max_replacements as usize,
    })?;
    Ok(())
}

#[uniffi::export]
pub fn worker_pool_stats() -> WorkerPoolStats {
    let stats = WorkerPool::process().stats();
    let count = |value: usize| u32::try_from(value).unwrap_or(u32::MAX);
    WorkerPoolStats {
        live: count(stats.live),
        idle: count(stats.idle),
        quarantined: count(stats.quarantined),
        created: count(stats.created),
        sessions: count(stats.sessions),
    }
}

/// Receives the events on a native thread that other servers may share, so it
/// must return quickly. It must not start a server; stopping one there only asks
/// for the end.
#[uniffi::export(with_foreign)]
pub trait TurnServerListener: Send + Sync {
    fn on_event(&self, event: TurnServerEvent);
}

/// A running TURN / STUN server on UDP. It stops when it is dropped.
#[derive(uniffi::Object)]
pub struct UdpTurnServer {
    inner: werift::UdpTurnServer,
}

#[uniffi::export]
impl UdpTurnServer {
    /// Blocks until the server runs (milliseconds).
    #[uniffi::constructor]
    pub fn start(
        config: TurnServerConfig,
        addresses: TurnServerAddresses,
        listener: Option<std::sync::Arc<dyn TurnServerListener>>,
    ) -> Result<Self, WeriftError> {
        let addresses = UdpTurnServerAddresses {
            listen: parse::<SocketAddr>(&addresses.listen)?,
            relay_ip: parse::<IpAddr>(&addresses.relay_ip)?,
            external_relay_ip: addresses.external_relay_ip.as_deref().map(parse).transpose()?,
        };
        let events = listener.map(|listener| -> werift::EventHandler {
            Box::new(move |event| listener.on_event(event.into()))
        });
        let inner = config.with(|config| werift::UdpTurnServer::start(config, addresses, events))?;
        Ok(Self { inner })
    }

    /// `ip:port` of the socket for clients.
    pub fn local_address(&self) -> String {
        self.inner.local_address().to_string()
    }

    pub fn stats(&self) -> TurnServerStats {
        let stats = self.inner.stats();
        TurnServerStats {
            client_packets_received: stats.client_packets_received,
            relay_packets_received: stats.relay_packets_received,
            packets_sent: stats.packets_sent,
            packets_dropped: stats.packets_dropped,
            packets_ignored: stats.packets_ignored,
            open_relays: stats.open_relays,
            network_changes: stats.network_changes,
        }
    }

    /// Tells the server that the device changed networks.
    pub fn network_changed(&self) {
        self.inner.network_changed();
    }

    /// Ends the server and closes every socket before it returns. Safe to
    /// call again.
    pub fn stop(&self) {
        self.inner.stop();
    }
}

/// The configuration in the form a data session takes.
#[uniffi::export]
pub fn encode_turn_server_config(config: TurnServerConfig) -> Vec<u8> {
    config.with(|config| config.encode())
}

fn parse<T: std::str::FromStr>(address: &str) -> Result<T, WeriftError> {
    address.parse().map_err(|_| WeriftError::InvalidAddress {
        address: address.to_owned(),
    })
}

impl From<ServerEvent> for TurnServerEvent {
    fn from(event: ServerEvent) -> Self {
        match event {
            ServerEvent::RelayOpened { address } => Self::RelayOpened {
                address: address.to_string(),
            },
            ServerEvent::RelayClosed { address } => Self::RelayClosed {
                address: address.to_string(),
            },
            ServerEvent::RelayFailed { message } => Self::RelayFailed { message },
            ServerEvent::ProtocolError { message } => Self::ProtocolError { message },
            ServerEvent::Stopped { error } => Self::Stopped {
                error: error.map(|e| e.to_string()),
            },
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub fn config() -> TurnServerConfig {
        TurnServerConfig {
            realm: "werift".into(),
            credentials: vec![TurnCredential {
                username: "user".into(),
                password: "pass".into(),
            }],
            software: None,
            allocation_lifetime: None,
            permission_lifetime: None,
            channel_lifetime: None,
            nonce_lifetime: None,
            max_allocations: None,
            password_algorithms: None,
        }
    }

    #[test]
    fn the_password_algorithms_reach_the_protocol() {
        use PasswordAlgorithm::{Md5, Sha256};
        for (algorithms, expected) in [
            (None, None),
            (Some(vec![]), Some(vec![])),
            (Some(vec![Sha256, Md5]), Some(vec![2, 1])),
        ] {
            // Arrange
            let config = TurnServerConfig {
                password_algorithms: algorithms,
                ..config()
            };
            // Act: プロトコルに渡す設定に変える
            let actual = config.with(|config| config.password_algorithms.clone());
            // Assert: 省略・空・順序が、RFC 8489 の番号で保たれる
            assert_eq!(actual, expected);
        }
    }

    /// The only test that touches the pool of this process.
    #[test]
    fn the_worker_pool_is_configured_once() {
        // Arrange
        let limits = |max_workers| WorkerPoolConfig {
            max_workers,
            max_replacements: 0,
        };
        // Act / Assert: 0 本は設定のエラーで、その後でも設定できる
        assert!(matches!(
            configure_worker_pool(limits(0)),
            Err(WeriftError::InvalidConfig { .. })
        ));
        assert_eq!(configure_worker_pool(limits(1)), Ok(()));
        // Act / Assert: 2 回目は設定のエラーになる
        assert!(matches!(
            configure_worker_pool(limits(2)),
            Err(WeriftError::InvalidConfig { .. })
        ));
        // Act: 上限を超える数の server を開始する
        let addresses = || TurnServerAddresses {
            listen: "127.0.0.1:0".into(),
            relay_ip: "127.0.0.1".into(),
            external_relay_ip: None,
        };
        let servers = [(); 2].map(|()| UdpTurnServer::start(config(), addresses(), None).unwrap());
        // Assert: 1 本に入り、停止すると空く
        let stats = worker_pool_stats();
        assert_eq!((stats.live, stats.created, stats.sessions), (1, 1, 2));
        drop(servers);
        assert_eq!(worker_pool_stats().idle, 1);
    }

    #[test]
    fn an_invalid_address_is_reported() {
        // Arrange
        let addresses = TurnServerAddresses {
            listen: "127.0.0.1:0".into(),
            relay_ip: "localhost".into(),
            external_relay_ip: None,
        };
        // Act: 解釈できない relay IP で起動する
        let result = UdpTurnServer::start(config(), addresses, None);
        // Assert: そのアドレスを示すエラーになる
        assert_eq!(
            result.err(),
            Some(WeriftError::InvalidAddress {
                address: "localhost".into()
            })
        );
    }
}
