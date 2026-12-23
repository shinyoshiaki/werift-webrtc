import Foundation
import XCTest

@testable import Werift

private let config = TurnServerConfig(
    realm: "werift", credentials: [TurnCredential(username: "user", password: "password")]
)
private let loopback = TurnServerAddresses(listen: "127.0.0.1:0", relayIp: "127.0.0.1")

/// A STUN message without attributes, or with REQUESTED-TRANSPORT for Allocate.
private func request(_ type: UInt8, attributes: [UInt8] = []) -> [UInt8] {
    [0, type, 0, UInt8(attributes.count), 0x21, 0x12, 0xa4, 0x42] + [UInt8](repeating: 7, count: 12) + attributes
}
private let binding = request(1)
private let allocate = request(3, attributes: [0, 0x19, 0, 4, 17, 0, 0, 0])

#if os(Linux)
/// Sends one datagram from a new loopback socket and returns the answer.
private func exchange(_ message: [UInt8], with server: String) throws -> [UInt8] {
    let descriptor = socket(AF_INET, Int32(SOCK_DGRAM.rawValue), 0)
    defer { close(descriptor) }
    var timeout = timeval(tv_sec: 5, tv_usec: 0)
    setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    var address = sockaddr_in()
    address.sin_family = sa_family_t(AF_INET)
    address.sin_port = UInt16(server.split(separator: ":")[1])!.bigEndian
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    let connected = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
        }
    }
    XCTAssertEqual(connected, 0)
    XCTAssertEqual(send(descriptor, message, message.count, 0), message.count)
    var buffer = [UInt8](repeating: 0, count: 2048)
    let length = recv(descriptor, &buffer, buffer.count, 0)
    guard length > 0 else { throw POSIXError(.ETIMEDOUT) }
    return Array(buffer[..<length])
}

/// Descriptors of sockets and native threads of this process.
private func leftovers() -> (sockets: Int, threads: Int) {
    let files = FileManager.default
    let links = (try? files.contentsOfDirectory(atPath: "/proc/self/fd")) ?? []
    let sockets = links.filter {
        ((try? files.destinationOfSymbolicLink(atPath: "/proc/self/fd/\($0)")) ?? "").hasPrefix("socket:")
    }
    let tasks = (try? files.contentsOfDirectory(atPath: "/proc/self/task")) ?? []
    let threads = tasks.filter {
        ((try? String(contentsOfFile: "/proc/self/task/\($0)/comm", encoding: .utf8)) ?? "").hasPrefix("werift")
    }
    return (sockets.count, threads.count)
}

final class TurnServerTests: XCTestCase {
    func testBindingAndEventsOverUDP() async throws {
        // Arrange
        let server = try await TurnServer.start(config: config, addresses: loopback)
        // Act / Assert: Binding には success、認証なしの Allocate には error が返る
        XCTAssertEqual(try exchange(binding, with: server.localAddress).prefix(2), [0x01, 0x01])
        XCTAssertEqual(try exchange(allocate, with: server.localAddress).prefix(2), [0x01, 0x13])
        // Act / Assert: 統計と、回線の変化の通知
        server.networkChanged()
        XCTAssertEqual(server.stats().clientPacketsReceived, 2)
        XCTAssertEqual(server.stats().networkChanges, 1)
        // Act: 停止する
        await server.stop()
        // Assert: 停止のイベントで stream が終わる
        var events: [TurnServerEvent] = []
        for await event in server.events { events.append(event) }
        XCTAssertEqual(events, [.stopped(error: nil)])
    }

    func testFailedStartThrows() async throws {
        // Arrange
        var addresses = loopback
        addresses.relayIp = "x"
        // Act / Assert: 解釈できない relay IP では起動が例外になる
        do {
            _ = try await TurnServer.start(config: config, addresses: addresses)
            XCTFail("start must throw")
        } catch let error as WeriftError {
            XCTAssertEqual(error, .InvalidAddress(address: "x"))
        }
    }

    func testRepeatedStartStopAndCancelLeaveNothing() async throws {
        // Arrange
        let before = leftovers()
        for round in 0..<60 {
            switch round % 3 {
            case 0:
                // Act: stop で止める
                let server = try await TurnServer.start(config: config, addresses: loopback)
                _ = try exchange(binding, with: server.localAddress)
                await server.stop()
            case 1:
                // Act: 動いている body の task をキャンセルする
                let task = Task {
                    try await withTurnServer(config: config, addresses: loopback) { server in
                        for await _ in server.events {}
                    }
                }
                try await Task.sleep(nanoseconds: 5_000_000)
                task.cancel()
                _ = await task.result
            default:
                // Act: 開始の直後にキャンセルする
                let task = Task { try await TurnServer.start(config: config, addresses: loopback) }
                task.cancel()
                if case .success(let server) = await task.result { await server.stop() }
            }
        }
        // Assert: thread と socket が残っていない
        var after = leftovers()
        // A joined thread stays listed until the kernel has removed it.
        for _ in 0..<5000 where after.threads != 0 {
            try await Task.sleep(nanoseconds: 1_000_000)
            after = leftovers()
        }
        XCTAssertEqual(after.threads, 0)
        XCTAssertLessThanOrEqual(after.sockets, before.sockets)
    }
}
#endif

