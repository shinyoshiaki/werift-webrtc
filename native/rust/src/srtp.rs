//! SRTP / SRTCP. The library plans each packet (header, ROC, IV) and keeps the
//! replay windows. It is given the packet to read the header; the cipher runs
//! here, in place, so no payload is read back.

use aws_lc_rs::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_128_GCM};
use aws_lc_rs::cipher::{EncryptingKey, EncryptionContext, UnboundCipherKey, AES_128};
use aws_lc_rs::constant_time::verify_slices_are_equal;
use aws_lc_rs::hmac;
use aws_lc_rs::iv::FixedLength;

use crate::crypto;
use crate::error::Error;
use crate::generated::ffi;
use crate::generated::schema::{SrtpPlan, SrtpSessionKeys, SrtpStatus};
use crate::library::Library;
use crate::wire::Reader;

const HMAC_TAG: usize = 10;
const GCM_TAG: usize = 16;
/// The E flag and the SRTCP index.
const RTCP_INDEX: usize = 4;
const RTCP_HEADER: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum SrtpProfile {
    Aes128CmHmacSha1_80 = 1,
    AeadAes128Gcm = 7,
}

impl SrtpProfile {
    /// Bytes of master salt.
    pub fn salt_length(self) -> usize {
        match self {
            Self::Aes128CmHmacSha1_80 => 14,
            Self::AeadAes128Gcm => 12,
        }
    }
}

/// Master keys of one direction: 16 bytes of key, and 14 (AES-CM) or 12
/// (AES-GCM) bytes of salt.
#[derive(Clone, Copy)]
pub struct SrtpMasterKey<'a> {
    pub key: &'a [u8],
    pub salt: &'a [u8],
}

/// The numbers are those of `weriftrs.h`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum SrtpOperation {
    ProtectRtp = 0,
    UnprotectRtp = 1,
    ProtectRtcp = 2,
    UnprotectRtcp = 3,
}

impl SrtpOperation {
    pub fn from_u32(value: u32) -> Option<Self> {
        Some(match value {
            0 => Self::ProtectRtp,
            1 => Self::UnprotectRtp,
            2 => Self::ProtectRtcp,
            3 => Self::UnprotectRtcp,
            _ => return None,
        })
    }
}

/// Why one packet was refused. Its session stays usable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SrtpError {
    /// Malformed, or not authentic. Also a received packet beyond the last
    /// rollover counter: it cannot be told from a forged one.
    Failed,
    /// Received before, or older than the replay window.
    Replayed,
    /// The rollover counter or the SRTCP index is used up; the session needs
    /// new keys. Only protecting reports it.
    KeyExhausted,
    /// The buffer has no room for the authentication tag.
    BufferTooSmall,
}

impl std::fmt::Display for SrtpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Failed => "packet is malformed or not authentic",
            Self::Replayed => "packet was received before or is too old",
            Self::KeyExhausted => "rollover counter or SRTCP index exhausted, new keys required",
            Self::BufferTooSmall => "no room for the authentication tag",
        })
    }
}

impl std::error::Error for SrtpError {}

/// The keyed ciphers of one stream kind in one direction. aws-lc wipes the
/// keys when they are dropped.
enum Cipher {
    AesCm { ctr: EncryptingKey, auth: hmac::Key },
    AesGcm(LessSafeKey),
}

impl Cipher {
    fn new(profile: SrtpProfile, key: &[u8], auth: &[u8]) -> Result<Self, Error> {
        let invalid = |_| Error::Config("invalid SRTP session key".into());
        Ok(match profile {
            SrtpProfile::Aes128CmHmacSha1_80 => Self::AesCm {
                ctr: UnboundCipherKey::new(&AES_128, key)
                    .and_then(EncryptingKey::ctr)
                    .map_err(invalid)?,
                auth: hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, auth),
            },
            SrtpProfile::AeadAes128Gcm => Self::AesGcm(LessSafeKey::new(
                UnboundKey::new(&AES_128_GCM, key).map_err(invalid)?,
            )),
        })
    }
}

fn ctr(key: &EncryptingKey, iv: [u8; 16], data: &mut [u8]) -> Result<(), SrtpError> {
    if data.is_empty() {
        return Ok(());
    }
    key.less_safe_encrypt(data, EncryptionContext::Iv128(FixedLength::from(iv)))
        .map(|_| ())
        .map_err(|_| SrtpError::Failed)
}

fn hmac_tag(key: &hmac::Key, parts: [&[u8]; 2]) -> [u8; HMAC_TAG] {
    let mut context = hmac::Context::with_key(key);
    for part in parts {
        context.update(part);
    }
    let mut tag = [0; HMAC_TAG];
    tag.copy_from_slice(&context.sign().as_ref()[..HMAC_TAG]);
    tag
}

