//! SRTP / SRTCP against the vectors recorded on Node.js (packages/rtp).

use werift::{
    host_crypto_calls, Error, Library, SrtpError, SrtpMasterKey, SrtpOperation, SrtpProfile, SrtpSession,
    SRTP_MAX_OVERHEAD,
};

const VECTORS: &str = include_str!("../../smoke/srtp_vectors.txt");
const KEY: [u8; 16] = [1; 16];

fn hex(text: &str) -> Vec<u8> {
    if text == "-" {
        return Vec::new();
    }
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
        .collect()
}

fn operation(name: &str) -> SrtpOperation {
    match name {
        "protect_rtp" => SrtpOperation::ProtectRtp,
        "unprotect_rtp" => SrtpOperation::UnprotectRtp,
        "protect_rtcp" => SrtpOperation::ProtectRtcp,
        "unprotect_rtcp" => SrtpOperation::UnprotectRtcp,
        other => panic!("unknown operation {other}"),
    }
}

/// A session that receives what it sends.
fn echo(library: &Library, profile: SrtpProfile) -> SrtpSession {
    let salt: &[u8] = match profile {
        SrtpProfile::Aes128CmHmacSha1_80 => &[2; 14],
        SrtpProfile::AeadAes128Gcm => &[2; 12],
    };
    let master = SrtpMasterKey { key: &KEY, salt };
    SrtpSession::new(library, profile, master, master).unwrap()
}

/// Room for one packet and what protecting it adds.
fn slot(packet: &[u8]) -> Vec<u8> {
    let mut buffer = packet.to_vec();
    buffer.resize(packet.len() + SRTP_MAX_OVERHEAD, 0xee);
    buffer
}

fn rtp(sequence_number: u16, payload: &[u8]) -> Vec<u8> {
    let mut packet = vec![0x80, 96];
    packet.extend(sequence_number.to_be_bytes());
    packet.extend([0, 0, 0, 1, 0, 0, 0, 9]);
    packet.extend(payload);
    packet
}

#[test]
fn every_vector_gives_the_bytes_of_node() {
    // Arrange
    let library = Library::load().unwrap();
    let mut session = None;
    let mut counts = [0; 4];
    for line in VECTORS.lines().filter(|line| !line.starts_with('#')) {
        let fields: Vec<_> = line.split(' ').collect();
        if fields[0] == "session" {
            let profile = match fields[1] {
                "1" => SrtpProfile::Aes128CmHmacSha1_80,
                "7" => SrtpProfile::AeadAes128Gcm,
                other => panic!("unknown profile {other}"),
            };
            let keys: Vec<_> = fields[2..].iter().map(|text| hex(text)).collect();
            let master = |at: usize| SrtpMasterKey {
                key: &keys[at],
                salt: &keys[at + 1],
            };
            session = Some(SrtpSession::new(&library, profile, master(0), master(2)).unwrap());
            continue;
        }
        let packet = hex(fields[1]);
        let mut buffer = slot(&packet);
        let calls = host_crypto_calls();
        // Act: vector の 1 件を処理する
        let result = session
            .as_mut()
            .unwrap()
            .process(operation(fields[0]), &mut buffer, packet.len());
        // Assert: バイト列か拒否の理由が Node.js と一致する
        let expected = match fields[2] {
            "failed" => Err(SrtpError::Failed),
            "replayed" => Err(SrtpError::Replayed),
            bytes => Ok(hex(bytes)),
        };
        assert_eq!(result.map(|len| buffer[..len].to_vec()), expected, "{line}");
        // Assert: パケットの処理では、暗号の callback を呼ばない
        assert_eq!(host_crypto_calls(), calls, "{line}");
        counts[operation(fields[0]) as usize] += 1;
    }
    // Assert: 4 つの操作がすべて含まれている
    assert!(counts.iter().all(|count| *count >= 12), "{counts:?}");
    assert!(host_crypto_calls() > 0, "the key derivation is counted");
}

