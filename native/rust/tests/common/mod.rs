//! A minimal STUN / TURN client for the tests and benchmarks (SHA-256
//! long-term credentials, IPv4).
#![allow(dead_code)]

use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};

use aws_lc_rs::{digest, hmac};
use werift::{Address, TurnConfig, TurnCredential};

pub const USER: &str = "user";
pub const REALM: &str = "werift";
pub const PASSWORD: &str = "password";

pub const BINDING: u16 = 0x0001;
pub const ALLOCATE: u16 = 0x0003;
pub const REFRESH: u16 = 0x0004;
pub const CREATE_PERMISSION: u16 = 0x0008;
pub const CHANNEL_BIND: u16 = 0x0009;
pub const SUCCESS: u16 = 0x0100;
pub const ERROR: u16 = 0x0110;
pub const DATA_INDICATION: u16 = 0x0017;
pub const SEND_INDICATION: u16 = 0x0016;

const COOKIE: u32 = 0x2112_a442;
const USERNAME: u16 = 0x0006;
const CHANNEL_NUMBER: u16 = 0x000c;
const LIFETIME: u16 = 0x000d;
const XOR_PEER_ADDRESS: u16 = 0x0012;
const DATA: u16 = 0x0013;
const REALM_ATTRIBUTE: u16 = 0x0014;
const NONCE: u16 = 0x0015;
const XOR_RELAYED_ADDRESS: u16 = 0x0016;
const REQUESTED_TRANSPORT: u16 = 0x0019;
const MESSAGE_INTEGRITY_SHA256: u16 = 0x001c;
const PASSWORD_ALGORITHM: u16 = 0x001d;
const XOR_MAPPED_ADDRESS: u16 = 0x0020;
const PASSWORD_ALGORITHMS: u16 = 0x8002;

