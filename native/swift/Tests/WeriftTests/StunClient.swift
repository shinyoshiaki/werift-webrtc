// A minimal STUN / TURN client for the tests (SHA-256 long-term credentials,
// IPv4). The Swift image has no crypto module, so SHA-256 is written out here.
import Foundation

@testable import Werift

let testConfig = TurnServerConfig(
    realm: "werift", credentials: [TurnCredential(username: "user", password: "password")]
)

private let cookie: [UInt8] = [0x21, 0x12, 0xa4, 0x42]

private func bigEndian(_ value: Int) -> [UInt8] { [UInt8(value >> 8 & 0xff), UInt8(value & 0xff)] }

/// Builds one STUN message.
private struct Message {
    private let type: Int
    private var body: [UInt8] = []

    init(_ type: Int) { self.type = type }

    func adding(_ attribute: Int, _ value: [UInt8]) -> Message {
        var next = self
        next.body += bigEndian(attribute) + bigEndian(value.count) + value
        next.body += [UInt8](repeating: 0, count: -value.count & 3)
        return next
    }

    func bytes(extraLength: Int = 0) -> [UInt8] {
        bigEndian(type) + bigEndian(body.count + extraLength) + cookie + [UInt8](repeating: 7, count: 12) + body
    }

    /// With MESSAGE-INTEGRITY-SHA256.
    func signed(_ key: [UInt8]) -> [UInt8] {
        adding(0x001c, hmacSha256(key: key, bytes(extraLength: 4 + 32))).bytes()
    }
}

let bindingRequest = Message(0x0001).bytes()
/// An Allocate without credentials.
let firstAllocate = Message(0x0003).adding(0x0019, [17, 0, 0, 0]).bytes()

func sendIndication(to peer: Address, _ data: [UInt8]) -> [UInt8] {
    Message(0x0016).adding(0x0012, xorAddress(peer)).adding(0x0013, data).bytes()
}

func channelData(_ channel: Int, _ data: [UInt8]) -> [UInt8] { bigEndian(channel) + bigEndian(data.count) + data }

func messageType(_ message: [UInt8]) -> Int { Int(message[0]) << 8 | Int(message[1]) }

func attribute(_ message: [UInt8], _ wanted: Int) -> [UInt8]? {
    var at = 20
    while at + 4 <= message.count {
        let end = at + 4 + (Int(message[at + 2]) << 8 | Int(message[at + 3]))
        if messageType(Array(message[at..<at + 2])) == wanted { return Array(message[at + 4..<end]) }
        at = (end + 3) & ~3
    }
    return nil
}

func mappedAddress(_ message: [UInt8]) -> Address? { attribute(message, 0x0020).map(readXorAddress) }
func relayedAddress(_ message: [UInt8]) -> Address? { attribute(message, 0x0016).map(readXorAddress) }
func indicationData(_ message: [UInt8]) -> [UInt8]? { attribute(message, 0x0013) }

private func xorAddress(_ address: Address) -> [UInt8] {
    let ip = address.ip.split(separator: ".").map { UInt8($0)! }
    return [0, 1] + bigEndian(Int(address.port) ^ 0x2112) + zip(ip, cookie).map { $0 ^ $1 }
}

private func readXorAddress(_ value: [UInt8]) -> Address {
    let port = (UInt16(value[2]) << 8 | UInt16(value[3])) ^ 0x2112
    let ip = zip(value[4..<8], cookie).map { String($0 ^ $1) }
    return Address(ip: ip.joined(separator: "."), port: port)
}

/// Builds authenticated requests from the 401 response of the first Allocate.
struct Credentials {
    private let nonce: [UInt8]
    private let algorithms: [UInt8]
    private let key = sha256(Array("user:werift:password".utf8))

    init?(challenge: [UInt8]) {
        guard let nonce = attribute(challenge, 0x0015), let algorithms = attribute(challenge, 0x8002) else { return nil }
        self.nonce = nonce
        self.algorithms = algorithms
    }

    func allocate() -> [UInt8] { sign(Message(0x0003).adding(0x0019, [17, 0, 0, 0])) }

    func createPermission(_ peer: Address) -> [UInt8] { sign(Message(0x0008).adding(0x0012, xorAddress(peer))) }

    func channelBind(_ channel: Int, _ peer: Address) -> [UInt8] {
        sign(Message(0x0009).adding(0x000c, bigEndian(channel) + [0, 0]).adding(0x0012, xorAddress(peer)))
    }

    private func sign(_ message: Message) -> [UInt8] {
        message
            .adding(0x0006, Array("user".utf8))
            .adding(0x0014, Array("werift".utf8))
            .adding(0x0015, nonce)
            .adding(0x8002, algorithms)
            .adding(0x001d, [0, 2, 0, 0])
            .signed(key)
    }
}

