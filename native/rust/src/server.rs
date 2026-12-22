//! The TURN / STUN server with its UDP sockets: one thread receives, runs the
//! protocol, sends and keeps the timer, so no packet crosses a thread.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::os::fd::{AsRawFd, RawFd};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, PoisonError};
use std::thread::{self, JoinHandle, ThreadId};
use std::time::{Duration, Instant};

use mio::net::UdpSocket;
use mio::{Events, Interest, Poll, Token, Waker};

use crate::error::Error;
use crate::exit::Exit;
use crate::generated::schema::{Address, Transport, TurnConfig, TurnIgnoreReason, TurnInput, TurnOutput};
use crate::library::Library;
use crate::turn::{outputs, TurnServer};
use crate::udp::{self, RecvBatch, Scopes};

const WAKER: Token = Token(0);
const SERVER: Token = Token(1);
const FIRST_RELAY: usize = 2;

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

/// Called on the server's thread; it must return quickly and must not wait for
/// another thread that stops this server. A panic is caught: the server goes
/// on and the later events still arrive.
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

struct Shared {
    stop: AtomicBool,
    exit: Exit,
    counters: Counters,
    /// UDP sockets of the thread. A trapped thread keeps its stack for good, so
    /// the trap handler closes them here.
    sockets: Mutex<Vec<RawFd>>,
    events: Mutex<Option<EventHandler>>,
    #[cfg(test)]
    fault: std::sync::atomic::AtomicU8,
}

