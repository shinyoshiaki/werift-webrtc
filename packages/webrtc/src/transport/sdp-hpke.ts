import {
  type ExternalPsk,
  HPKE_ENC_LENGTH,
  HPKE_PUBLIC_KEY_LENGTH,
  type HpkeExporter,
  HpkeRecipientKey,
  hpkeEncapsulate,
} from "../../../dtls/src/internal";
import { SRTP_PROFILE } from "../const";
import { createWebRtcDomException } from "../errors";
import type { SrtpProfile } from "../imports/rtp";
import { keyLength, saltLength } from "../imports/rtpSansIo";
import { SDP_PARSE_LIMITS, type SessionDescription } from "../sdp";
import type { SrtpKeyMaterial } from "./dtls-srtp";

/**
 * Experimental SDP HPKE (draft-lennox-sdp-hpke, an outline): a KEM public key
 * in the offer, the encapsulated secret in the answer; SRTP keys and the
 * DTLS 1.3 external PSK are exported from the HPKE context. It replaces the
 * certificate fingerprint, so it is only as trustworthy as the signaling path.
 *
 * What the draft leaves open is decided here and may change with it:
 * - `a=hpke` lines are session-level, one KEM (`MLKEM768-X25519`) and one KDF
 *   (`HKDF-SHA256`); media-level lines are not read;
 * - the encodings of `info` and of the exporter contexts ({@link lengthPrefixed});
 * - `a=hpke:srtp` is in every first offer, also without RTP media, and the
 *   answerer always chooses a profile, so nothing is exported later;
 * - one transport only (max-bundle), no pranswer, no re-keying: an offer with
 *   a new `hpke:pk` is rejected while the keyed transport exists. An applied
 *   answer without an accepted m-line ends that transport on both sides, and
 *   the next offer starts a new exchange; keys never move to another transport.
 * @see docs/security/post-quantum-peer-authentication.md
 */

const KEM_NAME = "MLKEM768-X25519";
const KDF_NAME = "HKDF-SHA256";
const PSK_IDENTITY = "sdp-hpke sha256";

/** Names of the DTLS-SRTP protection profiles registry, in preference order. */
const SRTP_PROFILE_NAMES: readonly (readonly [string, SrtpProfile])[] = [
  ["SRTP_AEAD_AES_128_GCM", SRTP_PROFILE.SRTP_AEAD_AES_128_GCM],
  ["SRTP_AES128_CM_HMAC_SHA1_80", SRTP_PROFILE.SRTP_AES128_CM_HMAC_SHA1_80],
];

/** Internal: keys of one established HPKE exchange, for its one transport. */
export interface SdpHpkeKeys {
  psk: ExternalPsk;
  /** Undefined when the exchange chose no SRTP protection profile. */
  srtp?: SrtpKeyMaterial;
}

const invalid = (message: string) =>
  createWebRtcDomException("OperationError", `SDP HPKE: ${message}`);

/** Each part preceded by its 32-bit length, so no two lists encode alike. */
function lengthPrefixed(parts: readonly string[]): Buffer {
  return Buffer.concat(
    parts.flatMap((part) => {
      const bytes = Buffer.from(part, "utf8");
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length, 0);
      return [length, bytes];
    }),
  );
}

interface HpkeLines {
  /** Values of the `pk` lines as received (`pk <tag> <kem> <kdfs> <key>`). */
  pk: string[];
  enc: string[];
  srtp?: string[];
  existing: boolean;
}

function readLines(description: SessionDescription): HpkeLines {
  if (description.hpkeExceedsLimits) {
    throw invalid(
      `the a=hpke lines exceed SDP_PARSE_LIMITS.maxHpkeLines (${SDP_PARSE_LIMITS.maxHpkeLines}) or maxHpkeValueLength (${SDP_PARSE_LIMITS.maxHpkeValueLength})`,
    );
  }
  const lines: HpkeLines = { pk: [], enc: [], existing: false };
  for (const value of description.hpke) {
    const [form, ...rest] = value.split(" ");
    if (form === "pk") lines.pk.push(value);
    else if (form === "enc") lines.enc.push(value);
    else if (form === "existing" && rest.length === 0) lines.existing = true;
    else if (form === "srtp" && !lines.srtp) lines.srtp = rest;
    else throw invalid(`invalid or repeated a=hpke:${form.slice(0, 16)}`);
  }
  if (lines.existing && (lines.pk.length || lines.enc.length)) {
    throw invalid("a=hpke:existing together with new keys");
  }
  return lines;
}

