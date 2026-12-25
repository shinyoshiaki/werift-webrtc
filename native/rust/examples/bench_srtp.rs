//! Time per SRTP packet: the session (the plan in the library and the cipher)
//! next to the same cipher alone.
//!
//! `cargo run --release --example bench_srtp`. Prints the median of the rounds,
//! which take turns so that a busy machine affects both columns alike.

use std::time::Instant;

use aws_lc_rs::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_128_GCM};
use aws_lc_rs::cipher::{EncryptingKey, EncryptionContext, UnboundCipherKey, AES_128};
use aws_lc_rs::constant_time::verify_slices_are_equal;
use aws_lc_rs::hmac;
use werift::{Library, SrtpMasterKey, SrtpOperation, SrtpProfile, SrtpSession};

const ROUNDS: usize = 41;
const PACKETS: usize = 2000;
const HEADER: usize = 12;
const KEY: [u8; 16] = [1; 16];

/// The cipher work of one packet, without a plan or any state.
enum Alone {
    AesCm { ctr: EncryptingKey, auth: hmac::Key },
    AesGcm(LessSafeKey),
}

impl Alone {
    fn new(profile: SrtpProfile) -> Self {
        match profile {
            SrtpProfile::Aes128CmHmacSha1_80 => Self::AesCm {
                ctr: EncryptingKey::ctr(UnboundCipherKey::new(&AES_128, &KEY).unwrap()).unwrap(),
                auth: hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, &[3; 20]),
            },
            SrtpProfile::AeadAes128Gcm => {
                Self::AesGcm(LessSafeKey::new(UnboundKey::new(&AES_128_GCM, &KEY).unwrap()))
            }
        }
    }

    fn protect(&self, packet: &mut [u8], len: usize) {
        match self {
            Self::AesCm { ctr, auth } => {
                ctr.less_safe_encrypt(&mut packet[HEADER..len], EncryptionContext::Iv128([5; 16].into()))
                    .unwrap();
                let tag = Self::tag(auth, &packet[..len]);
                packet[len..].copy_from_slice(&tag.as_ref()[..10]);
            }
            Self::AesGcm(key) => {
                let (header, rest) = packet.split_at_mut(HEADER);
                let (payload, tag) = rest.split_at_mut(len - HEADER);
                let nonce = Nonce::assume_unique_for_key([5; 12]);
                let sealed = key.seal_in_place_separate_tag(nonce, Aad::from(&*header), payload);
                tag.copy_from_slice(sealed.unwrap().as_ref());
            }
        }
    }

    fn unprotect(&self, packet: &mut [u8], len: usize) {
        match self {
            Self::AesCm { ctr, auth } => {
                let tag = Self::tag(auth, &packet[..len]);
                verify_slices_are_equal(&tag.as_ref()[..10], &packet[len..]).unwrap();
                ctr.less_safe_encrypt(&mut packet[HEADER..len], EncryptionContext::Iv128([5; 16].into()))
                    .unwrap();
            }
            Self::AesGcm(key) => {
                let (header, sealed) = packet.split_at_mut(HEADER);
                let nonce = Nonce::assume_unique_for_key([5; 12]);
                key.open_in_place(nonce, Aad::from(&*header), sealed).unwrap();
            }
        }
    }

    fn tag(key: &hmac::Key, packet: &[u8]) -> hmac::Tag {
        let mut context = hmac::Context::with_key(key);
        context.update(packet);
        context.update(&[0; 4]);
        context.sign()
    }
}

/// Microseconds per packet.
fn time(slots: &mut [u8], stride: usize, mut each: impl FnMut(&mut [u8])) -> f64 {
    let start = Instant::now();
    slots.chunks_exact_mut(stride).for_each(&mut each);
    start.elapsed().as_secs_f64() * 1e6 / PACKETS as f64
}

fn median(values: &mut [f64]) -> f64 {
    values.sort_by(f64::total_cmp);
    values[values.len() / 2]
}

fn main() {
    let library = Library::load().unwrap();
    println!("us per packet                              session   cipher alone");
    for (profile, name, salt, tag) in [
        (
            SrtpProfile::Aes128CmHmacSha1_80,
            "AES-CM + HMAC-SHA1",
            &[2; 14][..],
            10,
        ),
        (SrtpProfile::AeadAes128Gcm, "AES-GCM", &[2; 12], 16),
    ] {
        for payload in [160, 1200] {
            let master = SrtpMasterKey { key: &KEY, salt };
            let mut session = SrtpSession::new(&library, profile, master, master).unwrap();
            let alone = Alone::new(profile);
            let len = HEADER + payload;
            let stride = len + tag;
            let mut slots = vec![7; stride * PACKETS];
            let mut sequence_number = 0u16;
            // protect, unprotect; the session and the cipher alone.
            let mut times = [[(); 2]; 2].map(|row| row.map(|()| Vec::new()));
            for _ in 0..ROUNDS {
                for slot in slots.chunks_exact_mut(stride) {
                    slot[..HEADER].copy_from_slice(&[0x80, 96, 0, 0, 0, 0, 0, 1, 0, 0, 0, 9]);
                    slot[2..4].copy_from_slice(&sequence_number.to_be_bytes());
                    sequence_number = sequence_number.wrapping_add(1);
                }
                times[0][0].push(time(&mut slots, stride, |slot| {
                    session.process(SrtpOperation::ProtectRtp, slot, len).unwrap();
                }));
                times[1][0].push(time(&mut slots, stride, |slot| {
                    session
                        .process(SrtpOperation::UnprotectRtp, slot, stride)
                        .unwrap();
                }));
                times[0][1].push(time(&mut slots, stride, |slot| alone.protect(slot, len)));
                times[1][1].push(time(&mut slots, stride, |slot| alone.unprotect(slot, len)));
            }
            for (way, row) in ["protect", "unprotect"].into_iter().zip(&mut times) {
                let [session, alone] = row.each_mut().map(|values| median(values));
                let case = format!("{name}, {payload} bytes, {way}");
                println!("{case:<40} {session:>9.2} {alone:>14.2}");
            }
        }
    }
}
