//! The TURN / STUN server with its UDP sockets: one worker receives, runs the
//! protocol, sends and keeps the timer, so no packet crosses a thread.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::os::fd::{AsRawFd, RawFd};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError, TryLockError};
use std::time::{Duration, Instant};

use mio::net::UdpSocket;
use mio::Token;

use crate::error::Error;
use crate::generated::schema::{Address, Transport, TurnConfig, TurnIgnoreReason, TurnInput, TurnOutput};
use crate::library::Library;
use crate::local_ips::{self, LocalIps};
use crate::pool::WorkerPool;
use crate::turn::{outputs, TurnServer};
use crate::udp::{self, Scopes};
use crate::worker::{self, Hooks, Io, Session, SessionHandle};

/// Sockets served in one turn, a batch each. The others follow in the next
/// turn, after the other sessions of the worker.
const SOCKETS_PER_TURN: usize = 4;

/// Where a [`UdpTurnServer`] listens and opens its relays.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UdpTurnServerAddresses {
    /// Address of the UDP socket for clients; port 0 picks a free one.
    pub listen: SocketAddr,
    /// Local address the relay sockets bind to.
    pub relay_ip: IpAddr,
    /// Address told to clients as the relayed address, when the relay sockets
    /// are behind a 1:1 NAT. `None`: `relay_ip`, which must then be a real
    /// address (not `0.0.0.0` / `::`).
    pub external_relay_ip: Option<IpAddr>,
}

impl UdpTurnServerAddresses {
    fn advertised_ip(&self) -> IpAddr {
        self.external_relay_ip.unwrap_or(self.relay_ip)
    }
}

/// Something the application may want to know. Never one per packet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerEvent {
    RelayOpened {
        address: SocketAddr,
    },
    RelayClosed {
        address: SocketAddr,
    },
    /// A relay socket could not be opened; the client got an error response.
    RelayFailed {
        message: String,
    },
    /// The protocol code threw while it handled an input; the server goes on.
    ProtocolError {
        message: String,
    },
    /// The server ended: `None` after a stop, otherwise why. Always the last event.
    Stopped {
        error: Option<Error>,
    },
}

/// Called on the worker of the server. Every session of that worker waits for
/// it, so it must return quickly, and it must not wait for another thread that
/// stops or uses one of them. A panic is caught: the server goes on and the
/// later events still arrive.
///
/// `stop` and dropping a server or driver, this one or another, only ask for the
/// end here. Starting one or handing a driver a batch is an
/// [`Error::OnWorkerThread`]: do that on another thread.
pub type EventHandler = Box<dyn FnMut(ServerEvent) + Send>;

/// Counters since the start.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ServerStats {
    pub client_packets_received: u64,
    pub relay_packets_received: u64,
    pub packets_sent: u64,
    /// Datagrams the kernel refused (full socket buffer, unreachable, too large).
    pub packets_dropped: u64,
    /// Received datagrams the protocol ignored (malformed, no permission, ...).
    pub packets_ignored: u64,
    /// Open now; 0 once the server ended.
    pub open_relays: u64,
    pub network_changes: u64,
}

#[derive(Default)]
struct Counters {
    client_packets_received: AtomicU64,
    relay_packets_received: AtomicU64,
    packets_sent: AtomicU64,
    packets_dropped: AtomicU64,
    packets_ignored: AtomicU64,
    open_relays: AtomicU64,
    network_changes: AtomicU64,
}

fn add(counter: &AtomicU64, value: usize) {
    counter.fetch_add(value as u64, Ordering::Relaxed);
}

/// Runs code of the application on the worker and keeps its panic there, also
/// one with a value that panics again when it is dropped.
fn contain(call: impl FnOnce()) {
    // The panic hook has printed the messages.
    let Err(payload) = catch_unwind(AssertUnwindSafe(call)) else {
        return;
    };
    if let Err(again) = catch_unwind(AssertUnwindSafe(|| drop(payload))) {
        std::mem::forget(again);
    }
}

struct Shared {
    counters: Counters,
    /// UDP sockets of the session. A trapped thread keeps its stack for good, so
    /// [`Hooks::close_sockets`] closes them here.
    sockets: Mutex<Vec<RawFd>>,
    events: Mutex<Option<EventHandler>>,
    #[cfg(test)]
    fault: std::sync::atomic::AtomicU8,
}