private func hmacSha256(key: [UInt8], _ message: [UInt8]) -> [UInt8] {
    let block = key + [UInt8](repeating: 0, count: 64 - key.count)
    return sha256(block.map { $0 ^ 0x5c } + sha256(block.map { $0 ^ 0x36 } + message))
}

private let roundConstants: [UInt32] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

func sha256(_ message: [UInt8]) -> [UInt8] {
    func rotate(_ x: UInt32, _ n: UInt32) -> UInt32 { x >> n | x << (32 - n) }
    var state: [UInt32] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]
    var data = message + [0x80]
    data += [UInt8](repeating: 0, count: (120 - data.count % 64) % 64)
    data += withUnsafeBytes(of: UInt64(message.count * 8).bigEndian, Array.init)
    for start in stride(from: 0, to: data.count, by: 64) {
        var w = (0..<16).map { i in data[start + i * 4..<start + i * 4 + 4].reduce(UInt32(0)) { $0 << 8 | UInt32($1) } }
        for i in 16..<64 {
            let s0: UInt32 = rotate(w[i - 15], 7) ^ rotate(w[i - 15], 18) ^ (w[i - 15] >> 3)
            let s1: UInt32 = rotate(w[i - 2], 17) ^ rotate(w[i - 2], 19) ^ (w[i - 2] >> 10)
            w.append(w[i - 16] &+ s0 &+ w[i - 7] &+ s1)
        }
        var v = state
        for i in 0..<64 {
            let s1: UInt32 = rotate(v[4], 6) ^ rotate(v[4], 11) ^ rotate(v[4], 25)
            let choice: UInt32 = (v[4] & v[5]) ^ (~v[4] & v[6])
            let t1: UInt32 = v[7] &+ s1 &+ choice &+ roundConstants[i] &+ w[i]
            let s0: UInt32 = rotate(v[0], 2) ^ rotate(v[0], 13) ^ rotate(v[0], 22)
            let majority: UInt32 = (v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2])
            v = [t1 &+ s0 &+ majority, v[0], v[1], v[2], v[3] &+ t1, v[4], v[5], v[6]]
        }
        state = zip(state, v).map { $0 &+ $1 }
    }
    return state.flatMap { withUnsafeBytes(of: $0.bigEndian, Array.init) }
}

#if os(Linux)
/// A UDP socket on 127.0.0.1 that waits up to 5 seconds for a datagram.
final class UdpSocket {
    private let descriptor = socket(AF_INET, Int32(SOCK_DGRAM.rawValue), 0)
    let address: Address

    init() throws {
        var timeout = timeval(tv_sec: 5, tv_usec: 0)
        setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        var local = Self.encode(Address(ip: "127.0.0.1", port: 0))
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        let descriptor = descriptor
        let result = Self.withSockaddr(&local) { bind(descriptor, $0, size) | getsockname(descriptor, $0, &size) }
        address = Self.decode(local)
        guard result == 0 else { throw POSIXError(.EADDRNOTAVAIL) }
    }

    deinit { close(descriptor) }

    func send(_ message: [UInt8], to address: Address) throws {
        var remote = Self.encode(address)
        let sent = Self.withSockaddr(&remote) {
            sendto(descriptor, message, message.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
        }
        guard sent == message.count else { throw POSIXError(.EIO) }
    }

    func receive() throws -> (data: [UInt8], from: Address) {
        var buffer = [UInt8](repeating: 0, count: 2048)
        var remote = sockaddr_in()
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        let length = Self.withSockaddr(&remote) { recvfrom(descriptor, &buffer, buffer.count, 0, $0, &size) }
        guard length > 0 else { throw POSIXError(.ETIMEDOUT) }
        return (Array(buffer[..<length]), Self.decode(remote))
    }

    /// Sends a request and returns the answer.
    func exchange(_ message: [UInt8], with server: Address) throws -> [UInt8] {
        try send(message, to: server)
        return try receive().data
    }

    private static func encode(_ address: Address) -> sockaddr_in {
        var out = sockaddr_in()
        out.sin_family = sa_family_t(AF_INET)
        out.sin_port = address.port.bigEndian
        out.sin_addr.s_addr = inet_addr(address.ip)
        return out
    }

    private static func decode(_ address: sockaddr_in) -> Address {
        Address(ip: String(cString: inet_ntoa(address.sin_addr)), port: UInt16(bigEndian: address.sin_port))
    }

    private static func withSockaddr<T>(_ address: inout sockaddr_in, _ body: (UnsafeMutablePointer<sockaddr>) -> T) -> T {
        withUnsafeMutablePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1, body) }
    }
}
#endif