/// The GCM IV is the first 12 bytes of the planned one.
fn nonce(iv: &[u8; 16]) -> Nonce {
    let mut nonce = [0; 12];
    nonce.copy_from_slice(&iv[..12]);
    Nonce::assume_unique_for_key(nonce)
}

struct Ciphers {
    rtp: Cipher,
    rtcp: Cipher,
}

/// Protects and unprotects the packets of one DTLS-SRTP association.
pub struct SrtpSession {
    library: Library,
    id: f64,
    profile: SrtpProfile,
    local: Ciphers,
    remote: Ciphers,
}

/// Room a packet needs behind it to be protected, for any profile and kind.
pub const SRTP_MAX_OVERHEAD: usize = GCM_TAG + RTCP_INDEX;

impl SrtpSession {
    /// Derives the session keys. The caller wipes its master keys.
    pub fn new(
        library: &Library,
        profile: SrtpProfile,
        local: SrtpMasterKey<'_>,
        remote: SrtpMasterKey<'_>,
    ) -> Result<Self, Error> {
        for master in [local, remote] {
            if master.key.len() != 16 || master.salt.len() != profile.salt_length() {
                return Err(Error::Config("invalid SRTP master key or salt length".into()));
            }
        }
        crypto::register();
        // SAFETY: every pointer comes from a live slice with its length.
        let id = unsafe {
            ffi::werift_srtp_new(
                profile as u32,
                local.key.as_ptr(),
                local.key.len() as i64,
                local.salt.as_ptr(),
                local.salt.len() as i64,
                remote.key.as_ptr(),
                remote.key.len() as i64,
                remote.salt.as_ptr(),
                remote.salt.len() as i64,
            )
        };
        crypto::clear();
        if id <= 0.0 {
            return Err(Error::Config(library.last_error()));
        }
        let ciphers = |remote| {
            // SAFETY: the signature of a `bytes` result. The keys go straight
            // into the ciphers; no copy of them is left here.
            unsafe {
                library.read_buffer(
                    |data, len| ffi::werift_srtp_session_keys(id, remote, data, len),
                    |encoded| {
                        let keys = SrtpSessionKeys::read(&mut Reader::new(encoded))?;
                        Ok(Ciphers {
                            rtp: Cipher::new(profile, keys.rtp_key, keys.rtp_auth_key)?,
                            rtcp: Cipher::new(profile, keys.rtcp_key, keys.rtcp_auth_key)?,
                        })
                    },
                )
            }
        };
        let both = (ciphers(false), ciphers(true));
        let (Ok(local), Ok(remote)) = both else {
            // SAFETY: plain values.
            unsafe { ffi::werift_srtp_free(id) };
            return Err(both.0.err().or(both.1.err()).unwrap_or(Error::InvalidArgument));
        };
        Ok(Self {
            library: library.clone(),
            id,
            profile,
            local,
            remote,
        })
    }

    /// Runs `operation` on the packet in the first `len` bytes of `buffer`, in
    /// place, and returns its new length. Protecting needs up to
    /// [`SRTP_MAX_OVERHEAD`] bytes behind the packet. After an error a
    /// decrypted payload is wiped; the other contents are unspecified.
    pub fn process(
        &mut self,
        operation: SrtpOperation,
        buffer: &mut [u8],
        len: usize,
    ) -> Result<usize, SrtpError> {
        if len > buffer.len() {
            return Err(SrtpError::BufferTooSmall);
        }
        match operation {
            SrtpOperation::ProtectRtp => self.protect_rtp(buffer, len),
            SrtpOperation::UnprotectRtp => self.unprotect_rtp(&mut buffer[..len]),
            SrtpOperation::ProtectRtcp => self.protect_rtcp(buffer, len),
            SrtpOperation::UnprotectRtcp => self.unprotect_rtcp(&mut buffer[..len]),
        }
    }

    /// Runs `operation` on many packets, one after another: packet `i` is in
    /// `buffer[i * stride..][..stride]` with `lengths[i]` bytes. Each length is
    /// replaced by the new one, or by a negative [`SrtpError::code`]. Returns
    /// how many packets succeeded.
    pub fn process_batch(
        &mut self,
        operation: SrtpOperation,
        buffer: &mut [u8],
        stride: usize,
        lengths: &mut [i32],
    ) -> Result<usize, Error> {
        let needed = stride.checked_mul(lengths.len());
        if stride == 0 || needed.is_none_or(|needed| needed > buffer.len()) {
            return Err(Error::InvalidArgument);
        }
        let mut succeeded = 0;
        for (slot, length) in buffer.chunks_exact_mut(stride).zip(lengths) {
            let result = usize::try_from(*length)
                .map_err(|_| SrtpError::Failed)
                .and_then(|len| self.process(operation, slot, len));
            *length = match result {
                Ok(len) => {
                    succeeded += 1;
                    len as i32
                }
                Err(error) => error.code(),
            };
        }
        Ok(succeeded)
    }