impl Shared {
    fn emit(&self, event: ServerEvent) {
        let mut handler = match self.events.try_lock() {
            Ok(handler) => handler,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            // Only this thread emits: the handler itself trapped the library.
            Err(TryLockError::WouldBlock) => return,
        };
        let last = matches!(event, ServerEvent::Stopped { .. });
        contain(|| {
            if let Some(call) = handler.as_mut() {
                call(event);
            }
        });
        if last {
            let handler = handler.take();
            contain(|| drop(handler));
        }
    }

    fn track(&self, socket: &UdpSocket) {
        self.lock_sockets().push(socket.as_raw_fd());
    }

    fn untrack(&self, socket: &UdpSocket) {
        self.lock_sockets().retain(|fd| *fd != socket.as_raw_fd());
    }

    fn lock_sockets(&self) -> std::sync::MutexGuard<'_, Vec<RawFd>> {
        self.sockets.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Runs the failure a test asked for, on the worker.
    fn inject_fault(&self) {
        #[cfg(test)]
        tests::run_fault(self.fault.swap(0, Ordering::AcqRel));
    }
}

impl Hooks for Shared {
    fn close_sockets(&self) {
        for fd in self.lock_sockets().drain(..) {
            // SAFETY: the owners of these descriptors are on the stack of the
            // trapped thread, which never runs again.
            unsafe { libc::close(fd) };
        }
    }

    fn ended(&self, error: Option<&Error>) {
        self.counters.open_relays.store(0, Ordering::Relaxed);
        self.emit(ServerEvent::Stopped {
            error: error.cloned(),
        });
    }
}

/// Dropped before the sockets are closed: a later trap must not close whatever
/// reuses their numbers.
struct Tracked(Arc<Shared>);

impl Drop for Tracked {
    fn drop(&mut self) {
        self.0.lock_sockets().clear();
    }
}

/// A running TURN / STUN server on UDP. Dropping it stops it.
pub struct UdpTurnServer {
    shared: Arc<Shared>,
    session: SessionHandle,
    local_address: SocketAddr,
}

impl UdpTurnServer {
    /// Opens the socket and starts the server on the pool of the process
    /// ([`WorkerPool::process`]).
    pub fn start(
        config: &TurnConfig<'_>,
        addresses: UdpTurnServerAddresses,
        events: Option<EventHandler>,
    ) -> Result<Self, Error> {
        Self::start_on(WorkerPool::process(), config, addresses, events)
    }

    /// Opens the socket and starts the server on a worker of `pool`. Fails with
    /// [`Error::OnWorkerThread`] in an [`EventHandler`].
    pub fn start_on(
        pool: &WorkerPool,
        config: &TurnConfig<'_>,
        addresses: UdpTurnServerAddresses,
        events: Option<EventHandler>,
    ) -> Result<Self, Error> {
        Self::launch(pool, config, addresses, events, 0)
    }

    /// `fault` is for the tests: a failure to run while the server starts.
    fn launch(
        pool: &WorkerPool,
        config: &TurnConfig<'_>,
        addresses: UdpTurnServerAddresses,
        events: Option<EventHandler>,
        #[cfg_attr(not(test), allow(unused_variables))] fault: u8,
    ) -> Result<Self, Error> {
        worker::refuse_on_worker()?;
        let advertised = addresses.advertised_ip();
        if advertised.to_canonical().is_unspecified() {
            return Err(Error::Config(format!(
                "clients cannot reach the relay address {advertised}; set external_relay_ip"
            )));
        }
        let encoded = config.encode();
        // Before a worker is chosen, so that a failure starts none.
        let socket = UdpSocket::bind(addresses.listen)?;
        let local_address = socket.local_addr()?;
        let shared = Arc::new(Shared {
            counters: Counters::default(),
            sockets: Mutex::default(),
            events: Mutex::new(events),
            #[cfg(test)]
            fault: fault.into(),
        });
        let session = pool.start(shared.clone(), {
            let shared = shared.clone();
            Box::new(move |library, io| {
                let session = UdpSession::new(library, io, shared, socket, &encoded, addresses)?;
                Ok(Box::new(session))
            })
        })?;
        Ok(Self {
            shared,
            session,
            local_address,
        })
    }

    /// Address of the socket for clients.
    pub fn local_address(&self) -> SocketAddr {
        self.local_address
    }

    pub fn stats(&self) -> ServerStats {
        let c = &self.shared.counters;
        let read = |counter: &AtomicU64| counter.load(Ordering::Relaxed);
        ServerStats {
            client_packets_received: read(&c.client_packets_received),
            relay_packets_received: read(&c.relay_packets_received),
            packets_sent: read(&c.packets_sent),
            packets_dropped: read(&c.packets_dropped),
            packets_ignored: read(&c.packets_ignored),
            open_relays: read(&c.open_relays),
            network_changes: read(&c.network_changes),
        }
    }

