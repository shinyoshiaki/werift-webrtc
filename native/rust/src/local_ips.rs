//! The IP addresses of this host.

use std::collections::HashSet;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::ptr;
use std::time::{Duration, Instant};

/// The addresses of the host, read again when they are older than
/// [`LocalIps::LIFETIME`]: a peer may send every packet from the port of an
/// open relay, and each of them asks.
#[derive(Default)]
pub(crate) struct LocalIps {
    ips: HashSet<IpAddr>,
    read_at: Option<Instant>,
}

impl LocalIps {
    pub(crate) const LIFETIME: Duration = Duration::from_secs(1);

    /// Whether `ip` (canonical) is an address of the host. When `read` fails,
    /// none is: a wrong yes would let a stranger pass as this host.
    pub(crate) fn contains(
        &mut self,
        ip: IpAddr,
        now: Instant,
        read: impl FnOnce() -> io::Result<HashSet<IpAddr>>,
    ) -> bool {
        if self
            .read_at
            .is_none_or(|at| now.duration_since(at) >= Self::LIFETIME)
        {
            self.ips = read().unwrap_or_default();
            self.read_at = Some(now);
        }
        self.ips.contains(&ip)
    }
}

/// The addresses of the interfaces that are up. Binding a socket would not tell
/// whether an address is ours: with `net.ipv4.ip_nonlocal_bind` any can be bound.
pub(crate) fn of_this_host() -> io::Result<HashSet<IpAddr>> {
    let mut first = ptr::null_mut();
    // SAFETY: getifaddrs writes the head of a list that it allocates.
    if unsafe { libc::getifaddrs(&mut first) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let mut ips = HashSet::new();
    let mut next = first;
    // SAFETY: every entry stays valid until freeifaddrs, and the last one links
    // to null.
    while let Some(entry) = unsafe { next.as_ref() } {
        next = entry.ifa_next;
        if entry.ifa_flags & libc::IFF_UP as libc::c_uint == 0 {
            continue;
        }
        // SAFETY: ifa_addr is null or points to an address of its family.
        ips.extend(unsafe { ip_of(entry.ifa_addr) });
    }
    // SAFETY: `first` came from getifaddrs, and nothing refers to the list now.
    unsafe { libc::freeifaddrs(first) };
    Ok(ips)
}

/// # Safety
///
/// `address` is null or points to a socket address as large as its family needs.
unsafe fn ip_of(address: *const libc::sockaddr) -> Option<IpAddr> {
    // SAFETY: the caller guarantees it.
    let family = unsafe { address.as_ref() }?.sa_family;
    match libc::c_int::from(family) {
        libc::AF_INET => {
            // SAFETY: the family says which struct it is; it may be unaligned.
            let raw = unsafe { address.cast::<libc::sockaddr_in>().read_unaligned() };
            Some(Ipv4Addr::from(raw.sin_addr.s_addr.to_ne_bytes()).into())
        }
        libc::AF_INET6 => {
            // SAFETY: as above.
            let raw = unsafe { address.cast::<libc::sockaddr_in6>().read_unaligned() };
            Some(Ipv6Addr::from(raw.sin6_addr.s6_addr).to_canonical())
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOCAL: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
    /// TEST-NET-2: an address no host has.
    const REMOTE: IpAddr = IpAddr::V4(Ipv4Addr::new(198, 51, 100, 7));

    #[test]
    fn the_addresses_are_read_once_for_a_while() {
        // Arrange: 読んだ回数を数える。2 回目からは、アドレスが移っている
        let mut ips = LocalIps::default();
        let mut reads = 0;
        let start = Instant::now();
        let mut contains = |ip, now| {
            ips.contains(ip, now, || {
                reads += 1;
                Ok(HashSet::from([if reads == 1 { LOCAL } else { REMOTE }]))
            })
        };
        // Act: 有効な間に、送信元を変えながら多くの packet が届く
        for n in 0..5000u32 {
            assert!(!contains(IpAddr::from(n.to_be_bytes()), start));
            assert!(contains(LOCAL, start));
        }
        // Act / Assert: 有効期間が過ぎると、新しい一覧で判定する
        let later = start + LocalIps::LIFETIME;
        assert!(contains(REMOTE, later) && !contains(LOCAL, later));
        // Assert: 送信元の数によらず、読むのは有効期間に 1 回だけである
        assert_eq!(reads, 2);
    }

    #[test]
    fn no_address_is_local_when_they_cannot_be_read() {
        // Arrange: 1 度は読めている
        let mut ips = LocalIps::default();
        let start = Instant::now();
        assert!(ips.contains(LOCAL, start, || Ok(HashSet::from([LOCAL]))));
        // Act: 次に読むときは失敗する
        let later = start + LocalIps::LIFETIME;
        let local = ips.contains(LOCAL, later, || Err(io::ErrorKind::Other.into()));
        // Assert: 自分のアドレスとは見なさない
        assert!(!local);
    }

    #[test]
    fn the_interfaces_of_this_host_are_listed() {
        // Act: このホストの一覧を読む
        let ips = of_this_host().unwrap();
        // Assert: loopback があり、外部のアドレスはない（`ip_nonlocal_bind=1` でも同じ）
        assert!(ips.contains(&LOCAL), "{ips:?}");
        assert!(!ips.contains(&REMOTE), "{ips:?}");
        // Assert: 経路から選ばれる送信元アドレスも入っている
        let socket = std::net::UdpSocket::bind("0.0.0.0:0").unwrap();
        if socket.connect((REMOTE, 9)).is_ok() {
            let source = socket.local_addr().unwrap().ip();
            assert!(ips.contains(&source), "{source} {ips:?}");
        }
    }
}