/** Strict base64 of exactly `length` bytes, else undefined. */
function decodeKey(value: string | undefined, length: number) {
  const bytes = Buffer.from(value ?? "", "base64");
  return bytes.length === length && bytes.toString("base64") === value
    ? bytes
    : undefined;
}

/** The first public key werift can use; others are only bound by `info`. */
function selectPublicKey(pk: readonly string[]) {
  const tags = new Set<string>();
  let selected: { tag: string; publicKey: Buffer } | undefined;
  for (const line of pk) {
    const [, tag, kem, kdfs, key, ...rest] = line.split(" ");
    if (!tag || tags.has(tag)) throw invalid("missing or repeated pk tag");
    tags.add(tag);
    if (selected || kem !== KEM_NAME || !kdfs?.split(",").includes(KDF_NAME)) {
      continue;
    }
    const publicKey = decodeKey(key, HPKE_PUBLIC_KEY_LENGTH);
    if (!publicKey || rest.length) throw invalid("malformed public key");
    selected = { tag, publicKey };
  }
  return selected;
}

const infoOf = (pk: readonly string[], tag: string) =>
  lengthPrefixed(["sdp-hpke info", ...pk, tag]);

function deriveKeys(
  exporter: HpkeExporter,
  {
    isRecipient,
    offeredProfiles,
    profileName,
  }: {
    /** The offerer of the exchange is the HPKE recipient. */
    isRecipient: boolean;
    offeredProfiles: readonly string[];
    profileName?: string;
  },
): SdpHpkeKeys {
  const psk = {
    identity: Buffer.from(PSK_IDENTITY),
    key: exporter.export(lengthPrefixed(["sdp-hpke dtls psk", "sha256"]), 32),
  };
  const profile = SRTP_PROFILE_NAMES.find(
    ([name]) => name === profileName,
  )?.[1];
  let srtp: SrtpKeyMaterial | undefined;
  if (profile !== undefined && profileName) {
    // RFC 5764 §4.2 layout with the HPKE recipient in the client's place
    const key = keyLength(profile);
    const salt = saltLength(profile);
    const material = exporter.export(
      lengthPrefixed(["sdp-hpke srtp", ...offeredProfiles, profileName]),
      2 * (key + salt),
    );
    const recipient = {
      key: material.subarray(0, key),
      salt: material.subarray(2 * key, 2 * key + salt),
    };
    const sender = {
      key: material.subarray(key, 2 * key),
      salt: material.subarray(2 * key + salt),
    };
    const [local, remote] = isRecipient
      ? [recipient, sender]
      : [sender, recipient];
    srtp = {
      profile,
      localKey: local.key,
      localSalt: local.salt,
      remoteKey: remote.key,
      remoteSalt: remote.salt,
    };
  }
  exporter.destroy();
  return { psk, srtp };
}

/**
 * Port 0 is a rejected m-line: parsing an offer already gave a bundle-only one
 * werift accepts another port, and one of an unsupported media type port 0
 * (`SDPManager.acceptBundleOnlyMedia`, `SDPManager.rejectUnsupportedMedia`).
 * Test: tests/integrate/dtlsPqAuth.test.ts "%s: an unsupported m-line (port %i, in the BUNDLE group: %s) is rejected alone and does not end the key exchange"
 */
const acceptedMedia = (description: SessionDescription) =>
  description.media.filter((media) => media.port !== 0);

/** Every accepted m-line is in one BUNDLE group, so there is one transport. */
function usesOneTransport(description: SessionDescription): boolean {
  const accepted = acceptedMedia(description);
  if (accepted.length === 0) return true;
  return description.group.some(
    (group) =>
      group.semantic === "BUNDLE" &&
      accepted.every(
        (media) => media.rtp.muxId && group.items.includes(media.rtp.muxId),
      ),
  );
}

/**
 * RTP media without an agreed profile would stay silent on a connected
 * transport, because `use_srtp` is never negotiated with SDP HPKE.
 */
function assertMediaHasProfile(
  description: SessionDescription,
  profileName: string | undefined,
): void {
  const hasRtp = acceptedMedia(description).some(
    ({ kind }) => kind !== "application",
  );
  if (hasRtp && !profileName) {
    throw invalid("RTP media without a usable a=hpke:srtp profile");
  }
}

/** The answerer chooses by its own preference. */
const chooseProfile = (offered: readonly string[]) =>
  SRTP_PROFILE_NAMES.map(([name]) => name).find((name) =>
    offered.includes(name),
  );