    /// Tells the native side that the device changed networks. A TURN server
    /// has nothing to do then, so it is only counted; ICE will use it.
    pub fn network_changed(&self) {
        add(&self.shared.counters.network_changes, 1);
    }

    /// Ends the server and closes every socket before it returns; the last event
    /// has then arrived, unless the worker trapped at the same time. Safe to
    /// call again and from any thread; from an event handler, also of another
    /// server, it only asks for the stop.
    pub fn stop(&self) {
        self.session.stop();
    }
}

impl Drop for UdpTurnServer {
    fn drop(&mut self) {
        self.stop();
    }
}

struct Relay {
    id: String,
    socket: UdpSocket,
    ipv6: bool,
    advertised: SocketAddr,
}

/// A `bindRelay` output, carried out after the outputs before it.
struct Bind {
    allocation_id: String,
    relay_id: String,
}

struct UdpSession {
    /// First, so it is dropped while the sockets are still open and tracked.
    server: TurnServer,
    /// Before the sockets as well.
    _tracked: Tracked,
    shared: Arc<Shared>,
    socket: UdpSocket,
    /// Token of `socket`.
    listener: Token,
    ipv6: bool,
    addresses: UdpTurnServerAddresses,
    epoch: Instant,
    relays: HashMap<Token, Relay>,
    relay_tokens: HashMap<String, Token>,
    /// Ports of the open relays.
    relay_ports: HashSet<u16>,
    local_ips: LocalIps,
    /// By socket, for those that heard a link-local peer.
    scopes: HashMap<Token, Scopes>,
    /// Sockets that may hold more datagrams: polling reports a socket only
    /// once until it is drained.
    ready: VecDeque<Token>,
    out: Vec<u8>,
    ip: String,
}

impl UdpSession {
    fn new(
        library: &Library,
        io: &mut Io<'_>,
        shared: Arc<Shared>,
        mut socket: UdpSocket,
        config: &[u8],
        addresses: UdpTurnServerAddresses,
    ) -> Result<Self, Error> {
        shared.track(&socket);
        // After `socket`, so it is dropped first when this fails.
        let tracked = Tracked(shared.clone());
        shared.inject_fault();
        let server = TurnServer::from_encoded(library, config)?;
        let listener = io.register(&mut socket)?;
        Ok(Self {
            server,
            _tracked: tracked,
            shared,
            socket,
            listener,
            ipv6: addresses.listen.is_ipv6(),
            addresses,
            epoch: Instant::now(),
            relays: HashMap::new(),
            relay_tokens: HashMap::new(),
            relay_ports: HashSet::new(),
            local_ips: LocalIps::default(),
            scopes: HashMap::new(),
            ready: VecDeque::new(),
            out: Vec::new(),
            ip: String::new(),
        })
    }

    fn now_ms(&self) -> f64 {
        self.epoch.elapsed().as_secs_f64() * 1000.0
    }