#[test]
fn a_batch_reports_each_packet() {
    let library = Library::load().unwrap();
    for profile in [SrtpProfile::Aes128CmHmacSha1_80, SrtpProfile::AeadAes128Gcm] {
        // Arrange: 1 つの buffer に、同じ間隔で 40 件を並べる
        let mut session = echo(&library, profile);
        const STRIDE: usize = 200;
        let packets: Vec<_> = (0..40)
            .map(|i| rtp(65520u16.wrapping_add(i), &[i as u8; 100]))
            .collect();
        let mut buffer = vec![0; STRIDE * packets.len()];
        for (slot, packet) in buffer.chunks_mut(STRIDE).zip(&packets) {
            slot[..packet.len()].copy_from_slice(packet);
        }
        let mut lengths = vec![112; packets.len()];
        // Act: 全件をまとめて暗号化する
        let protected = session.process_batch(SrtpOperation::ProtectRtp, &mut buffer, STRIDE, &mut lengths);
        // 3 番目を壊し、5 番目を 4 番目の重複にし、7 番目の長さを範囲外にする
        buffer[3 * STRIDE + 50] ^= 1;
        buffer.copy_within(4 * STRIDE..5 * STRIDE, 5 * STRIDE);
        lengths[7] = STRIDE as i32 + 1;
        lengths[8] = -5;
        let unprotected =
            session.process_batch(SrtpOperation::UnprotectRtp, &mut buffer, STRIDE, &mut lengths);
        // Assert: 失敗した packet だけが負の値になり、ほかは元の内容に戻る
        assert_eq!((protected, unprotected), (Ok(40), Ok(36)));
        for (i, slot) in buffer.chunks(STRIDE).enumerate() {
            match i {
                3 | 8 => assert_eq!(lengths[i], SrtpError::Failed.code()),
                5 => assert_eq!(lengths[i], SrtpError::Replayed.code()),
                7 => assert_eq!(lengths[i], SrtpError::BufferTooSmall.code()),
                _ => assert_eq!(slot[..lengths[i] as usize], packets[i]),
            }
        }
        // Act / Assert: buffer に入らない件数は、何も処理せずに拒否する
        let too_many = session.process_batch(SrtpOperation::ProtectRtp, &mut buffer, STRIDE, &mut [0; 41]);
        assert_eq!(too_many, Err(Error::InvalidArgument));
    }
}

#[test]
fn a_refused_payload_is_wiped() {
    let library = Library::load().unwrap();
    for profile in [SrtpProfile::Aes128CmHmacSha1_80, SrtpProfile::AeadAes128Gcm] {
        // Arrange: 認証は通るが、padding の長さ（0）が不正な packet
        let mut session = echo(&library, profile);
        let mut packet = rtp(1, b"do not hand this out\0");
        packet[0] |= 0x20;
        let mut buffer = slot(&packet);
        let len = session
            .process(SrtpOperation::ProtectRtp, &mut buffer, packet.len())
            .unwrap();
        // Act: 認証に失敗するパケットを復号する
        let result = session.process(SrtpOperation::UnprotectRtp, &mut buffer, len);
        // Assert: 復号した本文は残っていない
        assert_eq!(result, Err(SrtpError::Failed));
        assert_eq!(buffer[12..packet.len()], [0; 21]);
    }
}

#[test]
fn unusable_arguments_are_errors() {
    // Arrange
    let library = Library::load().unwrap();
    let mut session = echo(&library, SrtpProfile::AeadAes128Gcm);
    let short = SrtpMasterKey {
        key: &KEY[..15],
        salt: &[0; 12],
    };
    // Act / Assert: 鍵の長さが違う
    let result = SrtpSession::new(&library, SrtpProfile::AeadAes128Gcm, short, short);
    assert!(matches!(result.err(), Some(Error::Config(_))));
    // Act / Assert: tag を足す場所がなくても、state は進まない
    let mut buffer = rtp(1, &[0; 10]);
    let len = buffer.len();
    let result = session.process(SrtpOperation::ProtectRtp, &mut buffer, len);
    assert_eq!(result, Err(SrtpError::BufferTooSmall));
    // Act / Assert: ヘッダのない packet
    for operation in [
        SrtpOperation::ProtectRtp,
        SrtpOperation::ProtectRtcp,
        SrtpOperation::UnprotectRtp,
        SrtpOperation::UnprotectRtcp,
    ] {
        for len in 0..8 {
            let result = session.process(operation, &mut [0; 64], len);
            assert_eq!(result, Err(SrtpError::Failed), "{operation:?} {len}");
        }
    }
}

#[test]
fn damaged_packets_never_trap() {
    // Arrange
    let library = Library::load().unwrap();
    let mut state = 7u64;
    let mut random = move |below: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state % below as u64) as usize
    };
    let packets: Vec<_> = VECTORS
        .lines()
        .filter(|line| line.contains("protect"))
        .filter_map(|line| line.split(' ').nth(1))
        .map(hex)
        .filter(|packet| !packet.is_empty())
        .collect();
    for profile in [SrtpProfile::Aes128CmHmacSha1_80, SrtpProfile::AeadAes128Gcm] {
        let mut session = echo(&library, profile);
        for round in 0..20_000 {
            // Act: 数バイトを書き換え、ときどき切り詰める
            let mut buffer = slot(&packets[random(packets.len())]);
            for _ in 0..random(5) {
                let at = random(buffer.len().min(40));
                buffer[at] = random(256) as u8;
            }
            let len = random(buffer.len() + 1);
            let operation = [
                SrtpOperation::ProtectRtp,
                SrtpOperation::UnprotectRtp,
                SrtpOperation::ProtectRtcp,
                SrtpOperation::UnprotectRtcp,
            ][round % 4];
            // Assert: panic も trap も起こさず、結果か error を返す
            let _ = session.process(operation, &mut buffer, len);
        }
    }
}