impl Shared {
    fn emit(&self, event: ServerEvent) {
        let mut handler = self.events.lock().unwrap_or_else(PoisonError::into_inner);
        let last = matches!(event, ServerEvent::Stopped { .. });
        if let Some(call) = handler.as_mut() {
            // The panic hook has printed the message.
            let _ = catch_unwind(AssertUnwindSafe(|| call(event)));
        }
        if last {
            *handler = None;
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

    fn trapped(&self, message: &str) {
        for fd in self.lock_sockets().drain(..) {
            // SAFETY: the owners of these descriptors are on the stack of the
            // trapped thread, which never runs again.
            unsafe { libc::close(fd) };
        }
        self.counters.open_relays.store(0, Ordering::Relaxed);
        self.emit(ServerEvent::Stopped {
            error: Some(Error::Trapped(message.into())),
        });
        self.exit.signal(true);
    }

    /// Runs the failure a test asked for, on the server's thread.
    fn inject_fault(&self) {
        #[cfg(test)]
        tests::run_fault(self.fault.swap(0, Ordering::AcqRel));
    }
}

/// A running TURN / STUN server on UDP. Dropping it stops it.
pub struct UdpTurnServer {
    shared: Arc<Shared>,
    waker: Arc<Waker>,
    local_address: SocketAddr,
    thread: Mutex<Option<JoinHandle<()>>>,
    thread_id: ThreadId,
}

/// Signals the end of the server's thread, also after a panic.
struct Ended(Arc<Shared>);

impl Drop for Ended {
    fn drop(&mut self) {
        self.0.exit.signal(false);
    }
}

impl UdpTurnServer {
    /// Opens the socket and starts the server's thread.
    pub fn start(
        config: &TurnConfig<'_>,
        addresses: UdpTurnServerAddresses,
        events: Option<EventHandler>,
    ) -> Result<Self, Error> {
        Self::launch(config, addresses, events, 0)
    }

    /// `fault` is for the tests: a failure to run while the server starts.
    fn launch(
        config: &TurnConfig<'_>,
        addresses: UdpTurnServerAddresses,
        events: Option<EventHandler>,
        #[cfg_attr(not(test), allow(unused_variables))] fault: u8,
    ) -> Result<Self, Error> {
        let advertised = addresses.advertised_ip();
        if advertised.to_canonical().is_unspecified() {
            return Err(Error::Config(format!(
                "clients cannot reach the relay address {advertised}; set external_relay_ip"
            )));
        }
        let encoded = config.encode();
        let poll = Poll::new()?;
        let waker = Arc::new(Waker::new(poll.registry(), WAKER)?);
        let mut socket = UdpSocket::bind(addresses.listen)?;
        let local_address = socket.local_addr()?;
        poll.registry()
            .register(&mut socket, SERVER, Interest::READABLE)?;
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            exit: Exit::default(),
            counters: Counters::default(),
            sockets: Mutex::default(),
            events: Mutex::new(events),
            #[cfg(test)]
            fault: fault.into(),
        });
        let (started, start_result) = mpsc::channel();
        let thread = thread::Builder::new().name("werift-turn-udp".into()).spawn({
            let shared = shared.clone();
            move || {
                // Declared first, so it is dropped after the sockets.
                let _ended = Ended(shared.clone());
                let (poll, socket) = (poll, socket);
                shared.track(&socket);
                let on_trap = {
                    let shared = shared.clone();
                    let started = started.clone();
                    Arc::new(move |message: &str| {
                        shared.trapped(message);
                        let _ = started.send(Err(Error::Trapped(message.into())));
                    })
                };
                let server = Library::load_with(on_trap).and_then(|library| {
                    shared.inject_fault();
                    TurnServer::from_encoded(&library, &encoded)
                });
                let server = match server {
                    Ok(server) => server,
                    Err(error) => {
                        let _ = started.send(Err(error));
                        return;
                    }
                };
                let _ = started.send(Ok(()));
                let result = catch_unwind(AssertUnwindSafe(|| {
                    Loop::new(&shared, poll, socket, server, addresses).run()
                }))
                .unwrap_or(Err(Error::Panicked));
                // The loop closed its sockets; a later trap must not close
                // whatever reuses their numbers.
                shared.lock_sockets().clear();
                shared.counters.open_relays.store(0, Ordering::Relaxed);
                shared.emit(ServerEvent::Stopped { error: result.err() });
            }
        })?;
        let server = Self {
            shared,
            waker,
            local_address,
            thread_id: thread.thread().id(),
            thread: Mutex::new(Some(thread)),
        };
        // The thread always reports, or its sender is gone with it.
        start_result.recv().unwrap_or(Err(Error::Stopped))?;
        Ok(server)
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

    /// Ends the thread and closes every socket before it returns. Safe to call
    /// again and from any thread; from an event handler it only asks for the stop.
    pub fn stop(&self) {
        self.shared.stop.store(true, Ordering::Release);
        let _ = self.waker.wake();
        if thread::current().id() != self.thread_id {
            self.shared.exit.join(&self.thread);
        }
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

struct Loop<'a> {
    /// First, so it is dropped while the sockets are still open and tracked.
    server: TurnServer,
    shared: &'a Shared,
    poll: Poll,
    socket: UdpSocket,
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
    next_token: usize,
    /// Sockets that may hold more datagrams: polling reports a socket only
    /// once until it is drained.
    ready: VecDeque<Token>,
    out: Vec<u8>,
    ip: String,
}

impl<'a> Loop<'a> {
    fn new(
        shared: &'a Shared,
        poll: Poll,
        socket: UdpSocket,
        server: TurnServer,
        addresses: UdpTurnServerAddresses,
    ) -> Self {
        Self {
            shared,
            poll,
            socket,
            ipv6: addresses.listen.is_ipv6(),
            server,
            addresses,
            epoch: Instant::now(),
            relays: HashMap::new(),
            relay_tokens: HashMap::new(),
            relay_ports: HashSet::new(),
            local_ips: LocalIps::default(),
            scopes: HashMap::new(),
            next_token: FIRST_RELAY,
            ready: VecDeque::new(),
            out: Vec::new(),
            ip: String::new(),
        }
    }

    fn now_ms(&self) -> f64 {
        self.epoch.elapsed().as_secs_f64() * 1000.0
    }

    fn run(&mut self) -> Result<(), Error> {
        let mut events = Events::with_capacity(128);
        let mut batch = RecvBatch::new();
        loop {
            let timeout = if self.ready.is_empty() {
                self.server
                    .next_timeout()
                    .map(|at| Duration::from_secs_f64((at - self.now_ms()).max(0.0) / 1000.0))
            } else {
                Some(Duration::ZERO)
            };
            match self.poll.poll(&mut events, timeout) {
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                result => result?,
            }
            if self.shared.stop.load(Ordering::Acquire) {
                return Ok(());
            }
            self.shared.inject_fault();
            for event in &events {
                if event.token() != WAKER && !self.ready.contains(&event.token()) {
                    self.ready.push_back(event.token());
                }
            }
            // One batch per socket and turn, so that no socket starves another.
            for _ in 0..self.ready.len() {
                let Some(token) = self.ready.pop_front() else {
                    break;
                };
                if self.receive(token, &mut batch)? {
                    self.ready.push_back(token);
                }
            }
            let now = self.now_ms();
            if self.server.next_timeout().is_some_and(|at| at <= now) {
                self.server.handle_timer(now, &mut self.out)?;
                self.carry_out()?;
            }
        }
    }

    /// Handles one batch of a socket; returns whether it may hold more.
    fn receive(&mut self, token: Token, batch: &mut RecvBatch) -> Result<bool, Error> {
        let relay = self.relays.get(&token);
        let socket = match relay {
            Some(relay) => &relay.socket,
            None if token == SERVER => &self.socket,
            // Closed after the event was reported.
            None => return Ok(false),
        };
        let more = match batch.recv(socket) {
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
            Err(error) if token == SERVER => return Err(error.into()),
            Err(_) => return Ok(false),
        };
        let now = self.now_ms();
        let mut count = 0;
        for (from, data) in batch.iter() {
            count += 1;
            if Scopes::needed_for(from) {
                self.scopes.entry(token).or_default().learn(from);
            }
            let from = match relay {
                Some(_) => advertised_source(from, &self.addresses, &self.relay_ports, &mut self.local_ips),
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
        self.carry_out()?;
        Ok(more)
    }

    /// Carries out the queued outputs and the ones that follow from them.
    fn carry_out(&mut self) -> Result<(), Error> {
        while !self.out.is_empty() {
            let encoded = std::mem::take(&mut self.out);
            for bind in self.carry_out_batch(&encoded)? {
                self.bind(bind)?;
            }
            if self.out.is_empty() {
                // Keep the allocation for the next turn.
                self.out = encoded;
                self.out.clear();
            }
        }
        Ok(())
    }

    fn carry_out_batch(&mut self, encoded: &[u8]) -> Result<Vec<Bind>, Error> {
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
                    self.queue(SERVER, &mut pending, &address, data)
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
                TurnOutput::CloseRelay { relay_id } => self.close_relay(relay_id),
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
                let to = SocketAddr::new(ip, address.port);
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

    fn bind(&mut self, bind: Bind) -> Result<(), Error> {
        let now = self.now_ms();
        let relay = match self.open_relay(&bind.relay_id) {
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
        let token = Token(self.next_token);
        self.next_token += 1;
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

    fn open_relay(&self, id: &str) -> io::Result<Relay> {
        let mut socket = UdpSocket::bind(SocketAddr::new(self.addresses.relay_ip, 0))?;
        let port = socket.local_addr()?.port();
        self.poll
            .registry()
            .register(&mut socket, Token(self.next_token), Interest::READABLE)?;
        Ok(Relay {
            id: id.to_owned(),
            socket,
            ipv6: self.addresses.relay_ip.is_ipv6(),
            advertised: SocketAddr::new(self.addresses.advertised_ip(), port),
        })
    }

    fn close_relay(&mut self, id: &str) {
        let Some(token) = self.relay_tokens.remove(id) else {
            return;
        };
        if let Some(mut relay) = self.relays.remove(&token) {
            let _ = self.poll.registry().deregister(&mut relay.socket);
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

/// The source of a packet as a client knows it. Between two relays of this
/// server that is the relayed address of the sender: the other client gave its
/// permission to that one, not to the local address behind it.
fn advertised_source(
    from: SocketAddr,
    addresses: &UdpTurnServerAddresses,
    relay_ports: &HashSet<u16>,
    local_ips: &mut LocalIps,
) -> SocketAddr {
    let advertised = addresses.advertised_ip();
    let bound = addresses.relay_ip.to_canonical();
    if from.ip() == advertised.to_canonical() || !relay_ports.contains(&from.port()) {
        return from;
    }
    let ours = if bound.is_unspecified() {
        local_ips.contains(from.ip(), Instant::now(), |ip| {
            // Only an address of this host can be bound.
            std::net::UdpSocket::bind((ip, 0)).is_ok()
        })
    } else {
        from.ip() == bound
    };
    if ours {
        SocketAddr::new(advertised, from.port())
    } else {
        from
    }
}

/// Which source addresses belong to this host. Remembered, since asking takes a
/// socket and a peer may send every packet from the port of an open relay.
#[derive(Default)]
struct LocalIps {
    known: HashMap<IpAddr, (bool, Instant)>,
}

impl LocalIps {
    /// Peers choose the addresses, so all are forgotten when it is full.
    const LIMIT: usize = 1024;
    /// The addresses of the host can change.
    const LIFETIME: Duration = Duration::from_secs(5);

    fn contains(&mut self, ip: IpAddr, now: Instant, ask: impl FnOnce(IpAddr) -> bool) -> bool {
        if let Some(&(local, asked)) = self.known.get(&ip) {
            if now.duration_since(asked) < Self::LIFETIME {
                return local;
            }
        }
        if self.known.len() >= Self::LIMIT {
            self.known.clear();
        }
        let local = ask(ip);
        self.known.insert(ip, (local, now));
        local
    }
}

fn format_ip(out: &mut String, ip: IpAddr) {
    use std::fmt::Write;
    out.clear();
    write!(out, "{ip}").expect("writing to a String does not fail");
}

#[cfg(test)]
mod tests;