/** Without `a=hpke` keys the description must allow DTLS-SRTP (RFC 8842 §5.1). */
function assertFingerprint(description: SessionDescription): void {
  const active = description.media.filter(({ port }) => port !== 0);
  if (
    active.length > 0 &&
    !active.some((media) => media.dtlsParams?.fingerprints.length)
  ) {
    throw invalid(
      "neither usable a=hpke keys nor a certificate fingerprint; the peer cannot be authenticated",
    );
  }
}

function removeFingerprints(description: SessionDescription): void {
  description.dtlsFingerprints = [];
  for (const media of description.media) {
    if (media.dtlsParams) media.dtlsParams.fingerprints = [];
  }
}

/**
 * Internal: the HPKE exchange of one RTCPeerConnection.
 * - `new`: nothing agreed yet; offers carry a public key.
 * - `established`: keys exist for the lifetime of the keyed transport; every
 *   description says `a=hpke:existing` and carries no fingerprint.
 * - `classic`: the first exchange ended without HPKE (preferred mode only);
 *   the connection stays on DTLS-SRTP with fingerprints.
 *
 * The private key is used for one answer: it is dropped by the first
 * `hpke:enc` it opens, by a classic answer and by {@link close}. Methods that
 * check a description throw before anything changed.
 */
export class SdpHpkeSession {
  /**
   * No classic authentication. Also set by the first established exchange: a
   * later one (new transport) must not fall back to a certificate either.
   */
  private required: boolean;
  private state: "new" | "established" | "classic" = "new";
  /** Offerer: key pair of the offers created until one is answered. */
  private offered?: { key: HpkeRecipientKey; lines: string[] };
  /** Offerer: keys of the answer being applied. */
  private opened?: { keys?: SdpHpkeKeys; profileName?: string };
  /** Answerer: encapsulation for the offer with these `a=hpke` values. */
  private prepared?: {
    offer: string;
    lines: string[];
    keys: SdpHpkeKeys;
    profileName?: string;
  };
  private profileName?: string;

  constructor(required: boolean) {
    this.required = required;
  }

  get established(): boolean {
    return this.state === "established";
  }

  private get existingLines(): string[] {
    return [
      "existing",
      ...(this.profileName ? [`srtp ${this.profileName}`] : []),
    ];
  }

  /** Add the `a=hpke` lines of a created offer. */
  describeOffer(offer: SessionDescription): void {
    if (this.state === "classic") return;
    if (this.state === "established") {
      offer.hpke = this.existingLines;
      removeFingerprints(offer);
      return;
    }
    if (!this.offered) {
      const key = new HpkeRecipientKey();
      this.offered = {
        key,
        lines: [
          `pk 1 ${KEM_NAME} ${KDF_NAME} ${key.publicKey.toString("base64")}`,
          `srtp ${SRTP_PROFILE_NAMES.map(([name]) => name).join(" ")}`,
        ],
      };
    }
    offer.hpke = [...this.offered.lines];
    // Preferred: the fingerprint stays for an answerer without SDP HPKE
    if (this.required) removeFingerprints(offer);
  }

  /** A local offer is applied only with the keys this session still holds. */
  assertLocalOffer(offer: SessionDescription): void {
    const expected =
      this.state === "established"
        ? this.existingLines
        : this.state === "new"
          ? this.offered?.lines
          : [];
    this.assertLines(offer, expected);
  }

  private assertLines(
    description: SessionDescription,
    expected: readonly string[] | undefined,
  ): void {
    if (
      !expected ||
      expected.length !== description.hpke.length ||
      expected.some((line, index) => line !== description.hpke[index])
    ) {
      throw createWebRtcDomException(
        "InvalidModificationError",
        "SDP HPKE: the a=hpke lines are not those of the last created description",
      );
    }
  }

  /** Check a remote offer. */
  assertRemoteOffer(offer: SessionDescription): void {
    if (this.state === "classic") return;
    const lines = readLines(offer);
    if (this.state === "established") {
      this.assertExisting(offer, lines);
      return;
    }
    if (lines.enc.length) throw invalid("a=hpke:enc in an offer");
    const usable = selectPublicKey(lines.pk) && usesOneTransport(offer);
    if (!usable && this.required) {
      throw invalid(
        "the offer has no usable a=hpke:pk on a single BUNDLE transport, and the certificate fingerprint is not accepted instead (sdp-hpke-required)",
      );
    }
    if (!usable && lines.existing) {
      throw invalid("a=hpke:existing without established keys");
    }
    if (usable) assertMediaHasProfile(offer, chooseProfile(lines.srtp ?? []));
    else assertFingerprint(offer);
  }