    /// Handles one batch of a socket; returns whether it may hold more.
    fn receive(&mut self, token: Token, io: &mut Io<'_>) -> Result<bool, Error> {
        let relay = self.relays.get(&token);
        let socket = match relay {
            Some(relay) => &relay.socket,
            None if token == self.listener => &self.socket,
            // Closed after the event was reported.
            None => return Ok(false),
        };
        let more = match io.batch.recv(socket) {
            Ok(more) => more,
            // The error of an earlier datagram, cleared by this call.
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::Interrupted
                        | io::ErrorKind::ConnectionRefused
                        | io::ErrorKind::ConnectionReset
                        | io::ErrorKind::HostUnreachable
                        | io::ErrorKind::NetworkUnreachable
                ) =>
            {
                return Ok(true);
            }
            // The socket itself is unusable (iOS reclaims the sockets of a
            // suspended app). A relay ends with its allocation.
            Err(error) if token == self.listener => return Err(error.into()),
            Err(_) => return Ok(false),
        };
        let now = self.now_ms();
        let mut count = 0;
        for (from, data) in io.batch.iter() {
            count += 1;
            if Scopes::needed_for(from) {
                self.scopes.entry(token).or_default().learn(from);
            }
            let from = match relay {
                Some(_) => advertised_source(from, &self.addresses, &self.relay_ports, |ip| {
                    self.local_ips
                        .contains(ip, Instant::now(), local_ips::of_this_host)
                }),
                None => from,
            };
            format_ip(&mut self.ip, from.ip());
            let address = Address {
                ip: &self.ip,
                port: from.port(),
            };
            let input = match relay {
                Some(relay) => TurnInput::RelayPacket {
                    relay_id: &relay.id,
                    address,
                    data,
                },
                None => TurnInput::ClientData {
                    transport: Transport::Udp,
                    address,
                    data,
                },
            };
            self.server.handle(now, &input, &mut self.out)?;
        }
        let c = &self.shared.counters;
        add(
            if relay.is_some() {
                &c.relay_packets_received
            } else {
                &c.client_packets_received
            },
            count,
        );
        self.carry_out(io)?;
        Ok(more)
    }

    /// Carries out the queued outputs and the ones that follow from them.
    fn carry_out(&mut self, io: &mut Io<'_>) -> Result<(), Error> {
        while !self.out.is_empty() {
            let encoded = std::mem::take(&mut self.out);
            for bind in self.carry_out_batch(&encoded, io)? {
                self.bind(bind, io)?;
            }
            if self.out.is_empty() {
                // Keep the allocation for the next turn.
                self.out = encoded;
                self.out.clear();
            }
        }
        Ok(())
    }

    fn carry_out_batch(&mut self, encoded: &[u8], io: &mut Io<'_>) -> Result<Vec<Bind>, Error> {
        let mut binds = Vec::new();
        // Datagrams for one socket (None: the server's), sent with one call.
        let mut pending: Vec<(SocketAddr, &[u8])> = Vec::new();
        let mut pending_for: Option<Token> = None;
        for output in outputs(encoded) {
            let output = output?;
            let target = match &output {
                TurnOutput::SendRelay { relay_id, .. } => self.relay_tokens.get(*relay_id).copied(),
                _ => None,
            };
            let is_send = matches!(
                output,
                TurnOutput::SendClient { .. } | TurnOutput::SendRelay { .. }
            );
            if !is_send || target != pending_for {
                self.send(pending_for, &mut pending);
                pending_for = target;
            }
            match output {
                TurnOutput::SendClient { address, data, .. } => {
                    self.queue(self.listener, &mut pending, &address, data)
                }
                TurnOutput::SendRelay { address, data, .. } => match target {
                    Some(relay) => self.queue(relay, &mut pending, &address, data),
                    None => add(&self.shared.counters.packets_dropped, 1),
                },
                TurnOutput::BindRelay {
                    allocation_id,
                    relay_id,
                } => binds.push(Bind {
                    allocation_id: allocation_id.to_owned(),
                    relay_id: relay_id.to_owned(),
                }),
                TurnOutput::CloseRelay { relay_id } => self.close_relay(relay_id, io),
                TurnOutput::Ignored { reason } => {
                    if reason != TurnIgnoreReason::BindingIndication {
                        add(&self.shared.counters.packets_ignored, 1);
                    }
                }
                TurnOutput::Error { message } => self.shared.emit(ServerEvent::ProtocolError {
                    message: message.to_owned(),
                }),
                // Only stream clients have a connection to close.
                TurnOutput::CloseClient { .. } => {}
            }
        }
        self.send(pending_for, &mut pending);
        Ok(binds)
    }

    fn queue<'d>(
        &self,
        socket: Token,
        pending: &mut Vec<(SocketAddr, &'d [u8])>,
        address: &Address<'_>,
        data: &'d [u8],
    ) {
        match address.ip.parse() {
            Ok(ip) => {
                // An IPv6 client names an IPv4 peer by its mapped address.
                let to = SocketAddr::new(IpAddr::to_canonical(&ip), address.port);
                let to = match self.scopes.get(&socket) {
                    Some(scopes) if Scopes::needed_for(to) => scopes.resolve(to),
                    _ => to,
                };
                pending.push((to, data));
            }
            // A client can name any address, but only a well-formed one gets here.
            Err(_) => add(&self.shared.counters.packets_dropped, 1),
        }
    }

    fn send(&self, target: Option<Token>, pending: &mut Vec<(SocketAddr, &[u8])>) {
        if pending.is_empty() {
            return;
        }
        let (socket, ipv6) = match target.and_then(|token| self.relays.get(&token)) {
            Some(relay) => (&relay.socket, relay.ipv6),
            None => (&self.socket, self.ipv6),
        };
        let sent = udp::send(socket, ipv6, pending);
        add(&self.shared.counters.packets_sent, sent);
        add(&self.shared.counters.packets_dropped, pending.len() - sent);
        pending.clear();
    }

    fn bind(&mut self, bind: Bind, io: &mut Io<'_>) -> Result<(), Error> {
        let now = self.now_ms();
        let (token, relay) = match self.open_relay(&bind.relay_id, io) {
            Ok(relay) => relay,
            Err(error) => {
                self.shared.emit(ServerEvent::RelayFailed {
                    message: error.to_string(),
                });
                let input = TurnInput::RelayBindFailed {
                    allocation_id: &bind.allocation_id,
                };
                return self.server.handle(now, &input, &mut self.out);
            }
        };
        let advertised = relay.advertised;
        self.shared.track(&relay.socket);
        self.relay_tokens.insert(relay.id.clone(), token);
        self.relays.insert(token, relay);
        self.relay_ports.insert(advertised.port());
        add(&self.shared.counters.open_relays, 1);
        self.shared.emit(ServerEvent::RelayOpened { address: advertised });
        format_ip(&mut self.ip, advertised.ip());
        let input = TurnInput::RelayBound {
            allocation_id: &bind.allocation_id,
            relay_id: &bind.relay_id,
            address: Address {
                ip: &self.ip,
                port: advertised.port(),
            },
        };
        self.server.handle(now, &input, &mut self.out)
    }

    fn open_relay(&self, id: &str, io: &mut Io<'_>) -> io::Result<(Token, Relay)> {
        let mut socket = UdpSocket::bind(SocketAddr::new(self.addresses.relay_ip, 0))?;
        let port = socket.local_addr()?.port();
        let token = io.register(&mut socket)?;
        let relay = Relay {
            id: id.to_owned(),
            socket,
            ipv6: self.addresses.relay_ip.is_ipv6(),
            advertised: SocketAddr::new(self.addresses.advertised_ip(), port),
        };
        Ok((token, relay))
    }

    fn close_relay(&mut self, id: &str, io: &mut Io<'_>) {
        let Some(token) = self.relay_tokens.remove(id) else {
            return;
        };
        if let Some(mut relay) = self.relays.remove(&token) {
            io.deregister(&mut relay.socket, token);
            self.shared.untrack(&relay.socket);
            self.relay_ports.remove(&relay.advertised.port());
            self.scopes.remove(&token);
            self.shared.counters.open_relays.fetch_sub(1, Ordering::Relaxed);
            self.shared.emit(ServerEvent::RelayClosed {
                address: relay.advertised,
            });
        }
    }
}