pub fn config() -> TurnConfig<'static> {
    TurnConfig {
        realm: REALM,
        credentials: vec![TurnCredential {
            username: USER,
            password: PASSWORD,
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

pub fn address(ip: &str, port: u16) -> Address<'_> {
    Address { ip, port }
}

/// Builds a STUN message attribute by attribute.
struct Builder(Vec<u8>);

impl Builder {
    fn new(message_type: u16, transaction: u8) -> Self {
        let mut bytes = Vec::with_capacity(256);
        bytes.extend_from_slice(&message_type.to_be_bytes());
        bytes.extend_from_slice(&[0, 0]);
        bytes.extend_from_slice(&COOKIE.to_be_bytes());
        bytes.extend_from_slice(&[transaction; 12]);
        Self(bytes)
    }

    fn put(mut self, attribute: u16, value: &[u8]) -> Self {
        self.0.extend_from_slice(&attribute.to_be_bytes());
        self.0.extend_from_slice(&(value.len() as u16).to_be_bytes());
        self.0.extend_from_slice(value);
        self.0.resize(self.0.len().next_multiple_of(4), 0);
        self.set_length(0);
        self
    }

    fn set_length(&mut self, extra: usize) {
        let length = (self.0.len() - 20 + extra) as u16;
        self.0[2..4].copy_from_slice(&length.to_be_bytes());
    }

    fn sign(mut self, key: &hmac::Key) -> Self {
        self.set_length(4 + 32);
        let tag = hmac::sign(key, &self.0);
        self.put(MESSAGE_INTEGRITY_SHA256, tag.as_ref())
    }
}

fn xor_address(address: SocketAddrV4) -> [u8; 8] {
    let port = address.port() ^ (COOKIE >> 16) as u16;
    let ip = u32::from(*address.ip()) ^ COOKIE;
    let mut out = [0, 1, 0, 0, 0, 0, 0, 0];
    out[2..4].copy_from_slice(&port.to_be_bytes());
    out[4..].copy_from_slice(&ip.to_be_bytes());
    out
}

pub fn message_type(message: &[u8]) -> u16 {
    u16::from_be_bytes([message[0], message[1]])
}

pub fn attribute(message: &[u8], wanted: u16) -> Option<&[u8]> {
    let mut rest = &message[20..];
    while rest.len() >= 4 {
        let kind = u16::from_be_bytes([rest[0], rest[1]]);
        let len = u16::from_be_bytes([rest[2], rest[3]]) as usize;
        if kind == wanted {
            return rest.get(4..4 + len);
        }
        rest = rest.get(4 + len.next_multiple_of(4)..)?;
    }
    None
}

fn read_xor_address(value: &[u8]) -> SocketAddr {
    let port = u16::from_be_bytes([value[2], value[3]]) ^ (COOKIE >> 16) as u16;
    let ip = u32::from_be_bytes(value[4..8].try_into().unwrap()) ^ COOKIE;
    SocketAddrV4::new(Ipv4Addr::from(ip), port).into()
}

pub fn mapped_address(message: &[u8]) -> SocketAddr {
    read_xor_address(attribute(message, XOR_MAPPED_ADDRESS).expect("XOR-MAPPED-ADDRESS"))
}

pub fn relayed_address(message: &[u8]) -> SocketAddr {
    read_xor_address(attribute(message, XOR_RELAYED_ADDRESS).expect("XOR-RELAYED-ADDRESS"))
}

pub fn peer_address(message: &[u8]) -> SocketAddr {
    read_xor_address(attribute(message, XOR_PEER_ADDRESS).expect("XOR-PEER-ADDRESS"))
}

pub fn indication_data(message: &[u8]) -> &[u8] {
    attribute(message, DATA).expect("DATA")
}

pub fn binding_request() -> Vec<u8> {
    Builder::new(BINDING, 1).0
}

pub fn send_indication(peer: SocketAddrV4, data: &[u8]) -> Vec<u8> {
    Builder::new(SEND_INDICATION, 9)
        .put(XOR_PEER_ADDRESS, &xor_address(peer))
        .put(DATA, data)
        .0
}

pub fn channel_data(channel: u16, data: &[u8]) -> Vec<u8> {
    let mut out = channel.to_be_bytes().to_vec();
    out.extend_from_slice(&(data.len() as u16).to_be_bytes());
    out.extend_from_slice(data);
    out
}

/// Allocate without credentials; the server answers 401 with a challenge.
pub fn first_allocate() -> Vec<u8> {
    Builder::new(ALLOCATE, 2)
        .put(REQUESTED_TRANSPORT, &[17, 0, 0, 0])
        .0
}

/// Builds authenticated requests from a 401 challenge.
pub struct Session {
    nonce: Vec<u8>,
    algorithms: Vec<u8>,
    key: hmac::Key,
}

impl Session {
    pub fn from_challenge(response: &[u8]) -> Self {
        assert_eq!(message_type(response), ALLOCATE | ERROR);
        let secret = digest::digest(&digest::SHA256, format!("{USER}:{REALM}:{PASSWORD}").as_bytes());
        Self {
            nonce: attribute(response, NONCE).expect("NONCE").to_vec(),
            algorithms: attribute(response, PASSWORD_ALGORITHMS)
                .expect("PASSWORD-ALGORITHMS")
                .to_vec(),
            key: hmac::Key::new(hmac::HMAC_SHA256, secret.as_ref()),
        }
    }

    fn request(&self, method: u16, attributes: &[(u16, &[u8])]) -> Vec<u8> {
        let mut builder = Builder::new(method, 3);
        for (attribute, value) in attributes {
            builder = builder.put(*attribute, value);
        }
        builder
            .put(USERNAME, USER.as_bytes())
            .put(REALM_ATTRIBUTE, REALM.as_bytes())
            .put(NONCE, &self.nonce)
            .put(PASSWORD_ALGORITHMS, &self.algorithms)
            .put(PASSWORD_ALGORITHM, &[0, 2, 0, 0])
            .sign(&self.key)
            .0
    }

    pub fn allocate(&self) -> Vec<u8> {
        self.request(ALLOCATE, &[(REQUESTED_TRANSPORT, &[17, 0, 0, 0])])
    }

    pub fn create_permission(&self, peer: SocketAddrV4) -> Vec<u8> {
        self.request(CREATE_PERMISSION, &[(XOR_PEER_ADDRESS, &xor_address(peer))])
    }

    pub fn channel_bind(&self, channel: u16, peer: SocketAddrV4) -> Vec<u8> {
        let [high, low] = channel.to_be_bytes();
        self.request(
            CHANNEL_BIND,
            &[
                (CHANNEL_NUMBER, &[high, low, 0, 0]),
                (XOR_PEER_ADDRESS, &xor_address(peer)),
            ],
        )
    }

    /// Refresh with lifetime 0: deletes the allocation.
    pub fn deallocate(&self) -> Vec<u8> {
        self.request(REFRESH, &[(LIFETIME, &[0; 4])])
    }
}

/// xorshift64*: reproducible test data.
pub struct Random(pub u64);

impl Random {
    pub fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    pub fn below(&mut self, bound: usize) -> usize {
        (self.next() % bound as u64) as usize
    }

    pub fn bytes(&mut self, len: usize) -> Vec<u8> {
        (0..len).map(|_| self.next() as u8).collect()
    }
}

/// A TURN client on a real UDP socket.
pub struct UdpClient {
    pub socket: std::net::UdpSocket,
    pub server: SocketAddr,
}

impl UdpClient {
    pub fn new(server: SocketAddr) -> Self {
        let socket = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        socket
            .set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .unwrap();
        Self { socket, server }
    }

    pub fn send(&self, data: &[u8]) {
        assert_eq!(self.socket.send_to(data, self.server).unwrap(), data.len());
    }

    pub fn receive(&self) -> Vec<u8> {
        let mut buffer = vec![0; 2048];
        let (len, from) = self
            .socket
            .recv_from(&mut buffer)
            .expect("a datagram from the server");
        assert_eq!(from, self.server);
        buffer.truncate(len);
        buffer
    }

    pub fn exchange(&self, request: &[u8]) -> Vec<u8> {
        self.send(request);
        self.receive()
    }

    /// Runs Allocate up to its final response (success or error).
    pub fn allocate(&self) -> (Session, Vec<u8>) {
        let session = Session::from_challenge(&self.exchange(&first_allocate()));
        let response = self.exchange(&session.allocate());
        (session, response)
    }
}

pub fn v4(address: SocketAddr) -> SocketAddrV4 {
    match address {
        SocketAddr::V4(address) => address,
        SocketAddr::V6(_) => panic!("IPv4 address expected"),
    }
}
