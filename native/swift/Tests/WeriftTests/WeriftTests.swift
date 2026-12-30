import Foundation
import XCTest

@testable import Werift

/// Native threads for the servers of all tests.
private let maxWorkers: UInt32 = 2

/// Used by every test that starts a server, so the limit is set before the first one.
private let loopback: TurnServerAddresses = {
    try! configureWorkerPool(config: WorkerPoolConfig(maxWorkers: maxWorkers, maxReplacements: 0))
    return TurnServerAddresses(listen: "127.0.0.1:0", relayIp: "127.0.0.1")
}()

#if os(Linux)
private func address(of server: TurnServer) -> Address {
    let parts = server.localAddress.split(separator: ":")
    return Address(ip: String(parts[0]), port: UInt16(parts[1])!)
}

/// Sends one datagram from a new loopback socket and returns the answer.
private func exchange(_ message: [UInt8], with server: TurnServer) throws -> [UInt8] {
    try UdpSocket().exchange(message, with: address(of: server))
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
        let server = try await TurnServer.start(config: testConfig, addresses: loopback)
        // Act / Assert: Binding には success、認証なしの Allocate には error が返る
        XCTAssertEqual(try exchange(bindingRequest, with: server).prefix(2), [0x01, 0x01])
        XCTAssertEqual(try exchange(firstAllocate, with: server).prefix(2), [0x01, 0x13])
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

    func testAllocateAndRelayOverUDP() async throws {
        // Arrange
        let peer = try UdpSocket()
        let client = try UdpSocket()
        try await withTurnServer(config: testConfig, addresses: loopback) { server in
            let listening = address(of: server)
            // Act / Assert: Binding は client の送信元を返す
            XCTAssertEqual(mappedAddress(try client.exchange(bindingRequest, with: listening)), client.address)
            // Act / Assert: 認証付きの Allocate で relay が開く
            let challenge = try client.exchange(firstAllocate, with: listening)
            let credentials = try XCTUnwrap(Credentials(challenge: challenge))
            let allocated = try client.exchange(credentials.allocate(), with: listening)
            XCTAssertEqual(messageType(allocated), 0x0103)
            let relayed = try XCTUnwrap(relayedAddress(allocated))
            XCTAssertEqual(relayed.ip, "127.0.0.1")
            // Act / Assert: permission の後は両方向に中継する
            let permitted = try client.exchange(credentials.createPermission(peer.address), with: listening)
            XCTAssertEqual(messageType(permitted), 0x0108)
            try client.send(sendIndication(to: peer.address, Array("to the peer".utf8)), to: listening)
            let (data, from) = try peer.receive()
            XCTAssertEqual(data, Array("to the peer".utf8))
            XCTAssertEqual(from, relayed)
            try peer.send(Array("back".utf8), to: relayed)
            XCTAssertEqual(indicationData(try client.receive().data), Array("back".utf8))
            // Act / Assert: 統計に、受け取った packet と開いている relay が出る
            let stats = server.stats()
            XCTAssertEqual(stats.clientPacketsReceived, 5)
            XCTAssertEqual(stats.relayPacketsReceived, 1)
            XCTAssertEqual(stats.openRelays, 1)
            // Act: 停止する
            await server.stop()
            // Assert: relay を開いたイベントで始まり、停止のイベントで stream が終わる
            var events: [TurnServerEvent] = []
            for await event in server.events { events.append(event) }
            XCTAssertEqual(events.first, .relayOpened(address: "127.0.0.1:\(relayed.port)"))
            XCTAssertEqual(events.last, .stopped(error: nil))
        }
    }

    func testFailedStartThrows() async throws {
        // Arrange
        var addresses = loopback
        addresses.relayIp = "x"
        // Act / Assert: 解釈できない relay IP では起動が例外になる
        do {
            _ = try await TurnServer.start(config: testConfig, addresses: addresses)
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
                let server = try await TurnServer.start(config: testConfig, addresses: loopback)
                _ = try exchange(bindingRequest, with: server)
                await server.stop()
            case 1:
                // Act: 動いている body の task をキャンセルする
                let task = Task {
                    try await withTurnServer(config: testConfig, addresses: loopback) { server in
                        for await _ in server.events {}
                    }
                }
                try await Task.sleep(nanoseconds: 5_000_000)
                task.cancel()
                _ = await task.result
            default:
                // Act: 開始の直後にキャンセルする
                let task = Task { try await TurnServer.start(config: testConfig, addresses: loopback) }
                task.cancel()
                if case .success(let server) = await task.result { await server.stop() }
            }
        }
        // Assert: server と socket は残らず、thread は上限以下で使い回されている
        let after = leftovers()
        let stats = workerPoolStats()
        XCTAssertEqual(stats.sessions, 0)
        XCTAssertLessThanOrEqual(stats.created, maxWorkers)
        XCTAssertEqual(after.threads, Int(stats.live))
        XCTAssertLessThanOrEqual(after.sockets, before.sockets)
    }

    func testServersShareTheConfiguredThreads() async throws {
        // Arrange: 上限を超える数の server を動かす
        var servers: [TurnServer] = []
        for _ in 0..<5 {
            servers.append(try await TurnServer.start(config: testConfig, addresses: loopback))
        }
        // Act / Assert: thread は上限までで、どの server も応答する
        XCTAssertEqual(workerPoolStats().live, maxWorkers)
        for server in servers {
            XCTAssertEqual(try exchange(bindingRequest, with: server).prefix(2), [0x01, 0x01])
        }
        // Act / Assert: 使い始めた後の設定は、設定のエラーになる
        XCTAssertThrowsError(try configureWorkerPool(config: WorkerPoolConfig(maxWorkers: 1, maxReplacements: 0))) {
            guard case .InvalidConfig = $0 as? WeriftError else { return XCTFail("\($0)") }
        }
        for server in servers { await server.stop() }
        XCTAssertEqual(workerPoolStats().sessions, 0)
    }
}
#endif