impl Session for UdpSession {
    fn socket_ready(&mut self, token: Token) {
        if !self.ready.contains(&token) {
            self.ready.push_back(token);
        }
    }

    fn turn(&mut self, io: &mut Io<'_>) -> Result<bool, Error> {
        self.shared.inject_fault();
        // One batch per socket, so that no socket starves another.
        for _ in 0..self.ready.len().min(SOCKETS_PER_TURN) {
            let Some(token) = self.ready.pop_front() else {
                break;
            };
            if self.receive(token, io)? {
                self.ready.push_back(token);
            }
        }
        Ok(!self.ready.is_empty())
    }

    fn deadline(&self) -> Option<Instant> {
        let at = self.server.next_timeout()?;
        Some(self.epoch + Duration::from_secs_f64(at / 1000.0))
    }

    fn timer(&mut self, io: &mut Io<'_>) -> Result<(), Error> {
        self.server.handle_timer(self.now_ms(), &mut self.out)?;
        self.carry_out(io)
    }
}

/// The source of a packet as a client knows it. Between two relays of this
/// server that is the relayed address of the sender: the other client gave its
/// permission to that one, not to the local address behind it.
///
/// A wrong yes lets a stranger pass as a relay, so both the port and the
/// address have to be ours. `is_local` tells whether an address is one of this
/// host; it is asked only when the relays listen on all of them.
fn advertised_source(
    from: SocketAddr,
    addresses: &UdpTurnServerAddresses,
    relay_ports: &HashSet<u16>,
    is_local: impl FnOnce(IpAddr) -> bool,
) -> SocketAddr {
    let advertised = addresses.advertised_ip();
    let bound = addresses.relay_ip.to_canonical();
    if from.ip() == advertised.to_canonical() || !relay_ports.contains(&from.port()) {
        return from;
    }
    let ours = if bound.is_unspecified() {
        is_local(from.ip())
    } else {
        from.ip() == bound
    };
    if ours {
        SocketAddr::new(advertised, from.port())
    } else {
        from
    }
}

fn format_ip(out: &mut String, ip: IpAddr) {
    use std::fmt::Write;
    out.clear();
    write!(out, "{ip}").expect("writing to a String does not fail");
}

#[cfg(test)]
pub(crate) mod tests;