    fn tag_length(&self) -> usize {
        match self.profile {
            SrtpProfile::Aes128CmHmacSha1_80 => HMAC_TAG,
            SrtpProfile::AeadAes128Gcm => GCM_TAG,
        }
    }

    fn protect_rtp(&mut self, buffer: &mut [u8], len: usize) -> Result<usize, SrtpError> {
        let end = len + self.tag_length();
        if end > buffer.len() {
            return Err(SrtpError::BufferTooSmall);
        }
        let plan = self.plan(ffi::werift_srtp_plan_protect_rtp, &buffer[..len])?;
        let (packet, tag) = buffer[..end].split_at_mut(len);
        let (header, payload) = split(packet, &plan)?;
        match &self.local.rtp {
            Cipher::AesCm { ctr: key, auth } => {
                ctr(key, plan.iv, payload)?;
                tag.copy_from_slice(&hmac_tag(auth, [packet, &plan.rollover_counter.to_be_bytes()]));
            }
            Cipher::AesGcm(key) => seal(key, &plan.iv, header, payload, tag)?,
        }
        Ok(end)
    }

    fn unprotect_rtp(&mut self, packet: &mut [u8]) -> Result<usize, SrtpError> {
        let plan = self.plan(ffi::werift_srtp_plan_unprotect_rtp, packet)?;
        let end = packet
            .len()
            .checked_sub(self.tag_length())
            .ok_or(SrtpError::Failed)?;
        match &self.remote.rtp {
            Cipher::AesCm { ctr: key, auth } => {
                let (packet, tag) = packet.split_at_mut(end);
                verify(auth, [packet, &plan.rollover_counter.to_be_bytes()], tag)?;
                let (_, payload) = split(packet, &plan)?;
                ctr(key, plan.iv, payload)?;
            }
            Cipher::AesGcm(key) => {
                let (header, sealed) = split(packet, &plan)?;
                open(key, &plan.iv, header, sealed)?;
            }
        }
        let payload = &mut packet[plan.header_length as usize..end];
        // SAFETY: plain values.
        let status = unsafe {
            ffi::werift_srtp_commit_unprotect_rtp(
                self.id,
                plan.ssrc,
                plan.index,
                plan.flag,
                payload.len() as u32,
                payload.last().copied().unwrap_or(0).into(),
            )
        };
        self.committed(status, payload)?;
        Ok(end)
    }

    fn protect_rtcp(&mut self, buffer: &mut [u8], len: usize) -> Result<usize, SrtpError> {
        let end = len + self.tag_length() + RTCP_INDEX;
        if end > buffer.len() {
            return Err(SrtpError::BufferTooSmall);
        }
        let plan = self.plan(ffi::werift_srtp_plan_protect_rtcp, &buffer[..len])?;
        let index = (plan.index as u32 | 1 << 31).to_be_bytes();
        let buffer = &mut buffer[..end];
        match &self.local.rtcp {
            Cipher::AesCm { ctr: key, auth } => {
                ctr(key, plan.iv, &mut buffer[RTCP_HEADER..len])?;
                buffer[len..len + RTCP_INDEX].copy_from_slice(&index);
                let (authenticated, tag) = buffer.split_at_mut(len + RTCP_INDEX);
                tag.copy_from_slice(&hmac_tag(auth, [authenticated, &[]]));
            }
            Cipher::AesGcm(key) => {
                let (packet, trailer) = buffer.split_at_mut(len);
                let (header, payload) = packet.split_at_mut(RTCP_HEADER);
                let aad = rtcp_aad(header, index);
                seal(key, &plan.iv, &aad, payload, &mut trailer[..GCM_TAG])?;
                trailer[GCM_TAG..].copy_from_slice(&index);
            }
        }
        Ok(end)
    }

