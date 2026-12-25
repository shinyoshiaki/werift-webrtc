//! UDP receive / send of many datagrams per system call: `recvmmsg` /
//! `sendmmsg` on Linux and Android, one call per datagram elsewhere (Apple has
//! no public API for it). One socket sends to many peers, so the batch cannot
//! be a GSO segment train to a single destination.

use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, Ipv6Addr, SocketAddr, SocketAddrV6};

use mio::net::UdpSocket;

/// Datagrams per call.
pub(crate) const BATCH: usize = 32;
/// Largest UDP payload; untouched pages of the buffers cost no memory.
const MAX_DATAGRAM: usize = 65_535;

/// Buffers for one received batch.
pub(crate) struct RecvBatch {
    data: Vec<u8>,
    received: Vec<(SocketAddr, usize)>,
}

impl RecvBatch {
    pub(crate) fn new() -> Self {
        Self {
            data: vec![0; BATCH * MAX_DATAGRAM],
            received: Vec::with_capacity(BATCH),
        }
    }

    /// Receives up to [`BATCH`] datagrams. Returns whether the socket may hold
    /// more; `false` means it was drained (it reported `WouldBlock`).
    pub(crate) fn recv(&mut self, socket: &UdpSocket) -> io::Result<bool> {
        self.received.clear();
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let result = linux::recv(socket, &mut self.data, &mut self.received);
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        let result = portable::recv(socket, &mut self.data, &mut self.received);
        match result {
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(false),
            result => result.map(|()| true),
        }
    }

    /// The received datagrams with their source (IPv4-mapped IPv6 as IPv4, a
    /// link-local address with its interface).
    pub(crate) fn iter(&self) -> impl Iterator<Item = (SocketAddr, &[u8])> {
        self.received
            .iter()
            .zip(self.data.chunks_exact(MAX_DATAGRAM))
            .map(|(&(from, len), data)| (canonical(from), &data[..len]))
    }
}

/// Sends every datagram and returns how many the kernel took. Like any UDP
/// sender it drops what does not fit the socket buffer.
pub(crate) fn send(socket: &UdpSocket, ipv6: bool, datagrams: &[(SocketAddr, &[u8])]) -> usize {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    return linux::send(socket, ipv6, datagrams);
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    portable::send(socket, ipv6, datagrams)
}

fn canonical(address: SocketAddr) -> SocketAddr {
    match address {
        SocketAddr::V6(v6) if v6.ip().to_ipv4_mapped().is_none() => {
            SocketAddrV6::new(*v6.ip(), v6.port(), 0, v6.scope_id()).into()
        }
        _ => SocketAddr::new(address.ip().to_canonical(), address.port()),
    }
}

/// Interfaces of the link-local peers of one socket. The protocol names a peer
/// by IP and port only, and such an address means nothing without the
/// interface it was heard on. The same address and port on two links is one
/// peer for the protocol: the link heard last wins.
#[derive(Default)]
pub(crate) struct Scopes {
    peers: HashMap<(Ipv6Addr, u16), Heard>,
    clock: u64,
}

struct Heard {
    scope_id: u32,
    at: u64,
}

impl Scopes {
    /// Anyone on the link can make up peers, so the oldest are forgotten.
    const LIMIT: usize = 1024;

    pub(crate) fn needed_for(address: SocketAddr) -> bool {
        matches!(address, SocketAddr::V6(v6) if v6.ip().is_unicast_link_local())
    }

    /// Remembers the interface of a received datagram.
    pub(crate) fn learn(&mut self, from: SocketAddr) {
        let SocketAddr::V6(v6) = from else { return };
        let peer = (*v6.ip(), v6.port());
        if self.peers.len() >= Self::LIMIT && !self.peers.contains_key(&peer) {
            let mut times: Vec<_> = self.peers.values().map(|heard| heard.at).collect();
            let (_, &mut median, _) = times.select_nth_unstable(Self::LIMIT / 2);
            self.peers.retain(|_, heard| heard.at >= median);
        }
        self.clock += 1;
        let heard = Heard {
            scope_id: v6.scope_id(),
            at: self.clock,
        };
        self.peers.insert(peer, heard);
    }