final class TurnSessionTests: XCTestCase {
    func testDatagramsInOutputsOut() throws {
        // Arrange
        let session = try TurnSession(config: config)
        let client = Address(ip: "192.0.2.10", port: 50000)
        // Act: 応答のある packet と、壊れた packet を 1 回で渡す
        let outputs = try session.step(
            now: 0,
            inputs: [
                .clientData(transport: .udp, address: client, data: binding),
                .clientData(transport: .udp, address: client, data: [9]),
            ]
        )
        // Assert: 応答と無視の理由が返り、timer はない
        guard case .sendClient(.udp, client, let data) = outputs[0] else { return XCTFail("\(outputs)") }
        XCTAssertEqual(data.prefix(2), [0x01, 0x01])
        XCTAssertEqual(outputs[1], .ignored(reason: .nonStun))
        XCTAssertNil(try session.nextTimeout())
        // Act / Assert: 別の thread からの呼び出しと、閉じた後の呼び出しは失敗する
        nonisolated(unsafe) let shared = session
        nonisolated(unsafe) var failure: Error?
        let thread = Thread { do { try shared.close() } catch { failure = error } }
        thread.start()
        while !thread.isFinished { usleep(1000) }
        XCTAssertEqual((failure as? NativeError)?.description, "the session belongs to another thread")
        try session.close()
        XCTAssertThrowsError(try session.step(now: 0))
    }
}

final class TurnServerConfigTests: XCTestCase {
    func testPasswordAlgorithmsAreOffered() throws {
        // Arrange: 401 の中の PASSWORD-ALGORITHMS（MD5 だけ）
        let md5: [UInt8] = [0x80, 0x02, 0, 4, 0, 1, 0, 0]
        let header = md5.prefix(2)
        for (algorithms, offered) in [([.md5], md5), ([], [])] as [([PasswordAlgorithm], [UInt8])] {
            var config = config
            config.passwordAlgorithms = algorithms
            let session = try TurnSession(config: config)
            // Act: 認証なしで Allocate する
            let outputs = try session.step(
                now: 0,
                inputs: [.clientData(transport: .udp, address: Address(ip: "192.0.2.10", port: 1), data: allocate)]
            )
            // Assert: 選んだ方式だけが示され、空なら属性がない
            guard case .sendClient(_, _, let data) = outputs[0] else { return XCTFail("\(outputs)") }
            XCTAssertEqual(data.prefix(2), [0x01, 0x13])
            var found: [UInt8] = []
            var at = 20
            while at + 4 <= data.count {
                let end = at + 4 + (Int(data[at + 2]) << 8 | Int(data[at + 3]))
                if data[at..<at + 2].elementsEqual(header) { found = Array(data[at..<end]) }
                at = (end + 3) & ~3
            }
            XCTAssertEqual(found, offered)
            try session.close()
        }
    }
}

final class SrtpSessionTests: XCTestCase {
    func testBatchesSinglePacketsAndReplays() throws {
        for profile in SrtpProfile.allCases {
            // Arrange: 送信と受信に同じ鍵（テスト専用）を使う session と、2 件の packet
            let key = [UInt8](repeating: 1, count: 16)
            let salt = [UInt8](repeating: 2, count: profile == .aeadAes128Gcm ? 12 : 14)
            let session = try SrtpSession(
                profile: profile, localKey: key, localSalt: salt, remoteKey: key, remoteSalt: salt)
            let plain = (0..<2).map { [0x80, 96, 0, UInt8($0), 0, 0, 0, 1, 0, 0, 0, 9, 1, 2, 3] as [UInt8] }
            let stride = 64
            var packets = plain.flatMap { $0 + [UInt8](repeating: 0, count: stride - $0.count) }
            var lengths = plain.map { Int32($0.count) }
            // Act: 保護し、2 件目を壊してから戻す
            let succeeded = try packets.withUnsafeMutableBufferPointer {
                XCTAssertEqual(try session.process(.protectRtp, packets: $0, stride: stride, lengths: &lengths), 2)
                $0[stride + 13] ^= 1
                return try session.process(.unprotectRtp, packets: $0, stride: stride, lengths: &lengths)
            }
            // Assert: 1 件だけ成功し、壊した 2 件目は失敗のコードになる
            XCTAssertEqual(succeeded, 1)
            XCTAssertEqual(lengths, [15, SrtpError.failed.rawValue])
            XCTAssertEqual(Array(packets[..<15]), plain[0])
            // Act / Assert: 1 件ずつの呼び出しと、再送の拒否
            let report: [UInt8] = [0x80, 201, 0, 1, 0, 0, 0, 9]
            let protected = try session.process(.protectRtcp, packet: report)
            XCTAssertEqual(try session.process(.unprotectRtcp, packet: protected), report)
            XCTAssertThrowsError(try session.process(.unprotectRtcp, packet: protected)) {
                XCTAssertEqual($0 as? SrtpError, .replayed)
            }
            // Act / Assert: 閉じた後は使えない
            try session.close()
            XCTAssertThrowsError(try session.process(.protectRtp, packet: report))
        }
    }
}