    fn unprotect_rtcp(&mut self, packet: &mut [u8]) -> Result<usize, SrtpError> {
        let plan = self.plan(ffi::werift_srtp_plan_unprotect_rtcp, packet)?;
        let encrypted = plan.flag;
        let end = packet
            .len()
            .checked_sub(self.tag_length() + RTCP_INDEX)
            .filter(|end| *end >= RTCP_HEADER)
            .ok_or(SrtpError::Failed)?;
        match &self.remote.rtcp {
            Cipher::AesCm { ctr: key, auth } => {
                let (authenticated, tag) = packet.split_at_mut(end + RTCP_INDEX);
                verify(auth, [authenticated, &[]], tag)?;
                if encrypted {
                    ctr(key, plan.iv, &mut packet[RTCP_HEADER..end])?;
                }
            }
            Cipher::AesGcm(key) => {
                let (sealed, index) = packet.split_at_mut(end + GCM_TAG);
                let index: [u8; RTCP_INDEX] = (&*index).try_into().map_err(|_| SrtpError::Failed)?;
                if encrypted {
                    let (header, payload) = sealed.split_at_mut(RTCP_HEADER);
                    open(key, &plan.iv, &rtcp_aad(header, index), payload)?;
                } else {
                    // Only authenticated: the whole packet is associated data.
                    let (packet, tag) = sealed.split_at_mut(end);
                    open(key, &plan.iv, &[&*packet, &index[..]].concat(), tag)?;
                }
            }
        }
        // SAFETY: plain values.
        let status = unsafe { ffi::werift_srtp_commit_unprotect_rtcp(self.id, plan.ssrc, plan.index) };
        self.committed(status, &mut packet[RTCP_HEADER..end])?;
        Ok(end)
    }

    fn plan(&self, call: PlanFn, packet: &[u8]) -> Result<SrtpPlan, SrtpError> {
        let id = self.id;
        // SAFETY: the plan functions share the signature of a `bytes` result,
        // and `packet` outlives the call.
        let plan = unsafe {
            self.library.read_buffer(
                |data, len| call(id, packet.as_ptr(), packet.len() as i64, data, len),
                |encoded| SrtpPlan::read(&mut Reader::new(encoded)),
            )
        }
        .expect("the library encodes a plan for every packet");
        accept(plan.status)?;
        Ok(plan)
    }

    /// Wipes the decrypted payload of a packet the commit refused.
    fn committed(&self, status: f64, payload: &mut [u8]) -> Result<(), SrtpError> {
        let status = SrtpStatus::from_u8(status as u8).expect("a commit returns a status");
        accept(status).inspect_err(|_| payload.fill(0))
    }
}

impl Drop for SrtpSession {
    fn drop(&mut self) {
        // SAFETY: plain values, on the thread of the instance.
        unsafe { ffi::werift_srtp_free(self.id) };
    }
}

impl SrtpError {
    /// The negative number [`SrtpSession::process_batch`] reports.
    pub fn code(self) -> i32 {
        match self {
            Self::Failed => -1,
            Self::Replayed => -2,
            Self::KeyExhausted => -3,
            Self::BufferTooSmall => -4,
        }
    }
}

type PlanFn = unsafe extern "C" fn(f64, *const u8, i64, *mut *const u8, *mut i64);

fn accept(status: SrtpStatus) -> Result<(), SrtpError> {
    match status {
        SrtpStatus::Ok => Ok(()),
        SrtpStatus::Failed => Err(SrtpError::Failed),
        SrtpStatus::Replayed => Err(SrtpError::Replayed),
        SrtpStatus::KeyExhausted => Err(SrtpError::KeyExhausted),
        SrtpStatus::UnknownSession => unreachable!("the session lives as long as its owner"),
    }
}

/// Header and payload of a packet by its plan.
fn split<'a>(packet: &'a mut [u8], plan: &SrtpPlan) -> Result<(&'a mut [u8], &'a mut [u8]), SrtpError> {
    packet
        .split_at_mut_checked(plan.header_length as usize)
        .ok_or(SrtpError::Failed)
}

fn verify(key: &hmac::Key, parts: [&[u8]; 2], tag: &[u8]) -> Result<(), SrtpError> {
    verify_slices_are_equal(&hmac_tag(key, parts), tag).map_err(|_| SrtpError::Failed)
}

fn seal(
    key: &LessSafeKey,
    iv: &[u8; 16],
    aad: &[u8],
    payload: &mut [u8],
    tag: &mut [u8],
) -> Result<(), SrtpError> {
    let sealed = key
        .seal_in_place_separate_tag(nonce(iv), Aad::from(aad), payload)
        .map_err(|_| SrtpError::Failed)?;
    tag.copy_from_slice(sealed.as_ref());
    Ok(())
}

/// `sealed` is the ciphertext with its tag. Wiped when it is not authentic.
fn open(key: &LessSafeKey, iv: &[u8; 16], aad: &[u8], sealed: &mut [u8]) -> Result<(), SrtpError> {
    if key.open_in_place(nonce(iv), Aad::from(aad), sealed).is_ok() {
        return Ok(());
    }
    sealed.fill(0);
    Err(SrtpError::Failed)
}

fn rtcp_aad(header: &[u8], index: [u8; RTCP_INDEX]) -> [u8; RTCP_HEADER + RTCP_INDEX] {
    let mut aad = [0; RTCP_HEADER + RTCP_INDEX];
    aad[..RTCP_HEADER].copy_from_slice(header);
    aad[RTCP_HEADER..].copy_from_slice(&index);
    aad
}