  private assertExisting(description: SessionDescription, lines: HpkeLines) {
    if (!lines.existing) {
      throw invalid(
        lines.pk.length
          ? "re-keying an established transport is unsupported"
          : "a=hpke:existing is missing; the certificate fingerprint is not accepted instead",
      );
    }
    if (!usesOneTransport(description)) {
      throw invalid("the m-lines left the BUNDLE group");
    }
    const profiles = lines.srtp ?? [];
    if (
      profiles.length > 0 &&
      (!this.profileName || !profiles.includes(this.profileName))
    ) {
      throw invalid("the SRTP protection profile changed");
    }
    assertMediaHasProfile(description, this.profileName);
    // Never authenticate a transport with a certificate next to existing keys
    removeFingerprints(description);
  }

  /** Add the `a=hpke` lines of a created answer to `offer`. */
  describeAnswer(answer: SessionDescription, offer: SessionDescription): void {
    if (this.state === "classic") return;
    if (this.state === "established") {
      answer.hpke = this.existingLines;
      removeFingerprints(answer);
      return;
    }
    const lines = readLines(offer);
    const selected = selectPublicKey(lines.pk);
    if (!selected || !usesOneTransport(offer)) return;
    // One encapsulation per offer, however often its answer is created
    const key = offer.hpke.join("\n");
    if (this.prepared?.offer !== key) {
      this.dropPrepared();
      const { tag, publicKey } = selected;
      const { enc, exporter } = this.encapsulate(
        publicKey,
        infoOf(lines.pk, tag),
      );
      const offeredProfiles = lines.srtp ?? [];
      const profileName = chooseProfile(offeredProfiles);
      this.prepared = {
        offer: key,
        lines: [
          `enc ${tag} ${KDF_NAME} ${enc.toString("base64")}`,
          ...(profileName ? [`srtp ${profileName}`] : []),
        ],
        keys: deriveKeys(exporter, {
          isRecipient: false,
          offeredProfiles,
          profileName,
        }),
        profileName,
      };
    }
    answer.hpke = [...this.prepared.lines];
    removeFingerprints(answer);
  }

  private encapsulate(publicKey: Buffer, info: Buffer) {
    try {
      return hpkeEncapsulate(publicKey, info);
    } catch (error) {
      throw invalid(
        `the public key was rejected (${(error as Error).message})`,
      );
    }
  }

  /** Check a local answer before it is applied. */
  assertLocalAnswer(answer: SessionDescription, offer?: SessionDescription) {
    const offerKey = offer?.hpke.join("\n");
    this.assertLines(
      answer,
      this.state === "established"
        ? this.existingLines
        : this.prepared && this.prepared.offer === offerKey
          ? this.prepared.lines
          : [],
    );
    if (this.required && this.state === "new" && !answer.hpke.length) {
      throw invalid("the answer has no a=hpke:enc (sdp-hpke-required)");
    }
  }

  /**
   * Whether no transport may hold keys: both peers derive it from the applied
   * answers alone, never from their own transceivers, so they always agree.
   * @see tests/pbt/sdpHpkeRenegotiation/sdpHpkeRenegotiationProperty.test.ts "after any adds and stops, either side can negotiate and what was accepted connects"
   */
  get awaitsExchange(): boolean {
    return this.state === "new";
  }

  /** An answer without an accepted m-line ends the keyed transport. */
  private endExchangeWithoutMedia(answer: SessionDescription): void {
    if (this.state !== "established" || acceptedMedia(answer).length) return;
    this.state = "new";
    this.profileName = undefined;
  }

  /** The local answer is applied: its keys, once, or undefined. */
  commitLocalAnswer(answer: SessionDescription): SdpHpkeKeys | undefined {
    if (this.state !== "new") {
      this.endExchangeWithoutMedia(answer);
      return undefined;
    }
    const prepared = answer.hpke.length ? this.prepared : undefined;
    return this.settle(answer, prepared?.keys, prepared?.profileName);
  }