final class TurnSessionTests: XCTestCase {
    func testDatagramsInOutputsOut() throws {
        // Arrange
        let session = try TurnSession(config: testConfig)
        let client = Address(ip: "192.0.2.10", port: 50000)
        // Act: 応答のある packet と、壊れた packet を 1 回で渡す
        let outputs = try session.step(
            now: 0,
            inputs: [
                .clientData(transport: .udp, address: client, data: bindingRequest),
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

    func testChannelRelaysAndExpires() throws {
        // Arrange: client が認証して relay を求める
        let session = try TurnSession(config: testConfig)
        let client = Address(ip: "192.0.2.10", port: 50000)
        let peer = Address(ip: "198.51.100.20", port: 40000)
        func fromClient(_ data: [UInt8]) -> TurnInput { .clientData(transport: .udp, address: client, data: data) }
        guard case .sendClient(_, _, let challenge) = try session.step(now: 0, inputs: [fromClient(firstAllocate)])[0]
        else { return XCTFail("no challenge") }
        let credentials = try XCTUnwrap(Credentials(challenge: challenge))
        let requested = try session.step(now: 0, inputs: [fromClient(credentials.allocate())])
        guard case .bindRelay(let allocationId, let relayId) = requested[0] else { return XCTFail("\(requested)") }
        // Act: relay を開いたと知らせ、channel を作る
        let bound = TurnInput.relayBound(
            allocationId: allocationId, relayId: relayId, address: Address(ip: "203.0.113.1", port: 49152))
        let answers = try session.step(now: 0, inputs: [bound, fromClient(credentials.channelBind(0x4000, peer))])
        // Assert: Allocate と ChannelBind の成功の応答が返る
        let types = answers.map { answer -> Int? in
            guard case .sendClient(.udp, client, let data) = answer else { return nil }
            return messageType(data)
        }
        XCTAssertEqual(types, [0x0103, 0x0109])
        // Act: 両方向の packet を 1 回で渡す
        let relayed = try session.step(
            now: 1,
            inputs: [
                fromClient(channelData(0x4000, [1, 2, 3])),
                .relayPacket(relayId: relayId, address: peer, data: [4, 5]),
            ]
        )
        // Assert: 2 方向の中継が順に返る
        XCTAssertEqual(
            relayed,
            [
                .sendRelay(relayId: relayId, address: peer, data: [1, 2, 3]),
                .sendClient(transport: .udp, address: client, data: channelData(0x4000, [4, 5])),
            ]
        )
        // Act: 有効期限を過ぎた時刻で、入力なしに呼ぶ
        let expired = try session.step(now: try XCTUnwrap(session.nextTimeout()) + 3_600_000)
        // Assert: timer が動いて relay が閉じる
        XCTAssertEqual(expired, [.closeRelay(relayId: relayId)])
        try session.close()
    }

    func testZoneIsIgnored() throws {
        // Arrange: interface 名の zone が付いた IPv6 の client
        let session = try TurnSession(config: testConfig)
        let client = Address(ip: "2001:db8::2%pdp_ip0", port: 50000)
        // Act: Binding を送る
        let outputs = try session.step(
            now: 0, inputs: [.clientData(transport: .udp, address: client, data: bindingRequest)])
        // Assert: 成功の応答が、zone のない client のアドレスに返る
        guard case .sendClient(.udp, let address, let data) = outputs[0] else { return XCTFail("\(outputs)") }
        XCTAssertEqual(address, Address(ip: "2001:db8::2", port: 50000))
        XCTAssertEqual(messageType(data), 0x0101)
        try session.close()
    }
}

final class TurnServerConfigTests: XCTestCase {
    func testPasswordAlgorithmsAreOffered() throws {
        // Arrange: 401 の中の PASSWORD-ALGORITHMS（MD5 だけ）
        let md5: [UInt8] = [0, 1, 0, 0]
        for (algorithms, offered) in [([.md5], md5), ([], nil)] as [([PasswordAlgorithm], [UInt8]?)] {
            var config = testConfig
            config.passwordAlgorithms = algorithms
            let session = try TurnSession(config: config)
            // Act: 認証なしで Allocate する
            let outputs = try session.step(
                now: 0,
                inputs: [.clientData(transport: .udp, address: Address(ip: "192.0.2.10", port: 1), data: firstAllocate)]
            )
            // Assert: 選んだ方式だけが示され、空なら属性がない
            guard case .sendClient(_, _, let data) = outputs[0] else { return XCTFail("\(outputs)") }
            XCTAssertEqual(data.prefix(2), [0x01, 0x13])
            XCTAssertEqual(attribute(data, 0x8002), offered)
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