    /// `to` with the interface it was heard on, if any.
    pub(crate) fn resolve(&self, to: SocketAddr) -> SocketAddr {
        let SocketAddr::V6(v6) = to else { return to };
        match self.peers.get(&(*v6.ip(), v6.port())) {
            Some(heard) => SocketAddrV6::new(*v6.ip(), v6.port(), 0, heard.scope_id).into(),
            None => to,
        }
    }
}

/// The address form a socket of this family takes.
fn for_socket(address: SocketAddr, ipv6: bool) -> SocketAddr {
    match address.ip() {
        IpAddr::V4(ip) if ipv6 => SocketAddrV6::new(ip.to_ipv6_mapped(), address.port(), 0, 0).into(),
        _ => address,
    }
}

#[cfg(any(test, not(any(target_os = "linux", target_os = "android"))))]
mod portable {
    use super::*;

    pub(super) fn recv(
        socket: &UdpSocket,
        data: &mut [u8],
        received: &mut Vec<(SocketAddr, usize)>,
    ) -> io::Result<()> {
        for buffer in data.chunks_exact_mut(MAX_DATAGRAM) {
            match socket.recv_from(buffer) {
                Ok((len, from)) => received.push((from, len)),
                // The next call reports it again.
                Err(_) if !received.is_empty() => return Ok(()),
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    pub(super) fn send(socket: &UdpSocket, ipv6: bool, datagrams: &[(SocketAddr, &[u8])]) -> usize {
        datagrams
            .iter()
            .filter(|(to, data)| socket.send_to(data, for_socket(*to, ipv6)).is_ok())
            .count()
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
mod linux {
    use std::mem::{self, size_of};
    use std::net::{Ipv4Addr, Ipv6Addr};
    use std::os::fd::AsRawFd;
    use std::ptr;

    use super::*;

    pub(super) fn recv(
        socket: &UdpSocket,
        data: &mut [u8],
        received: &mut Vec<(SocketAddr, usize)>,
    ) -> io::Result<()> {
        // SAFETY: all-zero is a valid value of these C structs.
        let (mut names, mut iovecs, mut headers) = unsafe {
            (
                mem::zeroed::<[libc::sockaddr_storage; BATCH]>(),
                mem::zeroed::<[libc::iovec; BATCH]>(),
                mem::zeroed::<[libc::mmsghdr; BATCH]>(),
            )
        };
        for (i, buffer) in data.chunks_exact_mut(MAX_DATAGRAM).take(BATCH).enumerate() {
            iovecs[i] = libc::iovec {
                iov_base: buffer.as_mut_ptr().cast(),
                iov_len: buffer.len(),
            };
            let header = &mut headers[i].msg_hdr;
            header.msg_name = ptr::from_mut(&mut names[i]).cast();
            header.msg_namelen = size_of::<libc::sockaddr_storage>() as _;
            header.msg_iov = &mut iovecs[i];
            header.msg_iovlen = 1;
        }
        let count = socket.try_io(|| {
            // SAFETY: every header points to a live name and buffer of the
            // stated length.
            let count = unsafe {
                libc::recvmmsg(
                    socket.as_raw_fd(),
                    headers.as_mut_ptr(),
                    BATCH as _,
                    libc::MSG_DONTWAIT as _,
                    ptr::null_mut(),
                )
            };
            usize::try_from(count).map_err(|_| io::Error::last_os_error())
        })?;
        for (name, header) in names.iter().zip(&headers).take(count) {
            received.push((read_address(name)?, header.msg_len as usize));
        }
        Ok(())
    }

    pub(super) fn send(socket: &UdpSocket, ipv6: bool, datagrams: &[(SocketAddr, &[u8])]) -> usize {
        datagrams
            .chunks(BATCH)
            .map(|chunk| send_chunk(socket, ipv6, chunk))
            .sum()
    }

    fn send_chunk(socket: &UdpSocket, ipv6: bool, datagrams: &[(SocketAddr, &[u8])]) -> usize {
        // SAFETY: all-zero is a valid value of these C structs.
        let (mut names, mut iovecs, mut headers) = unsafe {
            (
                mem::zeroed::<[libc::sockaddr_storage; BATCH]>(),
                mem::zeroed::<[libc::iovec; BATCH]>(),
                mem::zeroed::<[libc::mmsghdr; BATCH]>(),
            )
        };
        for (i, (to, data)) in datagrams.iter().enumerate() {
            iovecs[i] = libc::iovec {
                // sendmmsg only reads the buffer.
                iov_base: data.as_ptr().cast_mut().cast(),
                iov_len: data.len(),
            };
            let header = &mut headers[i].msg_hdr;
            header.msg_namelen = write_address(&mut names[i], for_socket(*to, ipv6));
            header.msg_name = ptr::from_mut(&mut names[i]).cast();
            header.msg_iov = &mut iovecs[i];
            header.msg_iovlen = 1;
        }
        let mut sent = 0;
        let mut at = 0;
        while at < datagrams.len() {
            let rest = &mut headers[at..datagrams.len()];
            let result = socket.try_io(|| {
                // SAFETY: every header points to a live name and buffer of the
                // stated length.
                let count = unsafe {
                    libc::sendmmsg(
                        socket.as_raw_fd(),
                        rest.as_mut_ptr(),
                        rest.len() as _,
                        libc::MSG_DONTWAIT as _,
                    )
                };
                usize::try_from(count).map_err(|_| io::Error::last_os_error())
            });
            match result {
                Ok(count) => {
                    sent += count;
                    at += count;
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                // The call reports the error of its first datagram: skip that one.
                Err(_) => at += 1,
            }
        }
        sent
    }

    fn write_address(storage: &mut libc::sockaddr_storage, address: SocketAddr) -> libc::socklen_t {
        match address {
            SocketAddr::V4(v4) => {
                let raw = libc::sockaddr_in {
                    sin_family: libc::AF_INET as _,
                    sin_port: v4.port().to_be(),
                    sin_addr: libc::in_addr {
                        s_addr: u32::from_ne_bytes(v4.ip().octets()),
                    },
                    sin_zero: [0; 8],
                };
                // SAFETY: sockaddr_storage is large and aligned enough for every address.
                unsafe { ptr::from_mut(storage).cast::<libc::sockaddr_in>().write(raw) };
                size_of::<libc::sockaddr_in>() as _
            }
            SocketAddr::V6(v6) => {
                let raw = libc::sockaddr_in6 {
                    sin6_family: libc::AF_INET6 as _,
                    sin6_port: v6.port().to_be(),
                    sin6_flowinfo: v6.flowinfo(),
                    sin6_addr: libc::in6_addr {
                        s6_addr: v6.ip().octets(),
                    },
                    sin6_scope_id: v6.scope_id(),
                };
                // SAFETY: as above.
                unsafe { ptr::from_mut(storage).cast::<libc::sockaddr_in6>().write(raw) };
                size_of::<libc::sockaddr_in6>() as _
            }
        }
    }

    fn read_address(storage: &libc::sockaddr_storage) -> io::Result<SocketAddr> {
        match libc::c_int::from(storage.ss_family) {
            libc::AF_INET => {
                // SAFETY: the family says which struct the storage holds.
                let raw = unsafe { &*ptr::from_ref(storage).cast::<libc::sockaddr_in>() };
                let ip = Ipv4Addr::from(raw.sin_addr.s_addr.to_ne_bytes());
                Ok(SocketAddr::new(ip.into(), u16::from_be(raw.sin_port)))
            }
            libc::AF_INET6 => {
                // SAFETY: as above.
                let raw = unsafe { &*ptr::from_ref(storage).cast::<libc::sockaddr_in6>() };
                let ip = Ipv6Addr::from(raw.sin6_addr.s6_addr);
                Ok(SocketAddrV6::new(
                    ip,
                    u16::from_be(raw.sin6_port),
                    raw.sin6_flowinfo,
                    raw.sin6_scope_id,
                )
                .into())
            }
            _ => Err(io::ErrorKind::InvalidData.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bind(address: &str) -> (UdpSocket, SocketAddr) {
        let socket = UdpSocket::bind(address.parse().unwrap()).unwrap();
        let address = socket.local_addr().unwrap();
        (socket, address)
    }

    /// Reads until `count` datagrams arrived.
    fn receive(
        mut recv: impl FnMut() -> Vec<(SocketAddr, Vec<u8>)>,
        count: usize,
    ) -> Vec<(SocketAddr, Vec<u8>)> {
        let mut all = Vec::new();
        for _ in 0..1000 {
            all.extend(recv());
            if all.len() >= count {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        all
    }

    #[test]
    fn one_socket_reaches_many_peers_in_order() {
        // Arrange: 2 つの宛先に、1 回の呼び出しの上限を超える件数を交互に送る
        let (sender, from) = bind("127.0.0.1:0");
        let (first, first_address) = bind("127.0.0.1:0");
        let (second, second_address) = bind("127.0.0.1:0");
        let payloads: Vec<_> = (0..BATCH * 2 + 5).map(|i| vec![i as u8; i * 7]).collect();
        let datagrams: Vec<_> = payloads
            .iter()
            .enumerate()
            .map(|(i, data)| ([first_address, second_address][i % 2], data.as_slice()))
            .collect();
        // Act: 1 回の呼び出しで全件を送る
        assert_eq!(send(&sender, false, &datagrams), datagrams.len());
        // Assert: 宛先ごとに、長さ 0 の datagram も含めて、送った順に届く
        for (n, socket) in [first, second].iter().enumerate() {
            let expected: Vec<_> = payloads
                .iter()
                .skip(n)
                .step_by(2)
                .map(|data| (from, data.clone()))
                .collect();
            let mut batch = RecvBatch::new();
            let received = receive(
                || match batch.recv(socket).unwrap() {
                    true => batch.iter().map(|(from, data)| (from, data.to_vec())).collect(),
                    false => vec![],
                },
                expected.len(),
            );
            assert_eq!(received, expected);
            assert!(!batch.recv(socket).unwrap(), "drained");
        }
    }

    #[test]
    fn the_portable_path_gives_the_same_datagrams() {
        // Arrange
        let (sender, from) = bind("127.0.0.1:0");
        let (receiver, to) = bind("127.0.0.1:0");
        let payloads: Vec<_> = (0..40u8).map(|i| vec![i; 100]).collect();
        let datagrams: Vec<_> = payloads.iter().map(|data| (to, data.as_slice())).collect();
        // Act: 1 件ずつ送る経路で全件を送る
        assert_eq!(portable::send(&sender, false, &datagrams), 40);
        // Assert: 受信の経路でも、全件が送信元付きで順に届く
        let mut data = vec![0; BATCH * MAX_DATAGRAM];
        let received = receive(
            || {
                let mut meta = Vec::new();
                let _ = portable::recv(&receiver, &mut data, &mut meta);
                meta.iter()
                    .zip(data.chunks_exact(MAX_DATAGRAM))
                    .map(|(&(from, len), data)| (from, data[..len].to_vec()))
                    .collect()
            },
            40,
        );
        assert_eq!(
            received,
            payloads.into_iter().map(|data| (from, data)).collect::<Vec<_>>()
        );
    }

    #[test]
    fn a_dual_stack_socket_shows_ipv4_peers_as_ipv4() {
        // Arrange: IPv6 が使えない環境では、この組み合わせ自体がない
        let Ok(server) = UdpSocket::bind("[::]:0".parse().unwrap()) else {
            return;
        };
        let port = server.local_addr().unwrap().port();
        let (client, client_address) = bind("127.0.0.1:0");
        // Act: IPv4 の client から送り、見えた送信元に返す
        send(
            &client,
            false,
            &[(SocketAddr::new("127.0.0.1".parse().unwrap(), port), b"ping")],
        );
        let mut batch = RecvBatch::new();
        let received = receive(
            || match batch.recv(&server).unwrap() {
                true => batch.iter().map(|(from, data)| (from, data.to_vec())).collect(),
                false => vec![],
            },
            1,
        );
        assert_eq!(send(&server, true, &[(received[0].0, b"pong")]), 1);
        // Assert: IPv4 の送信元として見え、返信できる
        assert_eq!(received, [(client_address, b"ping".to_vec())]);
    }

    fn link_local(host: u16, port: u16, scope_id: u32) -> SocketAddr {
        SocketAddrV6::new(Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, host), port, 0, scope_id).into()
    }

    #[test]
    fn a_link_local_source_keeps_its_interface() {
        // Arrange: 受信した形のアドレス
        let mapped = "[::ffff:192.0.2.1]:5".parse().unwrap();
        // Act / Assert: link-local は interface を残し、IPv4-mapped は IPv4 になる
        assert_eq!(canonical(link_local(1, 5, 7)), link_local(1, 5, 7));
        assert_eq!(canonical(mapped), "192.0.2.1:5".parse().unwrap());
    }

    #[test]
    fn a_link_local_peer_is_answered_on_the_interface_it_was_heard_on() {
        // Arrange: 2 つの interface に 1 つずつ peer がいる
        let mut scopes = Scopes::default();
        scopes.learn(link_local(1, 5, 7));
        scopes.learn(link_local(2, 5, 8));
        // Act / Assert: それぞれの interface が戻り、知らない peer はそのまま
        assert_eq!(scopes.resolve(link_local(1, 5, 0)), link_local(1, 5, 7));
        assert_eq!(scopes.resolve(link_local(2, 5, 0)), link_local(2, 5, 8));
        assert_eq!(scopes.resolve(link_local(1, 6, 0)), link_local(1, 6, 0));
        // Act / Assert: 別の interface に移った peer には、新しいほうで返す
        scopes.learn(link_local(1, 5, 8));
        assert_eq!(scopes.resolve(link_local(1, 5, 0)), link_local(1, 5, 8));
    }

    #[test]
    fn made_up_link_local_peers_do_not_grow_the_table_or_evict_an_active_one() {
        // Arrange
        let mut scopes = Scopes::default();
        for i in 0..5000u16 {
            // Act: 送信元を変え続ける中で、1 つの peer だけが送り続ける
            scopes.learn(link_local(2, i, 8));
            if i % 100 == 0 {
                scopes.learn(link_local(1, 5, 7));
            }
            // Assert: 件数は上限以下で、送り続ける peer は残る
            assert!(scopes.peers.len() <= Scopes::LIMIT);
            assert_eq!(scopes.resolve(link_local(1, 5, 0)), link_local(1, 5, 7));
        }
    }

    #[test]
    fn a_datagram_that_cannot_be_sent_does_not_stop_the_batch() {
        // Arrange: 2 件目は、UDP の最大を超える
        let (sender, _) = bind("127.0.0.1:0");
        let (_receiver, to) = bind("127.0.0.1:0");
        let too_large = vec![0; 70_000];
        // Act / Assert: 残りは送られる
        assert_eq!(
            send(&sender, false, &[(to, b"a"), (to, &too_large), (to, b"b")]),
            2
        );
    }
}