  /**
   * Check a remote answer and open its encapsulated secret. A malformed
   * `hpke:enc` rejects the answer without touching the private key; opening
   * one drops it, so a second answer then needs a new offer.
   */
  openRemoteAnswer(answer: SessionDescription): void {
    if (this.state === "classic") return;
    const lines = readLines(answer);
    if (this.state === "established") {
      if (lines.enc.length) throw invalid("a=hpke:enc without a=hpke:pk");
      this.assertExisting(answer, lines);
      return;
    }
    if (lines.pk.length || lines.existing || lines.enc.length > 1) {
      throw invalid("unexpected a=hpke lines in the answer");
    }
    if (!lines.enc.length) {
      if (lines.srtp) throw invalid("a=hpke:srtp without a=hpke:enc");
      if (this.required) {
        throw invalid(
          "the answer has no a=hpke:enc, and the certificate fingerprint is not accepted instead (sdp-hpke-required)",
        );
      }
      assertFingerprint(answer);
      this.dropOpened();
      this.opened = {};
      return;
    }
    const [, tag, kdf, value, ...rest] = lines.enc[0].split(" ");
    const enc = decodeKey(value, HPKE_ENC_LENGTH);
    const profiles = lines.srtp ?? [];
    const profileName = profiles[0];
    if (tag !== "1" || kdf !== KDF_NAME || !enc || rest.length) {
      throw invalid("malformed a=hpke:enc");
    }
    if (
      profiles.length > 1 ||
      (profileName &&
        !SRTP_PROFILE_NAMES.some(([name]) => name === profileName))
    ) {
      throw invalid("the answer chose an SRTP profile that was not offered");
    }
    assertMediaHasProfile(answer, profileName);
    if (!usesOneTransport(answer)) {
      throw invalid("the answer does not use a single BUNDLE transport");
    }
    const { offered } = this;
    if (!offered) {
      throw invalid(
        "the offered key was already used; create a new RTCPeerConnection",
      );
    }
    // Used once, whatever the outcome
    this.offered = undefined;
    let exporter: HpkeExporter;
    try {
      exporter = offered.key.open(enc, infoOf([offered.lines[0]], tag));
    } catch (error) {
      throw invalid(`decapsulation failed (${(error as Error).message})`);
    }
    this.dropOpened();
    this.opened = {
      keys: deriveKeys(exporter, {
        isRecipient: true,
        offeredProfiles: SRTP_PROFILE_NAMES.map(([name]) => name),
        profileName,
      }),
      profileName,
    };
  }

  /** The remote answer is applied: its keys, once, or undefined. */
  commitRemoteAnswer(answer: SessionDescription): SdpHpkeKeys | undefined {
    const { opened } = this;
    if (this.state !== "new" || !opened) {
      this.dropOpened();
      this.endExchangeWithoutMedia(answer);
      return undefined;
    }
    return this.settle(answer, opened.keys, opened.profileName);
  }

  private settle(
    answer: SessionDescription,
    keys: SdpHpkeKeys | undefined,
    profileName?: string,
  ) {
    this.offered?.key.destroy();
    this.offered = undefined;
    // `keys` now belong to the transport; what another exchange left is erased
    // Test: tests/pbt/sdpHpke/sdpHpkeProperty.test.ts "every key is handed over or erased by close()"
    if (this.opened?.keys !== keys) this.dropOpened();
    if (this.prepared?.keys !== keys) this.dropPrepared();
    this.opened = undefined;
    this.prepared = undefined;
    if (keys && acceptedMedia(answer).length === 0) {
      // Both sides see that no transport was agreed: the next offer starts anew
      destroyHpkeKeys(keys);
      return undefined;
    }
    this.state = keys ? "established" : "classic";
    if (keys) this.required = true;
    this.profileName = profileName;
    return keys;
  }

  /** Keys of an opened answer that was never applied. */
  private dropOpened(): void {
    if (this.opened?.keys) destroyHpkeKeys(this.opened.keys);
    this.opened = undefined;
  }

  private dropPrepared(): void {
    if (this.prepared) destroyHpkeKeys(this.prepared.keys);
    this.prepared = undefined;
  }

  /** Erase every key not handed to a transport. */
  close(): void {
    this.offered?.key.destroy();
    this.offered = undefined;
    this.dropOpened();
    this.dropPrepared();
  }
}

/** @internal Overwrite the key bytes. */
export function destroyHpkeKeys({ psk, srtp }: SdpHpkeKeys): void {
  psk.key.fill(0);
  if (!srtp) return;
  for (const key of [
    srtp.localKey,
    srtp.localSalt,
    srtp.remoteKey,
    srtp.remoteSalt,
  ]) {
    key.fill(0);
  }
}
