// RTCPeerConnection configuration: the public configuration types, their
// defaults, input normalization (W3C RTCConfiguration compatibility) and the
// validation `setConfiguration` applies before merging.

import {
  assertDtls12CipherSuitesOption,
  resolveMaxEarlyAppDataBytes,
  resolveMaxEarlyAppDataRecords,
} from "../../../dtls/src/internal";
import { DEFAULT_SCTP_MTU, validateSctpMtu } from "../../../sctp/src";
import type { RTCDataChannelBinaryType } from "../dataChannel";
import { createWebRtcDomException, createWebRtcTypeError } from "../errors";
import { enumerate } from "../helper";
import {
  type Address,
  type InterfaceAddresses,
  type TlsConnectionOptions,
  validateUdpBufferSizes,
} from "../imports/common";
import {
  type CipherSuites,
  type DtlsVersion,
  isMlDsa44Supported,
  isX25519MLKEM768Supported,
} from "../imports/dtls";
import type {
  CandidatePair,
  ConnectivityCheckTimingOptions,
  IceFailoverOptions,
  Message,
  MessageIntegrityMode,
  Protocol,
} from "../imports/ice";
import { HeaderExtensionLimits } from "../imports/rtp";
import { defaultCodecs } from "../media/codec";
import { normalizeCodecMimeType } from "../media/codecCompatibility";
import {
  type RTCRtpCodecParameters,
  RTCRtpHeaderExtensionParameters,
} from "../media/parameters";
import type { KeyFrameRequestRouting } from "../media/router";
import {
  assertRtpHeaderExtensionMode,
  type RtpHeaderExtensionMode,
} from "../media/rtpHeaderExtensionMode";
import type {
  RetransmissionBudgetOptions,
  RetransmissionHistoryOptions,
  RTCRtpSenderOptions,
  SendQueueOptions,
} from "../media/rtpSender";
import type { BandwidthEstimatorOption } from "../media/sender/createBandwidthEstimator";
import type { BundlePolicy } from "../sdp";
import {
  type BundleCandidates,
  BundleCandidatesModes,
  type MLineReuse,
} from "../sdpManager";
import type { DtlsKeys, RTCCertificate } from "../transport/dtls";
import { isMlDsaCertificatePem } from "../transport/dtls-certificate";
import {
  type DtlsHybridKeyShares,
  DtlsHybridKeySharesModes,
  type DtlsKeyExchange,
  DtlsKeyExchangeModes,
  type DtlsPeerAuthentication,
  DtlsPeerAuthenticationModes,
  isHybridDtlsKeyExchange,
  usesMlDsaCertificate,
  usesSdpHpke,
} from "../transport/dtls-types";
import { DEFAULT_MAX_MESSAGE_SIZE } from "../transport/sctp";
import { deepMerge } from "../utils";
import {
  type CompatibilityOption,
  type CompatibilityOptionValue,
  CompatibilityOptionValues,
} from "./compatibilityOptions";

export type DebugConfig = Partial<{
  /**% */
  inboundPacketLoss: number;
  /**% */
  outboundPacketLoss: number;
  /**ms */
  receiverReportDelay: number;
  disableSendNack: boolean;
  disableRecvRetransmit: boolean;
}>;

export interface PeerConfig {
  codecs: Partial<{
    /**
     * When specifying a codec with a fixed payloadType such as PCMU,
     * it is necessary to set the correct PayloadType in RTCRtpCodecParameters in advance.
     *
     * A codec without a payloadType gets a free one in 96-127, then 35-63.
     * @see tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts "PT を明示しない codec が 33 個以上でも offer / answer が通り、PT は 0〜127 で重複しない"
     * @see tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts "明示した PT が 0〜63 / 96〜127 の整数でなければ RangeError、同じ kind の別 codec と重なれば TypeError"
     */
    audio: RTCRtpCodecParameters[];
    video: RTCRtpCodecParameters[];
  }>;
  /**
   * RTP header extensions offered per kind.
   *
   * - An explicit `id` is kept as given. It must be an integer in 1-255,
   *   the IDs RFC 8285 §5 allows in `a=extmap` (0 is padding; 4096-4351 are
   *   offer/answer-only and never sent), and two different URIs must not use
   *   the same `id`, in one kind or across audio and video (one ID means one
   *   URI in a BUNDLE group). The constructor and `setConfiguration` throw a
   *   `TypeError` otherwise and leave the configuration unchanged. The same
   *   URI may use different explicit IDs in audio and video.
   * - IDs 1-14 are sent in the one-byte header form, which every receiver
   *   supports. When a sender negotiates an ID of 15-255, all its packets use
   *   the two-byte form (RFC 8285 §4.3), so the elements werift writes do
   *   not mix the forms in one stream. Without negotiated
   *   `a=extmap-allow-mixed`, the stream keeps one form: one-byte unless an
   *   ID above 14 or a long SDES value needs two-byte, and forwarded elements
   *   that do not fit that form are omitted. With `a=extmap-allow-mixed`, a
   *   forwarded packet whose element does not fit one-byte alone uses the
   *   two-byte form. A forwarded packet in an RFC 3550 generic profile is
   *   rebuilt in the stream's RFC 8285 form so negotiated MID / TWCC /
   *   abs-send-time elements are stamped; the opaque generic extension block
   *   is not carried in that form. Prefer 1-14 for peers that may not read
   *   the two-byte form.
   * - A packet forwarded from another connection is sent with the extensions
   *   negotiated here only, matched by URI (see
   *   {@link PeerConfig.rtpHeaderExtensionMode}). List every URI to forward.
   * - An extension without `id` gets one: the explicit `id` of the same URI
   *   if there is one, else the ID this connection already gave that URI
   *   (same kind first), else the smallest ID no other URI uses or reserves
   *   (audio first, then video). One URI therefore gets one ID in both kinds,
   *   as in Chrome, and `setConfiguration` does not renumber extensions in
   *   use. An ID that `setConfiguration` drops stays reserved for its URI.
   *   More than 14 URIs get IDs above 14 (two-byte form); more than 255
   *   throw a `TypeError`.
   * - A new m-line fits these IDs to the session: a URI another m-line of the
   *   same kind uses keeps that ID, and a configured ID that another URI of
   *   the session holds (also one the peer chose in its offer) moves to a
   *   free ID, so one ID never names two URIs in the BUNDLE group.
   * - The given objects are copied; their `id` is not modified.
   * - `setConfiguration({ headerExtensions })` replaces both lists: a kind the
   *   input leaves out is cleared (pass both kinds to keep one). IDs of the
   *   previous configuration stay reserved for that call only; transceivers
   *   already created keep their lists, and new m-lines are fitted to the
   *   session as described above, so a cleared or dropped URI's ID is not
   *   reused within the session.
   *
   * To keep the IDs of werift 0.x releases before this rule (all extensions
   * numbered 1, 2, ... in audio then video order), pass those IDs explicitly.
   * @see tests/issue/googleMeetInterop.test.ts "明示した extension ID は offer の extmap にそのまま出る"
   * @see tests/issue/googleMeetInterop.test.ts "ID を明示しない同じ URI は audio と video で同じ ID になり、別の URI は別の ID になる"
   * @see tests/issue/googleMeetInterop.test.ts "異なる URI が同じ ID を明示した構成と 1〜255 の整数でない ID は TypeError になり、config は変わらない ($name)"
   * @see tests/issue/googleMeetInterop.test.ts "ID 15 以上の extension を交渉した送信は two-byte header で送られ、受信側で URI どおりに解釈される"
   * @see tests/issue/googleMeetInterop.test.ts "setConfiguration で外した URI の ID は、新しく足した URI に振られない"
   * @see tests/issue/googleMeetInterop.test.ts "answer した後に足した m-line は、交渉済みの extension ID を使う"
   * @see tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts "構成の extension ID は 1〜255 で明示 ID と使用中の ID を保ち、拒否は仕様どおりで何も変えない"
   */
  headerExtensions: Partial<{
    audio: RTCRtpHeaderExtensionParameters[];
    video: RTCRtpHeaderExtensionParameters[];
  }>;
  iceTransportPolicy: "all" | "relay";
  /** Advertise local ICE lite and operate in the controlled role. */
  iceLite: boolean;
  iceServers: RTCIceServer[];
  /**
   * Fall back to the built-in public STUN server (`stun.l.google.com:19302`)
   * when `iceServers` contains no STUN URL (empty or TURN-only).
   * Set to false to gather server-reflexive candidates only from the STUN
   * servers given in `iceServers`. Defaults to true.
   */
  iceUseDefaultStunServer: boolean;
  /**
   * UDP port range `[min, max]` of the ICE sockets, shared by every ICE
   * transport. Minimum port and Maximum port must not be the same value.
   * See `iceWildcardStunSocket` for the sockets that use it.
   */
  icePortRange: [number, number] | undefined;
  /**
   * When an ICE transport opens the IPv4 wildcard STUN socket (see
   * `iceInterfaceAddresses`) in addition to its host sockets. It has no
   * effect on the IPv6 wildcard STUN socket.
   *
   * - `"auto"` (default): as `"fallback"` with `icePortRange`, as `"always"`
   *   without it.
   * - `"always"`: always opened, taking a port of the `icePortRange`.
   * - `"fallback"`: only when no IPv4 host socket could be bound, or
   *   when the OS sends to the STUN / TURN servers from an address without a
   *   host socket (an excluded interface). This saves one socket (port)
   *   per ICE transport otherwise. A remote candidate routed from such an
   *   address opens it as well; when it arrives after gathering, no candidate
   *   is signaled for the socket, so a peer behind a NAT may need an ICE
   *   restart (it signals the candidate) or `"always"`. A DNAT to another
   *   local address needs `"always"`.
   *
   * When the path to a peer behind a NAT leaves through another public
   * address than the path to the STUN server (a VPN), use a TURN server.
   *
   * Like `icePortRange`, a change by `setConfiguration()` applies to the ICE
   * transports created afterwards, not to an ICE restart of an existing one.
   */
  iceWildcardStunSocket: "auto" | "always" | "fallback";
  /**
   * werift extension. Requested OS receive buffer size (`SO_RCVBUF`), in
   * bytes, of each UDP socket ICE opens for this connection: the host
   * sockets, the wildcard sockets of server-reflexive gathering and the TURN
   * over UDP sockets. TCP / TLS sockets are not affected. Unset
   * (`undefined`, the default) keeps the OS default.
   *
   * An integer from 1 to 2147483647; anything else makes the constructor and
   * `setConfiguration()` throw a `RangeError` and changes nothing.
   *
   * It is a request, not a guarantee. Linux clamps it to `net.core.rmem_max`
   * (raise that sysctl to go beyond it), raises a very small value to its
   * minimum, and reports twice the value it set. macOS and BSD have other
   * limits and may refuse a value; a refusal is logged and the socket keeps
   * the OS value. The size is per socket, so the memory it may take grows
   * with the number of local addresses, TURN servers and ICE transports.
   *
   * With `setConfiguration()`:
   * - a new value applies to the ICE transports created afterwards, never to
   *   an existing one;
   * - an ICE restart does not apply it either: the transport keeps its UDP
   *   sockets and the values it was created with;
   * - an explicit `undefined` does not unset a value given before.
   */
  iceUdpRecvBufferSize: number | undefined;
  /**
   * werift extension. As `iceUdpRecvBufferSize`, for the send buffer
   * (`SO_SNDBUF`; the Linux limit is `net.core.wmem_max`). The two are
   * independent: either can be given or updated alone.
   */
  iceUdpSendBufferSize: number | undefined;
  /**
   * Local addresses to bind the ICE UDP host sockets to, per family
   * (`udp4` / `udp6`).
   *
   * The address given for a family is the only host address of that family:
   * its host candidate advertises the address the socket is actually bound
   * to, even when it is not an enumerated interface address (loopback, tun,
   * VPN, ...). If the bind fails, the family has no UDP host candidate.
   * A family left unspecified while the other one is set gathers no
   * enumerated addresses (only its `iceAdditionalHostAddresses`).
   *
   * When unset, each enumerated interface address gets a UDP host socket
   * bound to that address, so connectivity checks leave from the advertised
   * candidate on multi-NIC hosts. An address whose bind fails is not
   * advertised. VPN / tunnel interfaces (`tun`, `utun`, `ipsec`, `tap`) are
   * gathered with a low priority and the default-route address with the
   * highest: the source address of the route to the configured STUN / TURN
   * server (without one, no address is preferred and nothing else is probed).
   * With a STUN server, one more socket per family (the IPv4 one may be
   * only a fallback, see `iceWildcardStunSocket`) is bound to the wildcard
   * address: it advertises no host candidate but maps the route the OS picks
   * (server-reflexive candidate with `raddr 0.0.0.0`).
   * `setLocalDescription()` waits only for that socket and the
   * default-route one (for every host socket when there is neither); the other interfaces' server-reflexive candidates
   * trickle through `onicecandidate` before the end-of-candidates `null`.
   * Set a family to `0.0.0.0` / `::` to gather its enumerated addresses over
   * wildcard sockets instead.
   */
  iceInterfaceAddresses: InterfaceAddresses | undefined;
  /** Add additional host (local) addresses to use for candidate gathering.
   * Notably, you can include hosts that are normally excluded, such as loopback, vmnet / veth interfaces, etc.
   * For a family bound by `iceInterfaceAddresses`, addresses other than the bound one are ignored.
   * An address assigned to a local interface is bound like an enumerated one; any other address
   * (a 1:1 NAT public address, for example) is gathered over a wildcard socket.
   */
  iceAdditionalHostAddresses: string[] | undefined;
  iceUseIpv4: boolean;
  iceUseIpv6: boolean;
  iceUseTcp: boolean;
  /** Gather passive (listening) TCP host candidates. Defaults to true. */
  iceTcpPassive: boolean;
  /**
   * Seconds to wait for server-reflexive candidates while gathering.
   * Defaults to 5 when undefined. `setLocalDescription()` waits for it only
   * on the wildcard and default-route sockets (see `iceInterfaceAddresses`),
   * and only with `iceGatheringCompletion: "blocking"`.
   */
  iceStunGatherTimeout: number | undefined;
  /**
   * Seconds to wait for a TURN TCP/TLS connection to be established.
   * Defaults to 8 when undefined.
   */
  iceTurnConnectTimeout: number | undefined;
  /**
   * werift extension. Milliseconds after the start of a `turn:` (UDP) URL's
   * allocation at which its TCP fallback starts while UDP has not completed
   * (`IceOptions.turnTcpFallbackDelayMs`). Defaults to 500 when undefined;
   * `0`: together with UDP; `false`: only once UDP failed, about 6.4 s where
   * UDP is blocked. With `iceNomination: "regular"`, which moves no selection
   * while werift is controlling (without negotiated renomination), undefined means `false`.
   * A negative or non-finite value, or one above 2147483647, counts as
   * `undefined`.
   *
   * UDP succeeding first gives the server's only relay candidate. When TCP
   * succeeds first, its candidate is used at once and UDP goes on: a UDP
   * relay that succeeds later comes through `icecandidate` with a higher
   * priority and the connection moves to it, unless the controlling peer does
   * not replace its selection (`iceNomination: "regular"`, an ICE-lite peer).
   * The TURN server then holds two allocations per URL until the connection
   * closes or restarts ICE, the TCP one as a failover backup. Gathering
   * completes only once UDP succeeded or failed (about 6.4 s where UDP is
   * blocked); `setLocalDescription()` with
   * `iceGatheringCompletion: "blocking"` does not wait for that. With
   * `iceNomination: "regular"` here the first allocation is the only one.
   *
   * The TURN server may keep the allocation of an attempt cancelled before
   * its Allocate response was processed until its lifetime ends. While TCP
   * starts early, a UDP URL gets no fallback when the same server and
   * credential are also configured with `?transport=tcp`; with `false` (also
   * undefined with `iceNomination: "regular"`) it still falls back once UDP
   * failed, a second TCP allocation. `setConfiguration()` changes it for the ICE transports
   * created afterwards.
   */
  iceTurnTcpFallbackDelayMs: number | false | undefined;
  /**
   * Whether `setLocalDescription()` waits for ICE candidate gathering. A
   * compatibility option: `compatibility: "standard"` (and so
   * `werift/polyfill`) sets `"standard"` unless it is given;
   * `setConfiguration()` changes it from the next `setLocalDescription()`.
   *
   * - `"blocking"` (default): resolves once the host candidates, every TURN
   *   allocation and the representative server-reflexive queries are done;
   *   the description carries them.
   * - `"standard"` (W3C webrtc-pc / RFC 8838, as browsers): resolves once
   *   the description is applied, before any candidate. Every candidate
   *   trickles through `icecandidate` and is added to the local
   *   description; the end-of-candidates `null` comes once, last. Gathering
   *   failures are events, never a rejection.
   *
   * A peer that cannot trickle uses `"blocking"` or the wait in "Trickle
   * ICE" of the README.
   * @see tests/iceGatheringCompletion/acceptance.test.ts "(blocking, the default) 2.1: setLocalDescription() still waits for the TURN allocation"
   * @see tests/transport/iceGatheringCompletion.test.ts "resolves before any candidate while the TURN allocation and STUN query hang"
   * @see tests/transport/iceGatheringCompletion.test.ts "trickled candidates are added to localDescription"
   * @see tests/transport/iceGatheringCompletion.test.ts "with two transports end-of-candidates comes once, after the last candidate"
   * @see tests/transport/iceGatheringCompletion.test.ts "a TURN authentication failure is an icecandidateerror, not a rejection"
   * @see tests/transport/iceGatheringCompletion.test.ts "a change applies from the next setLocalDescription()"
   * @see tests/transport/iceGatheringCompletion.test.ts "compatibility: standard sets standard unless iceGatheringCompletion is given"
   * @see tests/transport/iceGatheringCompletion.test.ts "the README's non-trickle wait settles with bundleCandidates %s: first offer, renegotiation without a gathering, new BUNDLE owner"
   * @see tests/pbt/gatheringEnd/gatheringEndProperty.test.ts "fixed: %s while it gathers: end-of-candidates still comes once"
   * @see tests/pbt/gatheringEnd/gatheringEndProperty.test.ts "fixed: %s with an end-of-candidates held: the replaced gathering announces none"
   */
  iceGatheringCompletion: IceGatheringCompletion;
  /**
   * Seconds ICE waits for a connectivity check from the peer when it has no
   * candidate pair of its own to check after both sides ended their
   * candidates (the peer offered only active TCP candidates, as Firefox does
   * for ICE-TCP, or none werift can reach). Without a check in that time the
   * ICE transport fails. With `iceLite`, which sends no checks, ICE waits the
   * same time whenever it has no candidate pair, also while it still
   * gathers. The deadline is fixed when the wait begins; once gathering ended
   * without a socket that could receive a check, ICE fails at once. It also
   * bounds, from the start of the checks, the wait for a late check after
   * every candidate pair failed (in the role of the RFC 8863 PAC timer).
   * Defaults to 30 when undefined; 0 fails at once.
   */
  iceIncomingCheckTimeout: number | undefined;
  /**
   * werift extension. Timing of UDP ICE connectivity checks
   * (`IceOptions.connectivityCheckTiming`): a candidate pair is checked every
   * `intervalMs` (default 200, stretched to 20ms × the pairs still being
   * checked) and fails after `timeoutMs` (default 7500) without an answer.
   * TCP checks, consent and failover backup probes keep their own deadlines.
   * `timeoutMs` also applies to nominations; see `iceNomination` for how long
   * `"regular"` retries them.
   */
  iceConnectivityCheckTiming: ConnectivityCheckTimingOptions | undefined;
  /**
   * werift extension. With `iceNomination: "regular"`: milliseconds the
   * controlling ICE agent keeps checking before it nominates a candidate pair,
   * so a higher-priority candidate trickled shortly after a lower-priority one
   * succeeded can still be selected. Maps to `IceOptions.nominationDelayMs`:
   * 300 when undefined, 0 nominates the first valid pair at once.
   */
  iceNominationDelayMs: number | undefined;
  /**
   * werift extension. How the controlling ICE agent nominates toward a full
   * ICE peer (`IceOptions.nomination`). `"semi-aggressive"` (default when
   * undefined, as Chrome): the first pair whose check succeeds is selected at
   * once and a higher-priority pair that succeeds later replaces it.
   * `"regular"`: RFC 8445 regular nomination, one nomination after
   * `iceNominationDelayMs`. If its responses are lost it is retried on the
   * same pair for up to three transactions, then the ICE transport fails,
   * independently of `iceIncomingCheckTimeout`: about 22.5s after the first
   * nomination with the default `iceConnectivityCheckTiming`.
   */
  iceNomination: "semi-aggressive" | "regular" | undefined;
  /**
   * werift extension. Enable ICE renomination
   * (draft-thatcher-ice-renomination, as libwebrtc implements it): every
   * description advertises `a=ice-options:trickle renomination`. When the
   * remote description advertises `renomination` too, the controlling agent
   * nominates with the NOMINATION STUN attribute and an increasing value, so
   * a later, better pair reliably replaces the selection on both sides
   * (`IceOptions.renomination`). Chrome advertises it only when its SDP is
   * modified before `setLocalDescription`; as the controlled side it honours
   * the attribute regardless. Defaults to false.
   *
   * Even when false, a controlling agent that moved off a selected pair that
   * stopped working (`iceFailover`) sends NOMINATION next to USE-CANDIDATE
   * from then on, so that a peer such as Pion follows it to a lower-priority
   * pair. A selection, also the first one after an ICE restart, then takes one
   * more round trip.
   */
  iceRenomination: boolean;
  /**
   * werift extension. Thresholds of the failover of the selected candidate
   * pair without an ICE restart (with semi-aggressive nomination or
   * renomination): how soon a pair is unwritable (`unwritableMinChecks`,
   * `unwritableTimeout`) and how soon a selected pair that stopped receiving
   * moves to a backup (`receivingTimeout`, `receivingSwitchingDelay`). Maps
   * to `IceOptions.failover`; each unset or invalid value keeps its default
   * (libwebrtc's: 5 checks, 5000 ms, 2500 ms, 1000 ms). The unwritable
   * thresholds also decide when `connectionState` becomes `disconnected`.
   */
  iceFailover: IceFailoverOptions | undefined;
  turnTransport: "udp" | "tcp" | "tls" | undefined;
  turnTlsOptions: TlsConnectionOptions | undefined;
  /**
   * Preferred IP family of the TURN/UDP socket, applied only when the TURN
   * server is a hostname. Ignored for an IP literal server, whose own family
   * always selects the socket. Defaults to 4 when undefined.
   */
  turnUdpFamily: 4 | 6 | undefined;
  /** @deprecated Prefer turn URL transport parameters or turnTransport. */
  forceTurnTCP: boolean;
  /** such as google cloud run */
  iceUseLinkLocalAddress: boolean | undefined;
  /** If provided, is called on eligible authenticated Binding Requests.
   * Return `true` if a STUN response should be sent, false if it should be skipped. */
  iceFilterStunResponse:
    | ((message: Message, addr: Address, protocol: Protocol) => boolean)
    | undefined;
  iceFilterCandidatePair: ((pair: CandidatePair) => boolean) | undefined;
  /**
   * Opt-in SPED (DTLS handshake embedded in ICE Binding).
   * Omit or false: ICE completes, then DTLS starts (current serial path).
   * true: this PeerConnection only overlaps ICE checks with DTLS 1.3 handshake.
   * Requires explicit DTLS 1.3 in `dtls.protocolVersions`
   * (`dtls.protocolVersions` defaults to empty / DTLS 1.2 only).
   * Cannot be combined with `dtls.helloRetryRequest: true`
   * (SPED uses ICE-authenticated address validation, not a DTLS cookie).
   * Both are validated by the constructor and `setConfiguration()`, which
   * throw synchronously and leave the configuration unchanged.
   */
  sped?: boolean;
  /**
   * WARP early outbound and encrypted-media buffering policy.
   * - `allowEarlyServerData` (default false): the DTLS server may send
   *   application data / media before the SDP fingerprint is verified.
   *   Requires {@link PeerConfig.sped} `true` and DTLS 1.3; the constructor
   *   and `setConfiguration()` throw synchronously otherwise.
   * - `earlyMediaPolicy` (default `"drop"`): `"buffer"` retains inbound
   *   encrypted media received before authentication (bounded) instead of
   *   dropping it. Inbound data is never delivered before authentication.
   * - `sendBeforeNomination` (default false): once the DTLS handshake is
   *   done on this side (the DTLS client right after its Finished) and the
   *   peer is authenticated, send application data and media on a valid
   *   candidate pair (its own connectivity check succeeded) instead of
   *   waiting for ICE nomination and consent (RFC 8445 §12.1, SPED
   *   draft-00 §3.1.2.2). Applies only until a selected pair exists; never
   *   during an ICE restart or on relay pairs. A peer that drops data
   *   arriving before its own nomination only loses it like any packet loss
   *   (SCTP retransmits). Requires {@link PeerConfig.sped} `true`; the
   *   constructor and `setConfiguration()` throw synchronously otherwise.
   * `setConfiguration()` merges these fields and applies them to every open
   * DTLS transport, including ones a pending description prepared.
   */
  warp?: {
    allowEarlyServerData?: boolean;
    earlyMediaPolicy?: "drop" | "buffer";
    sendBeforeNomination?: boolean;
  };
  /**
   * Integrity attributes of the ICE connectivity checks and consent requests
   * werift sends (RFC 8489 short-term credentials). Applies to ICE transports
   * created after it is set.
   * - `undefined` / `"sha1"` (default): MESSAGE-INTEGRITY only. Browsers
   *   (libwebrtc, Firefox) accept this.
   * - `"sha256"`: MESSAGE-INTEGRITY-SHA256 only. Only for peers known to
   *   support it: a peer that does not know the attribute rejects the checks.
   * - `"both"`: MESSAGE-INTEGRITY followed by MESSAGE-INTEGRITY-SHA256.
   *
   * Checks and responses from the peer are accepted with either algorithm,
   * and responses are always signed with the algorithm of the request.
   */
  iceMessageIntegrity: MessageIntegrityMode | undefined;
  /**
   * Advertise the `ice2` ice-option (`a=ice-options:trickle ice2`, RFC 8445
   * §10 / RFC 8839) to declare an RFC 8445 agent. Defaults to false
   * (`a=ice-options:trickle`). It is only a declaration: werift runs the
   * RFC 8445 procedures either way. Cannot be changed after construction.
   */
  iceOptionIce2: boolean;
  dtls: Partial<{
    keys: DtlsKeys;
    /**
     * DTLS protocol versions in preference order.
     * Unspecified / empty keeps DTLS 1.2 only. DTLS 1.3 requires explicit opt-in.
     * Independent of {@link PeerConfig.sped} (SPED also requires DTLS 1.3; validated by the constructor / setConfiguration()).
     */
    protocolVersions: readonly DtlsVersion[];
    /**
     * DTLS 1.3 HelloRetryRequest cookie exchange.
     * Default false: ICE-authenticated path omits cookie HRR and saves 1 RTT.
     * true: send a cookie-bearing HRR (mapped internally to addressValidation: "dtls-cookie").
     * Group-only HRR for key_share correction is independent of this option.
     * Cannot be combined with {@link PeerConfig.sped} `true`.
     */
    helloRetryRequest?: boolean;
    /**
     * Max application-data records held before the peer is authenticated
     * (DTLS 1.2 records that overtook the peer's Finished, DTLS 1.3 early
     * records, the SDP fingerprint gate). Default 256; a positive integer or
     * `EARLY_APP_DATA_UNLIMITED`. Fixed once a DTLS transport exists.
     * @see tests/integrate/dtlsEarlyAppDataLimits.test.ts "constructor limits reach the DTLS socket and the fingerprint gate of a connected transport"
     * @see tests/integrate/dtlsEarlyAppDataLimits.test.ts "an invalid %s (%s) throws from the constructor and setConfiguration"
     * @see tests/integrate/dtlsEarlyAppDataLimits.test.ts "the limits cannot be changed after a DTLS transport is created"
     */
    maxEarlyAppDataRecords?: number;
    /**
     * Max bytes of that held data. Default 256 KiB; same rules as
     * `maxEarlyAppDataRecords`.
     */
    maxEarlyAppDataBytes?: number;
    /**
     * DTLS 1.3 key exchange (the key_share groups the handshake offers and
     * accepts). DTLS 1.2 is not affected.
     * - `"classic"` (default, same as omitting it): X25519, then P-256.
     * - `"hybrid-preferred"`: the hybrid post-quantum group X25519MLKEM768
     *   (ML-KEM-768 + X25519, TLS NamedGroup 0x11EC) first, then X25519 and
     *   P-256. As DTLS client werift sends only an X25519 key share (both
     *   shares with {@link PeerConfig.sped} and a peer that advertises SPED, or
     *   always with `hybridKeyShares: "hybrid-and-x25519"`);
     *   a server that prefers the hybrid group asks for it with a
     *   HelloRetryRequest. Firefox as DTLS server stays on X25519; use
     *   `"hybrid-required"` when that direction must be post-quantum too.
     * - `"hybrid-required"`: X25519MLKEM768 only. A peer without hybrid
     *   support fails the DTLS handshake (`handshake_failure`, the transport
     *   and the connection become `"failed"`); it never falls back to ECDHE
     *   silently.
     *
     * Only the key exchange is post-quantum. Certificates, CertificateVerify
     * signatures and the SDP fingerprint stay RSA / ECDSA, so the hybrid group
     * protects recorded traffic against later decryption
     * (harvest-now-decrypt-later) but authentication is not post-quantum.
     *
     * The hybrid modes need DTLS 1.3 in `protocolVersions` (`"hybrid-required"` cannot be combined with DTLS 1.2: a DTLS 1.2 peer would connect with ECDHE) and ML-KEM-768 in
     * `node:crypto` (Node.js 24.7+ built with OpenSSL 3.5+; not Node.js 22);
     * otherwise the constructor and `setConfiguration()` throw. Check the
     * runtime with `isX25519MLKEM768Supported()`. The hybrid ClientHello and
     * ServerHello are fragmented over several datagrams.
     * `getStats()` reports the negotiated group in the transport stats
     * (`warpTlsGroup`, e.g. `"X25519MLKEM768"` or `"x25519"`). Fixed once a
     * DTLS transport exists.
     * @see tests/integrate/dtlsHybridKeyExchange.test.ts "hybrid-preferred peers negotiate X25519MLKEM768 and carry DataChannel and SRTP media"
     * @see tests/integrate/dtlsHybridKeyExchange.test.ts "%s (offerer, DTLS server) × %s (answerer, DTLS client) falls back to x25519"
     * @see tests/integrate/dtlsHybridKeyExchange.test.ts "hybrid-required fails against a classic peer instead of falling back (%s offerer × %s answerer)"
     * @see tests/integrate/dtlsHybridKeyExchange.test.ts "SPED with a peer that advertises SPED sends the hybrid and X25519 shares in the first ClientHello and negotiates X25519MLKEM768 without a HelloRetryRequest"
     * @see tests/integrate/dtlsHybridKeyExchange.test.ts "SPED carries the HelloRetryRequest and the fragmented hybrid ClientHello / ServerHello in ICE Binding when the remote description does not advertise SPED"
     * @see tests/integrate/dtlsHybridKeyExchange.test.ts "SPED peers on a relay-only path (TURN over %s) send the two-share first ClientHello directly through TURN in datagrams of at most 1200 bytes and negotiate X25519MLKEM768"
     * @see tests/integrate/dtlsHybridKeyExchange.test.ts "keyExchange cannot be changed after a DTLS transport is created"
     */
    keyExchange?: DtlsKeyExchange;
    /**
     * Key shares of the first ClientHello with `keyExchange: "hybrid-preferred"`
     * when werift is the DTLS client (the DTLS server and the other modes do
     * not send a first ClientHello of their own choice).
     * - `"auto"` (default, same as omitting it): only X25519, so the first
     *   ClientHello fits one datagram and a server that rejects a fragmented
     *   first ClientHello still connects; a server that prefers the hybrid
     *   group asks for it with a HelloRetryRequest (one more round trip).
     *   With {@link PeerConfig.sped} and a peer that advertises SPED, both
     *   shares.
     * - `"hybrid-and-x25519"`: always X25519MLKEM768 + X25519, also without
     *   SPED. A hybrid-preferring server (werift, Chromium, Pion) picks
     *   X25519MLKEM768 without a HelloRetryRequest, and a classic server picks
     *   X25519 from the second share; the first ClientHello (~1.5 KB) is
     *   fragmented over two datagrams, which some servers (wolfSSL by default)
     *   reject. With DTLS 1.2 in `protocolVersions` the same shares go in the
     *   dual-stack ClientHello, which a DTLS 1.2 cookie server receives as one
     *   datagram larger than the MTU.
     *
     * Any other `keyExchange` throws (constructor and `setConfiguration()`).
     * Fixed once a DTLS transport exists.
     * @see tests/integrate/dtlsHybridKeyExchange.test.ts "hybridKeyShares %s without SPED: the DTLS client sends ClientHellos with message_seq %j and negotiates X25519MLKEM768"
     * @see tests/integrate/dtlsHybridKeyExchange.test.ts "hybridKeyShares hybrid-and-x25519 × a classic DTLS server connects with X25519 from the second share without a HelloRetryRequest"
     * @see tests/integrate/dtlsHybridKeyExchange.test.ts "hybridKeyShares other than auto without keyExchange hybrid-preferred throws from the constructor and setConfiguration (%s)"
     */
    hybridKeyShares?: DtlsHybridKeyShares;
    /**
     * DTLS 1.2 cipher suites in preference order (`CipherSuite` values).
     * Default (omitted): AES-128-GCM, then ChaCha20-Poly1305
     * (`0xC02B`, `0xC02F`, `0xCCA9`, `0xCCA8`), which browsers negotiate as
     * AES-128-GCM. List ChaCha20-Poly1305 only, or first, to use it with a
     * browser:
     * - werift as DTLS client offers these suites in this order; Chromium
     *   follows the client's order, Firefox picks from what is offered.
     * - werift as DTLS server picks the first of these that matches its
     *   certificate key type and that the peer offers.
     *
     * A peer that offers none of them fails the DTLS handshake. Entries must
     * be distinct suites of that default list (otherwise the constructor and
     * `setConfiguration()` throw). DTLS 1.3 is not affected. `getStats()`
     * reports the suite in use as `dtlsCipher`. Fixed once a DTLS transport
     * exists.
     * @see tests/integrate/dtlsCipherSuites.test.ts "cipherSuites %s (offerer) × %s (answerer) negotiates %s and carries DataChannel and SRTP media"
     * @see tests/integrate/dtlsCipherSuites.test.ts "an invalid cipherSuites (%j) throws a configuration TypeError"
     * @see tests/integrate/dtlsCipherSuites.test.ts "cipherSuites cannot be changed after a DTLS transport is created"
     */
    cipherSuites?: readonly CipherSuites[];
    /**
     * Experimental: how the DTLS peer is authenticated. The API, the wire
     * format and the certificates may change in any release, and no browser
     * supports the modes other than `"classic"`; the name loses its prefix
     * once the option is stable. See
     * docs/security/post-quantum-peer-authentication.md for the comparison.
     * - `"classic"` (default, same as omitting it): ECDSA / RSA certificate and
     *   `a=fingerprint`, unchanged.
     * - `"ml-dsa-44"`, `"ml-dsa-44-unsigned"`: post-quantum signature with an
     *   ML-DSA-44 certificate, self-signed or without a signature (RFC 9925).
     *   Both peers need it; an ECDSA / RSA peer fails the DTLS handshake. Needs
     *   `protocolVersions: [DtlsVersion.V1_3]` and ML-DSA in `node:crypto`
     *   (`isMlDsa44Supported()`); `certificates` / `dtls.keys`, when given, must
     *   be ML-DSA-44. `certificateScope: "process"` is not used.
     * - `"sdp-hpke-preferred"`, `"sdp-hpke-required"`: SRTP keys and a DTLS 1.3
     *   PSK from an ML-KEM-768 + X25519 key encapsulation in the offer and
     *   answer (`a=hpke`), no certificate; SRTP starts before DTLS completes.
     *   Media that arrives before the DTLS transport starts is held whatever
     *   `warp.earlyMediaPolicy` says; after a fallback to `"classic"` the
     *   policy applies from the start on.
     *   The first exchange decides for its transport: `preferred` continues
     *   with `"classic"` when the peer does not use `a=hpke`, `required` rejects
     *   its description. Afterwards nothing falls back, not even in the new
     *   exchange that follows when every m-line was stopped. Needs DTLS 1.3
     *   (`required`: only 1.3), `bundlePolicy: "max-bundle"`, no `sped`, and
     *   ML-KEM-768 in `node:crypto` (`isX25519MLKEM768Supported()`).
     *
     * Every mode trusts the signaling path: whoever can rewrite the SDP can
     * replace the fingerprint or the `a=hpke` lines. Use with `keyExchange`
     * for a post-quantum key exchange in the certificate modes. Fixed once a
     * DTLS transport exists, and while an offer is pending.
     * @experimental
     * @see tests/pbt/peerAuthMatrix/peerAuthMatrixProperty.test.ts "a pair connects with the expected authentication, or not at all"
     * @see tests/pbt/peerAuthConfiguration/peerAuthConfigurationProperty.test.ts "a configuration throws exactly when it cannot run the mode"
     */
    experimentalPeerAuthentication?: DtlsPeerAuthentication;
    /** @internal Test seam: whether this runtime supports ML-DSA-44. */
    isMlDsa44Supported?: () => boolean;
    /**
     * @internal Test seam: whether this runtime supports X25519MLKEM768
     * (default `isX25519MLKEM768Supported` of the DTLS package).
     */
    isX25519MLKEM768Supported?: () => boolean;
  }>;
  icePasswordPrefix: string | undefined;
  bundlePolicy: BundlePolicy;
  rtcpMuxPolicy: "require";
  iceCandidatePoolSize: number;
  certificates: RTCCertificate[];
  /**
   * Which default DTLS certificate is used when neither `certificates` nor `dtls.keys` is given
   * (see {@link CompatibilityOptionValues}). Cannot be changed after construction.
   * - `"standard"` (default): each RTCPeerConnection generates its own certificate, as browsers do.
   *   All DTLS transports of that connection share it. A peer that learns one connection's
   *   certificate cannot reuse it against another connection (see docs/security/post-quantum.md).
   *   Generating one costs about 0.2 ms of CPU per connection.
   * - `"process"` (the default up to v0.29.3): one certificate shared by every RTCPeerConnection
   *   in the process, so their `a=fingerprint` values are identical. Anyone who connects once
   *   gets that certificate, and its key protects every other connection of the process.
   *
   * Also accepts the v0.27.0 name `"peerConnection"` (= `"standard"`).
   */
  certificateScope: CertificateScope;
  debug: DebugConfig;
  midSuffix: boolean;
  /** Advertised local SCTP max-message-size in SDP. Use 0 for unlimited. */
  maxMessageSize: number;
  /**
   * The initial `binaryType` of every data channel this connection creates,
   * by `createDataChannel()` or announced by the remote peer (a compatibility
   * option, see {@link CompatibilityOptionValues} and
   * {@link RTCDataChannelBinaryType}).
   * - `"nodebuffer"` (default, werift's own value): binary messages arrive as
   *   a Node.js `Buffer`, as before this option existed.
   * - `"standard"`: the browser default, `"arraybuffer"` (W3C); the channel's
   *   `binaryType` reads `"arraybuffer"`.
   * - `"arraybuffer"` / `"blob"`: binary messages arrive as an `ArrayBuffer`
   *   / a `Blob` (`werift/polyfill` uses `"arraybuffer"`).
   *
   * Another value is a `TypeError`. `compatibility: "standard"` sets it to
   * `"standard"` when it is not given. `setConfiguration()` may change it; the
   * new value applies to channels created afterwards, and an existing
   * channel changes with its own `binaryType` setter.
   * @see tests/datachannel/binaryType.test.ts "dataChannelBinaryType: standard gives channels the W3C default arraybuffer"
   */
  dataChannelBinaryType: DataChannelBinaryTypeOption;
  /**
   * When true, padding-only RTP is omitted from onReceiveRtp and later media
   * sequence numbers are compacted. Default false preserves wire RTP events.
   */
  filterProbePaddingOnReceiveRtp: boolean;
  /**
   * When true, an RTP packet whose payload type was not negotiated (or was
   * dropped by a renegotiation) is delivered on `onReceiveRtp` of the track it
   * already resolved to, as `{ type: "unknownPayload" }`, on the SSRC and the
   * RID route alike. For consumers that forward raw RTP. The packet is raw: not
   * in the receive statistics or NACK, it does not unmute the track or update
   * `track.header`, and padding-only packets are not delivered. Default false:
   * such packets are dropped.
   */
  deliverUnknownPayloadRtp: boolean;
  /** Send-side estimator used by each new sender; defaults to `"lightweight"`. */
  bandwidthEstimator: BandwidthEstimatorOption;
  /** SCTP outbound packet MTU used for DATA chunk fragmentation. */
  sctp: { mtu: number };
  /**
   * Queue outbound RTP on each sender until DTLS is connected.
   * Disabled by default. Pass `true` or `{ enabled: true, maxLength }` to buffer.
   */
  pendingRtp: NonNullable<RTCRtpSenderOptions["pendingRtp"]>;
  /**
   * Bounds of each new sender's NACK retransmission history (werift
   * extension, {@link RetransmissionHistoryOptions}). Default `{}`: the last
   * 128 media packets, no age limit. For SFU / high-bitrate relays, e.g.
   * `{ durationMs: 2000, maxPackets: 4096, maxBytes: 8 * 1024 * 1024 }`.
   * `setConfiguration()` may change it; the new value applies to senders
   * created afterwards.
   * @see tests/media/retransmissionHistory.test.ts
   */
  retransmissionHistory: NonNullable<
    RTCRtpSenderOptions["retransmissionHistory"]
  >;
  /**
   * Bitrate and age limits of each new sender's NACK retransmissions (werift
   * extension, {@link RetransmissionBudgetOptions}). Default `{}`: no limit.
   * The limit is per sender, not per transport. `setConfiguration()` may
   * change it; the new value applies to senders created afterwards.
   * @see tests/media/retransmissionBudget.test.ts
   */
  retransmissionBudget: NonNullable<
    RTCRtpSenderOptions["retransmissionBudget"]
  >;
  /**
   * Limits of each new sender's paced (GCC) send queue (werift extension,
   * {@link SendQueueOptions}). Default `{}`. `setConfiguration()` may change
   * it; the new value applies to senders created afterwards.
   * @see tests/media/sendQueue.test.ts
   */
  sendQueue: NonNullable<RTCRtpSenderOptions["sendQueue"]>;
  /**
   * How each new sender sends the header extensions of packets given to
   * `sendRtp()` or received on its track (werift extension,
   * {@link RtpHeaderExtensionMode}). `setConfiguration()` may change it; the
   * new value applies to senders created afterwards
   * (`RTCRtpSender.rtpHeaderExtensionMode` changes one sender).
   * - `"standard"` (default): for WebRTC peers, also when an SFU forwards a
   *   received track. Every packet carries the sender's own MID / RID / TWCC /
   *   abs-send-time. Other extensions both connections negotiated are sent
   *   under this connection's ID for the same URI; those it did not negotiate
   *   and a generic RFC 3550 profile block are dropped. A stream keeps one
   *   RFC 8285 form unless `a=extmap-allow-mixed` was negotiated, so elements
   *   outside that form are dropped too.
   * - `"passthrough"`: for a receiver of your own that reads data the SDP does
   *   not describe. As `"standard"`, but unnegotiated elements keep their ID
   *   (dropped if this connection uses that ID), a generic RFC 3550 profile
   *   block is sent unchanged on a packet without werift's extensions (no TWCC
   *   sequence, so the bandwidth estimator does not see it), and an element
   *   that does not fit one-byte switches its packet to two-byte, also when the
   *   peer did not offer `a=extmap-allow-mixed` (RFC 8285 §6).
   *
   * `RTCRtpSender.getDroppedHeaderExtensionStats()` counts what was dropped.
   * @see tests/media/rtpSender.test.ts "rtpHeaderExtensionMode は既定 standard で、指定した値が新しい sender に渡り、setConfiguration 後は以降の sender に使われる"
   * @see tests/media/headerExtensionForwarding.test.ts
   */
  rtpHeaderExtensionMode: RtpHeaderExtensionMode;
  /**
   * How local SDP marks inactive / stopped m-lines (see {@link CompatibilityOptionValues}).
   * Cannot be changed after construction.
   * - `"standard"` (default): an accepted `inactive` m-line keeps a non-zero port, as JSEP
   *   and browsers do. Only rejected (no common codec / remote port 0) or stopped m-lines
   *   use port 0, and only those negotiated port 0 positions are reused by new transceivers.
   * - `"aggressive"`: behavior before v0.25.0. `inactive` m-lines are also written with
   *   port 0, so the remote side treats them as rejected and their positions are reused.
   *
   * Also accepts the v0.27.0 name `"compatible"` (= `"standard"`).
   */
  mLineReuse: MLineReuse;
  /**
   * How a remote offer's m-sections are paired with local transceivers that
   * have no MID yet (see {@link CompatibilityOptionValues}). Cannot be changed
   * after construction.
   * - `"byKind"` (default): behavior up to v0.27.0. Any unassociated,
   *   non-stopped transceiver of the same kind is paired (the one at the same
   *   m-line index first), whatever created it. In glare (perfect negotiation)
   *   the remote offer can take over a transceiver created with
   *   `addTransceiver(kind, { direction: "sendonly" })` and its direction
   *   becomes `sendrecv`.
   * - `"standard"`: RFC 8829 (JSEP) section 5.10, as browsers do. An
   *   m-section whose MID no transceiver has is associated only with an
   *   unassociated, non-stopped transceiver of the same kind that
   *   `addTrack()` created (or one a rollback promoted to that, JSEP 4.1.8.2),
   *   and only when the m-section is `sendrecv` or `recvonly`. A transceiver
   *   created by `addTransceiver()` (with or without a track, also after
   *   `replaceTrack()` or a later `addTrack()` reusing it) is never paired:
   *   the offer gets a new transceiver, and the local one keeps its direction
   *   and `mid === null` until a local offer negotiates it. Use it for the
   *   perfect negotiation pattern and for code written for browsers.
   */
  transceiverPairing: TransceiverPairing;
  /**
   * Where a PLI / FIR goes when no route has its target SSRC (see
   * {@link CompatibilityOptionValues} and {@link KeyFrameRequestRouting}).
   * `setConfiguration()` may change it.
   * - `"fallback"` (default): the sender whose RTX SSRC it is, else the only video sender.
   * - `"standard"`: not delivered, as RFC 4585 / RFC 5104 define the target.
   *
   * Also accepts the names up to v0.27.0: `"compatible"` (= `"fallback"`) and
   * `"strict"` (= `"standard"`).
   */
  keyFrameRequestRouting: KeyFrameRequestRouting;
  /**
   * How strictly the DTLS 1.2 handshake validates the peer's messages (see
   * {@link CompatibilityOptionValues}). Cannot be changed after construction.
   * - `"lenient"` (default): a malformed `supported_versions` is ignored and
   *   DTLS 1.2 negotiated, duplicate extensions are accepted and `use_srtp`
   *   is read without length checks, as before the strict checks.
   * - `"standard"`: RFC-strict; these fail the handshake (a malformed
   *   `supported_versions` with a `protocol_version` alert).
   *
   * A `supported_versions` without an overlapping version fails either way,
   * and DTLS 1.3 always validates strictly.
   */
  dtlsHandshakeValidation: DtlsHandshakeValidation;
  /**
   * Which m-lines of a BUNDLE group carry the local ICE candidates.
   * Cannot be changed after construction. See {@link BundleCandidates}.
   * - `"legacy"` (default): every m-line repeats its transport's candidates and
   *   `a=end-of-candidates` (werift's earlier output).
   * - `"compatible"`: as Chrome writes them, only the BUNDLE tag m-line carries
   *   them, so renegotiation with more m-lines no longer repeats the candidate list.
   */
  bundleCandidates: BundleCandidates;
  /**
   * Sets every compatibility option (`certificateScope`, `mLineReuse`,
   * `transceiverPairing`, `keyFrameRequestRouting`,
   * `dtlsHandshakeValidation`, `dataChannelBinaryType`,
   * `iceGatheringCompletion`, see
   * {@link CompatibilityOptionValues}) to the specification / browser behavior
   * at once. Cannot be changed after construction.
   * - `undefined` (default): each option keeps its own default.
   * - `"standard"`: every compatibility option not given in the same
   *   configuration is `"standard"`.
   *
   * An option given explicitly always takes precedence over `compatibility`:
   * a value given in the same configuration (an old name included) is kept,
   * and `setConfiguration()` treats the options as if `compatibility` were
   * not set (`keyFrameRequestRouting`, `dataChannelBinaryType` and
   * `iceGatheringCompletion` may change, the others cannot). An
   * option given as `undefined` counts as not given.
   *
   * ```ts
   * new RTCPeerConnection({ compatibility: "standard" });
   * // certificateScope, mLineReuse, transceiverPairing,
   * // keyFrameRequestRouting, dtlsHandshakeValidation,
   * // dataChannelBinaryType and iceGatheringCompletion are all "standard"
   * new RTCPeerConnection({ compatibility: "standard", certificateScope: "process" });
   * // certificateScope is "process", the others are "standard"
   * ```
   *
   * It does not change `iceServers` / `iceUseDefaultStunServer`, which are not
   * compatibility options.
   * @see tests/datachannel/binaryType.test.ts "compatibility: standard makes data channels deliver ArrayBuffer unless dataChannelBinaryType is given"
   */
  compatibility: CompatibilityPreset | undefined;
}

/** See {@link PeerConfig.iceGatheringCompletion}. */
export type IceGatheringCompletion =
  CompatibilityOptionValue<"iceGatheringCompletion">;
export const IceGatheringCompletionModes: readonly IceGatheringCompletion[] =
  CompatibilityOptionValues.iceGatheringCompletion;

/** Which default DTLS certificate is used. See {@link PeerConfig.certificateScope}. */
export type CertificateScope = CompatibilityOptionValue<"certificateScope">;
export const CertificateScopeModes: readonly CertificateScope[] =
  CompatibilityOptionValues.certificateScope;

/** How local SDP marks inactive / stopped m-lines. See {@link PeerConfig.mLineReuse}. */
export const MLineReuseModes: readonly MLineReuse[] =
  CompatibilityOptionValues.mLineReuse;

/** How a remote offer pairs m-sections with local transceivers. See {@link PeerConfig.transceiverPairing}. */
export type TransceiverPairing = CompatibilityOptionValue<"transceiverPairing">;
export const TransceiverPairingModes: readonly TransceiverPairing[] =
  CompatibilityOptionValues.transceiverPairing;

/** How strictly the DTLS 1.2 handshake validates the peer. See {@link PeerConfig.dtlsHandshakeValidation}. */
export type DtlsHandshakeValidation =
  CompatibilityOptionValue<"dtlsHandshakeValidation">;
export const DtlsHandshakeValidationModes: readonly DtlsHandshakeValidation[] =
  CompatibilityOptionValues.dtlsHandshakeValidation;

/** The initial `binaryType` of new data channels. See {@link PeerConfig.dataChannelBinaryType}. */
export type DataChannelBinaryTypeOption =
  CompatibilityOptionValue<"dataChannelBinaryType">;
export const DataChannelBinaryTypeModes: readonly DataChannelBinaryTypeOption[] =
  CompatibilityOptionValues.dataChannelBinaryType;

/**
 * @internal
 * The `binaryType` a {@link PeerConfig.dataChannelBinaryType} gives a new
 * channel: `"standard"` is the W3C default `"arraybuffer"`.
 */
export function resolveDataChannelBinaryType(
  option: DataChannelBinaryTypeOption,
): RTCDataChannelBinaryType {
  return option === "standard" ? "arraybuffer" : option;
}

/** The compatibility options `setConfiguration()` may change. */
const CHANGEABLE_COMPATIBILITY_OPTIONS: readonly CompatibilityOption[] = [
  // the router uses the new value from the next request
  "keyFrameRequestRouting",
  // channels created afterwards take the new value
  "dataChannelBinaryType",
  // テスト: tests/transport/iceGatheringCompletion.test.ts "a change applies from the next setLocalDescription()"
  "iceGatheringCompletion",
];

/** The values of {@link PeerConfig.compatibility}. */
export type CompatibilityPreset = "standard";
export const CompatibilityPresets: readonly CompatibilityPreset[] = [
  "standard",
];

const COMPATIBILITY_OPTIONS = Object.keys(
  CompatibilityOptionValues,
) as CompatibilityOption[];

/**
 * The values the compatibility options used up to v0.27.0 that are not
 * values any more, and the value each one is read as. They are accepted on
 * input only: `getConfiguration()` returns the current name.
 */
export const DeprecatedCompatibilityValues = {
  certificateScope: { peerConnection: "standard" },
  mLineReuse: { compatible: "standard" },
  keyFrameRequestRouting: { compatible: "fallback", strict: "standard" },
} as const satisfies {
  [K in CompatibilityOption]?: Readonly<
    Record<string, CompatibilityOptionValue<K>>
  >;
};

/** @deprecated Use `"standard"` (`"peerConnection"`). */
export type DeprecatedCertificateScope =
  keyof (typeof DeprecatedCompatibilityValues)["certificateScope"];
/** @deprecated Use `"standard"` (`"compatible"`). */
export type DeprecatedMLineReuse =
  keyof (typeof DeprecatedCompatibilityValues)["mLineReuse"];
/** @deprecated Use `"fallback"` (`"compatible"`) or `"standard"` (`"strict"`). */
export type DeprecatedKeyFrameRequestRouting =
  keyof (typeof DeprecatedCompatibilityValues)["keyFrameRequestRouting"];

const MessageIntegrityModes: readonly MessageIntegrityMode[] = [
  "sha1",
  "sha256",
  "both",
];

export const findCodecByMimeType = (
  codecs: RTCRtpCodecParameters[],
  target: RTCRtpCodecParameters,
) =>
  codecs.find(
    (localCodec) =>
      normalizeCodecMimeType(localCodec.mimeType) ===
      normalizeCodecMimeType(target.mimeType),
  )
    ? target
    : undefined;

// Test: tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts "96 + i が 127 を超える codec は 96〜127 の空き、次に 35〜63 の空きを順に使う"
const DYNAMIC_PAYLOAD_TYPE_RANGES = [
  [96, 127],
  [35, 63],
] as const;

function sameRtpmap(a: RTCRtpCodecParameters, b: RTCRtpCodecParameters) {
  return (
    normalizeCodecMimeType(a.mimeType) === normalizeCodecMimeType(b.mimeType) &&
    a.clockRate === b.clockRate &&
    (a.channels ?? 1) === (b.channels ?? 1) &&
    (a.parameters ?? "") === (b.parameters ?? "")
  );
}

/**
 * Give every configured codec without a payload type one that werift's own
 * SDP parser accepts.
 * @see tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts "PT を明示しない codec が 33 個以上でも offer / answer が通り、PT は 0〜127 で重複しない"
 * @see tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts "audio RED が 2 つあっても PT が重複せず、それぞれ直後の codec を冗長化先にする"
 * @see tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts "明示した PT と重なる自動割り当ては空いている PT に移る"
 * @see tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts "PT を明示しない codec は 61 個まで構成でき、62 個目で RangeError になる"
 * @see tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts "明示した PT が 0〜63 / 96〜127 の整数でなければ RangeError、同じ kind の別 codec と重なれば TypeError"
 * @see tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts "同じ kind で同じ codec に同じ PT を明示しても構成できる"
 */
function assignDynamicPayloadTypes(config: PeerConfig) {
  const audio = config.codecs.audio || [];
  const video = config.codecs.video || [];
  const all = [...audio, ...video];
  const isAudio = (index: number) => index < audio.length;

  const usedByKind = [
    new Map<number, RTCRtpCodecParameters>(),
    new Map<number, RTCRtpCodecParameters>(),
  ];
  const assigned = new Set<number>();
  const configured = new Set<RTCRtpCodecParameters>();
  all.forEach((codec, index) => {
    if (codec.payloadType == undefined) return;
    const payloadType = codec.payloadType;
    if (
      !Number.isInteger(payloadType) ||
      payloadType < 0 ||
      payloadType > 127 ||
      (payloadType >= 64 && payloadType <= 95)
    ) {
      throw new RangeError(
        `codec ${codec.mimeType} payloadType ${payloadType} must be an integer in 0-63 or 96-127 (64-95 collide with RTCP under rtcp-mux, RFC 5761)`,
      );
    }
    const used = usedByKind[isAudio(index) ? 0 : 1];
    const owner = used.get(payloadType);
    if (owner && !sameRtpmap(owner, codec)) {
      throw createWebRtcTypeError(
        `payloadType ${payloadType} is configured for both ${owner.mimeType} and ${codec.mimeType}`,
      );
    }
    used.set(payloadType, codec);
    configured.add(codec);
  });

  const isFree = (payloadType: number, index: number) =>
    payloadType >= 0 &&
    payloadType <= 127 &&
    !assigned.has(payloadType) &&
    !usedByKind[isAudio(index) ? 0 : 1].has(payloadType);
  const take = (preferred: number, index: number) => {
    let payloadType: number | undefined;
    if (isFree(preferred, index)) {
      payloadType = preferred;
    } else {
      search: for (const [from, to] of DYNAMIC_PAYLOAD_TYPE_RANGES) {
        for (let candidate = from; candidate <= to; candidate++) {
          if (isFree(candidate, index)) {
            payloadType = candidate;
            break search;
          }
        }
      }
    }
    if (payloadType == undefined) {
      throw new RangeError(
        `No free RTP payload type for codec ${all[index].mimeType}: at most ${DYNAMIC_PAYLOAD_TYPE_RANGES.reduce((sum, [from, to]) => sum + to - from + 1, 0)} codecs can be configured without a payloadType`,
      );
    }
    assigned.add(payloadType);
    return payloadType;
  };
  const isAudioRed = (codec: RTCRtpCodecParameters) =>
    codec.name.toLowerCase() === "red" && codec.contentType === "audio";

  all.forEach((codec, index) => {
    if (configured.has(codec)) return;
    codec.payloadType = take(isAudioRed(codec) ? 63 : 96 + index, index);
  });
  all.forEach((codec, index) => {
    if (configured.has(codec)) return;
    if (codec.name.toLowerCase() === "rtx") {
      const primary = all[index - 1]?.payloadType ?? 96 + index - 1;
      codec.parameters = `apt=${primary}`;
    } else if (isAudioRed(codec)) {
      const redundant = all[index + 1]?.payloadType ?? 96 + index + 1;
      codec.parameters = `${redundant}/${redundant}`;
    }
  });
}

export type RTCIceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

export type RTCBundlePolicy = "balanced" | "max-compat" | "max-bundle";
export type RTCRtcpMuxPolicy = "require";

export interface RTCSctpConfiguration {
  /** SCTP outbound packet MTU used for DATA chunk fragmentation. Defaults to 1191. */
  mtu?: number;
}

export interface RTCConfiguration {
  iceServers?: RTCIceServer[];
  iceTransportPolicy?: PeerConfig["iceTransportPolicy"];
  bundlePolicy?: RTCBundlePolicy;
  rtcpMuxPolicy?: RTCRtcpMuxPolicy;
  iceCandidatePoolSize?: number;
  certificates?: RTCCertificate[];
}

type RTCPeerConnectionRTCConfiguration = Omit<
  RTCConfiguration,
  "bundlePolicy"
> & {
  bundlePolicy?: PeerConfig["bundlePolicy"] | RTCBundlePolicy;
};

export type RTCPeerConnectionConfig = Partial<
  Omit<
    PeerConfig,
    | "bundlePolicy"
    | "rtcpMuxPolicy"
    | "iceCandidatePoolSize"
    | "certificates"
    | "sctp"
    | "certificateScope"
    | "mLineReuse"
    | "keyFrameRequestRouting"
  >
> &
  RTCPeerConnectionRTCConfiguration & {
    sctp?: RTCSctpConfiguration;
    /** See {@link PeerConfig.certificateScope}. */
    certificateScope?: CertificateScope | DeprecatedCertificateScope;
    /** See {@link PeerConfig.mLineReuse}. */
    mLineReuse?: MLineReuse | DeprecatedMLineReuse;
    /** See {@link PeerConfig.keyFrameRequestRouting}. */
    keyFrameRequestRouting?:
      | KeyFrameRequestRouting
      | DeprecatedKeyFrameRequestRouting;
  };

export function peerConfigHasDtls13(config: PeerConfig): boolean {
  const versions = config.dtls.protocolVersions;
  if (!versions || versions.length === 0) {
    return false;
  }
  return versions.some((version) => version === "1.3");
}

export function generateDefaultPeerConfig(): Required<PeerConfig> {
  return {
    codecs: defaultCodecs(),
    headerExtensions: {
      audio: [],
      video: [],
    },
    iceTransportPolicy: "all",
    iceLite: false,
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    iceUseDefaultStunServer: true,
    icePortRange: undefined,
    iceWildcardStunSocket: "auto",
    iceUdpRecvBufferSize: undefined,
    iceUdpSendBufferSize: undefined,
    iceInterfaceAddresses: undefined,
    iceAdditionalHostAddresses: undefined,
    iceUseIpv4: true,
    iceUseIpv6: true,
    iceUseTcp: false,
    iceTcpPassive: true,
    iceStunGatherTimeout: undefined,
    iceTurnConnectTimeout: undefined,
    iceTurnTcpFallbackDelayMs: undefined,
    iceGatheringCompletion: "blocking",
    iceIncomingCheckTimeout: undefined,
    iceConnectivityCheckTiming: undefined,
    iceNominationDelayMs: undefined,
    iceNomination: undefined,
    iceRenomination: false,
    iceFailover: undefined,
    turnTransport: undefined,
    turnTlsOptions: undefined,
    turnUdpFamily: undefined,
    iceFilterStunResponse: undefined,
    iceFilterCandidatePair: undefined,
    iceMessageIntegrity: undefined,
    iceOptionIce2: false,
    icePasswordPrefix: undefined,
    iceUseLinkLocalAddress: undefined,
    dtls: {},
    sped: false,
    warp: {
      allowEarlyServerData: false,
      earlyMediaPolicy: "drop",
      sendBeforeNomination: false,
    },
    bundlePolicy: "max-compat",
    rtcpMuxPolicy: "require",
    iceCandidatePoolSize: 0,
    certificates: [],
    certificateScope: "standard",
    debug: {},
    midSuffix: false,
    forceTurnTCP: false,
    maxMessageSize: DEFAULT_MAX_MESSAGE_SIZE,
    dataChannelBinaryType: "nodebuffer",
    filterProbePaddingOnReceiveRtp: false,
    deliverUnknownPayloadRtp: false,
    bandwidthEstimator: "lightweight",
    sctp: { mtu: DEFAULT_SCTP_MTU },
    pendingRtp: false,
    retransmissionHistory: {},
    retransmissionBudget: {},
    sendQueue: {},
    rtpHeaderExtensionMode: "standard",
    mLineReuse: "standard",
    transceiverPairing: "byKind",
    keyFrameRequestRouting: "fallback",
    dtlsHandshakeValidation: "lenient",
    bundleCandidates: "legacy",
    compatibility: undefined,
  };
}
export const defaultPeerConfig: PeerConfig = generateDefaultPeerConfig();

function normalizePeerConfiguration(
  config: RTCPeerConnectionConfig,
): Partial<PeerConfig> & { sctp?: RTCSctpConfiguration } {
  const input = Object(config ?? {}) as RTCPeerConnectionConfig;
  const normalizedConfig = { ...input } as Partial<PeerConfig> & {
    sctp?: RTCSctpConfiguration;
  };

  if (input.sctp !== undefined) {
    normalizedConfig.sctp = { ...input.sctp } as PeerConfig["sctp"];
  }

  if ("retransmissionHistory" in input) {
    // Own a copy: later mutation of the caller's object must not reach new senders.
    normalizedConfig.retransmissionHistory =
      input.retransmissionHistory == undefined
        ? {}
        : { ...input.retransmissionHistory };
  }

  if ("sendQueue" in input) {
    normalizedConfig.sendQueue =
      input.sendQueue == undefined ? {} : { ...input.sendQueue };
  }

  if ("retransmissionBudget" in input) {
    normalizedConfig.retransmissionBudget =
      input.retransmissionBudget == undefined
        ? {}
        : { ...input.retransmissionBudget };
  }

  if (input.bundlePolicy === "balanced") {
    normalizedConfig.bundlePolicy = "max-compat";
  }

  for (const option of COMPATIBILITY_OPTIONS) {
    const value: unknown = input[option];
    if (option in DeprecatedCompatibilityValues && typeof value === "string") {
      const aliases: Readonly<Record<string, string>> =
        DeprecatedCompatibilityValues[
          option as keyof typeof DeprecatedCompatibilityValues
        ];
      if (Object.hasOwn(aliases, value)) {
        (normalizedConfig as Record<string, unknown>)[option] = aliases[value];
      }
    }
  }

  if ("certificates" in input) {
    if (input.certificates === undefined) {
      normalizedConfig.certificates = undefined;
    } else if (
      !Array.isArray(input.certificates) ||
      input.certificates.some((certificate) => certificate == null)
    ) {
      throw createWebRtcTypeError(
        "certificates must be an array of RTCCertificate",
      );
    } else {
      normalizedConfig.certificates = [...input.certificates];
    }
  }

  if ("iceCandidatePoolSize" in input) {
    normalizedConfig.iceCandidatePoolSize = coerceUnsignedShort(
      input.iceCandidatePoolSize,
      "iceCandidatePoolSize",
    );
  }

  if ("iceConnectivityCheckTiming" in input) {
    normalizedConfig.iceConnectivityCheckTiming =
      input.iceConnectivityCheckTiming == undefined
        ? undefined
        : { ...input.iceConnectivityCheckTiming };
  }

  if ("sped" in input) {
    normalizedConfig.sped = input.sped === true;
  }

  if ("warp" in input) {
    if (
      input.warp?.earlyMediaPolicy !== undefined &&
      input.warp.earlyMediaPolicy !== "drop" &&
      input.warp.earlyMediaPolicy !== "buffer"
    ) {
      throw createWebRtcTypeError(
        'warp.earlyMediaPolicy must be "drop" or "buffer"',
      );
    }
    normalizedConfig.warp = input.warp ? { ...input.warp } : {};
  }

  return normalizedConfig;
}

function dtlsProtocolVersionsKey(versions: readonly DtlsVersion[] | undefined) {
  return (versions ?? []).join(",");
}

function coerceUnsignedShort(value: unknown, name: string) {
  const coerced = Number(value);
  if (
    !Number.isFinite(coerced) ||
    !Number.isInteger(coerced) ||
    coerced < 0 ||
    coerced > 65535
  ) {
    throw createWebRtcTypeError(`${name} must be an unsigned short`);
  }
  return coerced;
}

function hasSameCertificates(left: RTCCertificate[], right: RTCCertificate[]) {
  return (
    left.length === right.length &&
    left.every((certificate, index) => certificate === right[index])
  );
}

export function clonePeerConfiguration(config: PeerConfig) {
  return {
    ...config,
    codecs: {
      audio: config.codecs.audio ? [...config.codecs.audio] : undefined,
      video: config.codecs.video ? [...config.codecs.video] : undefined,
    },
    headerExtensions: {
      audio: config.headerExtensions.audio
        ? [...config.headerExtensions.audio]
        : undefined,
      video: config.headerExtensions.video
        ? [...config.headerExtensions.video]
        : undefined,
    },
    iceServers: config.iceServers.map((server) => ({
      ...server,
      urls: Array.isArray(server.urls) ? [...server.urls] : server.urls,
    })),
    icePortRange: config.icePortRange
      ? ([...config.icePortRange] as [number, number])
      : undefined,
    iceAdditionalHostAddresses: config.iceAdditionalHostAddresses
      ? [...config.iceAdditionalHostAddresses]
      : undefined,
    iceConnectivityCheckTiming: config.iceConnectivityCheckTiming
      ? { ...config.iceConnectivityCheckTiming }
      : undefined,
    dtls: {
      ...config.dtls,
      protocolVersions: config.dtls.protocolVersions
        ? [...config.dtls.protocolVersions]
        : undefined,
      helloRetryRequest: config.dtls.helloRetryRequest,
      cipherSuites: config.dtls.cipherSuites
        ? [...config.dtls.cipherSuites]
        : undefined,
    },
    warp: config.warp ? { ...config.warp } : undefined,
    certificates: [...config.certificates],
    debug: { ...config.debug },
    sctp: { ...config.sctp },
    pendingRtp:
      typeof config.pendingRtp === "object" && config.pendingRtp != undefined
        ? { ...config.pendingRtp }
        : config.pendingRtp,
    retransmissionHistory: { ...config.retransmissionHistory },
    retransmissionBudget: { ...config.retransmissionBudget },
    sendQueue: { ...config.sendQueue },
  };
}

/**
 * Highest header extension ID: the two-byte form's 8-bit ID (RFC 8285 §4.3,
 * §5). IDs above 14 are sent in that form (see `selectSendExtensionProfile`).
 */
const MAX_HEADER_EXTENSION_ID = HeaderExtensionLimits.twoByteMaxId;

const HEADER_EXTENSION_KINDS = ["audio", "video"] as const;

/**
 * Give the configured RTP header extensions their IDs. Returns clones: the
 * caller's `RTCRtpHeaderExtensionParameters` objects and the extensions of
 * `previous` (which transceivers may already reference) are never modified.
 *
 * - An explicit `id` is kept. It must be an integer in 1-255 (RFC 8285 §5:
 *   1-14 travel in the one-byte form, 15-255 in the two-byte form; 0 is
 *   padding), and two different URIs must not share it, in the same kind or across audio and video (RFC 8285 §6 /
 *   RFC 8843 §9.1: in a BUNDLE group an ID identifies one URI). Otherwise a
 *   `TypeError` is thrown and nothing is assigned.
 * - The same URI with different explicit IDs per kind is accepted as given.
 * - An extension without `id` takes, in this order: the explicit ID of the
 *   same URI (same kind first, then the other kind); the ID `previous` gave
 *   that URI (same kind first), so `setConfiguration` does not renumber a URI
 *   it keeps; the smallest ID no other URI uses, assigned audio first, then
 *   video. So one URI gets one ID in both kinds, as Chrome does. More than
 *   14 URIs get IDs above 14 (sent in the two-byte form); a URI that would
 *   need an ID above 255 is a `TypeError`.
 * - Every ID of `previous` stays reserved for its URI, also when the input
 *   drops that URI: transceivers created earlier keep using it in the BUNDLE
 *   group. Only an explicit ID of the input may take it over.
 *
 * @see tests/issue/googleMeetInterop.test.ts "明示した extension ID は offer の extmap にそのまま出る"
 * @see tests/issue/googleMeetInterop.test.ts "ID を明示しない同じ URI は audio と video で同じ ID になり、別の URI は別の ID になる"
 * @see tests/issue/googleMeetInterop.test.ts "異なる URI が同じ ID を明示した構成と 1〜255 の整数でない ID は TypeError になり、config は変わらない ($name)"
 * @see tests/issue/googleMeetInterop.test.ts "利用者が渡した extension オブジェクトの id は変更されない"
 * @see tests/issue/googleMeetInterop.test.ts "接続後の setConfiguration は extension ID を変えず、RTP の extension は引き続き解釈される"
 * @see tests/issue/googleMeetInterop.test.ts "setConfiguration で外した URI の ID は、新しく足した URI に振られない"
 * @see tests/issue/googleMeetInterop.test.ts "kind ごとに別の ID を明示した URI は、ID を外して setConfiguration しても kind ごとの ID を保つ"
 * @see tests/issue/googleMeetInterop.test.ts "ID を明示しない URI が 14 個を超えると 15 以上の ID が振られ、255 を超えると TypeError になる"
 */
function assignHeaderExtensionIds(
  input: Partial<Record<"audio" | "video", RTCRtpHeaderExtensionParameters[]>>,
  previous: PeerConfig["headerExtensions"],
): PeerConfig["headerExtensions"] {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw createWebRtcTypeError(
      "headerExtensions must be an object with audio / video arrays",
    );
  }
  const result: PeerConfig["headerExtensions"] = {};
  for (const kind of HEADER_EXTENSION_KINDS) {
    const extensions = input[kind];
    if (extensions == undefined) continue;
    if (!Array.isArray(extensions)) {
      throw createWebRtcTypeError(`headerExtensions.${kind} must be an array`);
    }
    result[kind] = extensions.map((extension) => {
      if (typeof extension?.uri !== "string") {
        throw createWebRtcTypeError(
          `headerExtensions.${kind} entries must have a uri`,
        );
      }
      return new RTCRtpHeaderExtensionParameters({ ...extension });
    });
  }

  const hasId = (extension: RTCRtpHeaderExtensionParameters) =>
    extension.id != undefined;

  // ID -> the URI that uses it, from explicit IDs first.
  const owners = new Map<number, { uri: string; kind: string }>();
  // kind -> URI -> first explicit ID of that URI in the kind.
  const explicitByKind = new Map<string, Map<string, number>>();
  for (const kind of HEADER_EXTENSION_KINDS) {
    const explicit = new Map<string, number>();
    explicitByKind.set(kind, explicit);
    for (const extension of result[kind] ?? []) {
      if (!hasId(extension)) continue;
      const { id, uri } = extension;
      if (!Number.isInteger(id) || id < 1 || id > MAX_HEADER_EXTENSION_ID) {
        throw createWebRtcTypeError(
          `headerExtensions: id ${id} of "${uri}" (${kind}) must be an integer in 1-${MAX_HEADER_EXTENSION_ID}: RFC 8285 sends 1-14 in the one-byte header form and 15-255 in the two-byte form, and reserves 0 for padding`,
        );
      }
      const owner = owners.get(id);
      if (owner && owner.uri !== uri) {
        throw createWebRtcTypeError(
          `headerExtensions: id ${id} is used by both "${owner.uri}" (${owner.kind}) and "${uri}" (${kind})`,
        );
      }
      owners.set(id, { uri, kind });
      if (!explicit.has(uri)) explicit.set(uri, id);
    }
  }

  // Every ID `previous` gave stays reserved for its URI, also for a URI this
  // input drops: transceivers created earlier keep that mapping and share the
  // BUNDLE group, so a new URI must not take the ID. An explicit ID of this
  // input wins over the reservation.
  // kind -> URI -> ID `previous` gave that URI in the kind.
  const previousByKind = new Map<string, Map<string, number>>();
  for (const kind of HEADER_EXTENSION_KINDS) {
    const ids = new Map<string, number>();
    previousByKind.set(kind, ids);
    for (const extension of previous[kind] ?? []) {
      if (!hasId(extension)) continue;
      if (!ids.has(extension.uri)) ids.set(extension.uri, extension.id);
      if (!owners.has(extension.id)) {
        owners.set(extension.id, { uri: extension.uri, kind });
      }
    }
  }

  const otherKind = (kind: "audio" | "video") =>
    kind === "audio" ? "video" : "audio";
  const explicitIdOf = (kind: "audio" | "video", uri: string) =>
    explicitByKind.get(kind)!.get(uri) ??
    explicitByKind.get(otherKind(kind))!.get(uri);
  const isFreeFor = (id: number, uri: string) => {
    const owner = owners.get(id);
    return owner === undefined || owner.uri === uri;
  };
  // The previous ID of the URI, same kind first, unless an explicit ID of
  // another URI took it.
  const previousIdOf = (kind: "audio" | "video", uri: string) =>
    [kind, otherKind(kind)]
      .map((k) => previousByKind.get(k)!.get(uri))
      .find((id) => id !== undefined && isFreeFor(id, uri));

  // URI -> new ID, shared by both kinds, for a URI with neither an explicit
  // nor a previous ID: the smallest ID no other URI uses or reserves.
  const newIdOf = new Map<string, number>();
  const assigned = (kind: "audio" | "video", uri: string) =>
    explicitIdOf(kind, uri) ?? previousIdOf(kind, uri) ?? newIdOf.get(uri);
  for (const kind of HEADER_EXTENSION_KINDS) {
    for (const extension of result[kind] ?? []) {
      if (hasId(extension) || assigned(kind, extension.uri) !== undefined) {
        continue;
      }
      const { uri } = extension;
      let id = 1;
      while (!isFreeFor(id, uri)) id++;
      if (id > MAX_HEADER_EXTENSION_ID) {
        throw createWebRtcTypeError(
          `headerExtensions: no free id in 1-${MAX_HEADER_EXTENSION_ID} for "${uri}" (${kind})`,
        );
      }
      newIdOf.set(uri, id);
      owners.set(id, { uri, kind });
    }
  }
  for (const kind of HEADER_EXTENSION_KINDS) {
    for (const extension of result[kind] ?? []) {
      if (hasId(extension)) continue;
      extension.id = assigned(kind, extension.uri)!;
    }
  }
  return result;
}

const CLEARABLE_TURN_KEYS = [
  "turnTransport",
  "turnTlsOptions",
  "turnUdpFamily",
] as const;

/**
 * `setConfiguration`: validate `input` against the current `config`, then
 * merge it in place. Returns the normalized input; side effects on live
 * transports (SCTP limits, ICE servers) stay with the caller.
 */
export function mergePeerConfiguration(
  config: PeerConfig,
  input: RTCPeerConnectionConfig,
  {
    isReconfiguration,
    hasLocalDescription,
    hasSctpTransport,
    dtlsTransportCreated,
    hasPendingDescription,
  }: {
    isReconfiguration: boolean;
    hasLocalDescription: boolean;
    hasSctpTransport: boolean;
    dtlsTransportCreated: boolean;
    /** An offer without m-lines can be pending before any DTLS transport exists. */
    hasPendingDescription: boolean;
  },
) {
  const normalizedConfig = normalizePeerConfiguration(input);
  if (normalizedConfig.warp !== undefined) {
    normalizedConfig.warp = { ...config.warp, ...normalizedConfig.warp };
  }

  if (
    normalizedConfig.rtcpMuxPolicy &&
    normalizedConfig.rtcpMuxPolicy !== "require"
  ) {
    throw new Error("rtcpMuxPolicy must be require");
  }

  if (
    normalizedConfig.iceCandidatePoolSize !== undefined &&
    (!Number.isInteger(normalizedConfig.iceCandidatePoolSize) ||
      normalizedConfig.iceCandidatePoolSize < 0)
  ) {
    throw new Error("iceCandidatePoolSize must be a non-negative integer");
  }

  validateUdpBufferSizes({
    iceUdpRecvBufferSize: normalizedConfig.iceUdpRecvBufferSize,
    iceUdpSendBufferSize: normalizedConfig.iceUdpSendBufferSize,
  });

  if (
    isReconfiguration &&
    normalizedConfig.bundlePolicy !== undefined &&
    normalizedConfig.bundlePolicy !== config.bundlePolicy
  ) {
    throw new Error("bundlePolicy cannot be changed");
  }

  if (
    normalizedConfig.compatibility !== undefined &&
    !CompatibilityPresets.includes(normalizedConfig.compatibility)
  ) {
    throw createWebRtcTypeError(
      `compatibility must be one of ${CompatibilityPresets.join(", ")}`,
    );
  }
  if (isReconfiguration) {
    if (
      normalizedConfig.compatibility !== undefined &&
      normalizedConfig.compatibility !== config.compatibility
    ) {
      throw createWebRtcDomException(
        "InvalidModificationError",
        "compatibility cannot be changed",
      );
    }
  } else if (normalizedConfig.compatibility === "standard") {
    // 構築時だけ、明示されていない互換性オプションを standard にする。
    // 明示された値は常に compatibility より優先する (PeerConfig.compatibility)
    for (const option of COMPATIBILITY_OPTIONS) {
      if (normalizedConfig[option] === undefined) {
        (normalizedConfig as Record<string, unknown>)[option] = "standard";
      }
    }
  }

  for (const option of COMPATIBILITY_OPTIONS) {
    const value = normalizedConfig[option];
    if (value === undefined) continue;
    const values: readonly string[] = CompatibilityOptionValues[option];
    if (!values.includes(value)) {
      throw createWebRtcTypeError(
        `${option} must be one of ${values.join(", ")}`,
      );
    }
    if (
      isReconfiguration &&
      !CHANGEABLE_COMPATIBILITY_OPTIONS.includes(option) &&
      value !== config[option]
    ) {
      throw createWebRtcDomException(
        "InvalidModificationError",
        `${option} cannot be changed`,
      );
    }
  }

  if (normalizedConfig.rtpHeaderExtensionMode !== undefined) {
    assertRtpHeaderExtensionMode(normalizedConfig.rtpHeaderExtensionMode);
  }

  if (
    normalizedConfig.bundleCandidates !== undefined &&
    !BundleCandidatesModes.includes(normalizedConfig.bundleCandidates)
  ) {
    throw createWebRtcTypeError(
      `bundleCandidates must be one of ${BundleCandidatesModes.join(", ")}`,
    );
  }

  if (
    isReconfiguration &&
    normalizedConfig.bundleCandidates !== undefined &&
    normalizedConfig.bundleCandidates !== config.bundleCandidates
  ) {
    throw createWebRtcDomException(
      "InvalidModificationError",
      "bundleCandidates cannot be changed",
    );
  }

  if (
    normalizedConfig.iceMessageIntegrity !== undefined &&
    !MessageIntegrityModes.includes(normalizedConfig.iceMessageIntegrity)
  ) {
    throw createWebRtcTypeError(
      `iceMessageIntegrity must be one of ${MessageIntegrityModes.join(", ")}`,
    );
  }

  if (
    isReconfiguration &&
    normalizedConfig.iceOptionIce2 !== undefined &&
    normalizedConfig.iceOptionIce2 !== config.iceOptionIce2
  ) {
    throw createWebRtcDomException(
      "InvalidModificationError",
      "iceOptionIce2 cannot be changed",
    );
  }

  if (
    isReconfiguration &&
    normalizedConfig.rtcpMuxPolicy !== undefined &&
    normalizedConfig.rtcpMuxPolicy !== config.rtcpMuxPolicy
  ) {
    throw new Error("rtcpMuxPolicy cannot be changed");
  }

  if (
    isReconfiguration &&
    normalizedConfig.certificates !== undefined &&
    !hasSameCertificates(normalizedConfig.certificates, config.certificates)
  ) {
    throw new Error("certificates cannot be changed");
  }

  if (
    isReconfiguration &&
    normalizedConfig.iceCandidatePoolSize !== undefined &&
    hasLocalDescription &&
    normalizedConfig.iceCandidatePoolSize !== config.iceCandidatePoolSize
  ) {
    throw new Error(
      "iceCandidatePoolSize cannot be changed after setLocalDescription",
    );
  }

  if ((normalizedConfig.iceCandidatePoolSize ?? 0) > 0) {
    throw new Error("iceCandidatePoolSize > 0 is not supported");
  }

  // deepMerge skips undefined source values. Nested dtls must use the same
  // contract so `{ protocolVersions: undefined }` cannot drop DTLS 1.3.
  const nextDtls = { ...config.dtls };
  // Test: tests/integrate/dtlsEarlyAppDataLimits.test.ts "an invalid %s (%s) throws from the constructor and setConfiguration"
  const requestedDtls = normalizedConfig.dtls as
    | Record<string, unknown>
    | undefined;
  // Test: tests/integrate/dtlsEarlyAppDataLimits.test.ts "a dtls value that is not an object (%s) throws a configuration TypeError"
  // Test: tests/integrate/dtlsEarlyAppDataLimits.test.ts "dtls: null counts as omitted"
  if (
    requestedDtls !== undefined &&
    requestedDtls !== null &&
    (typeof requestedDtls !== "object" || Array.isArray(requestedDtls))
  ) {
    throw createWebRtcTypeError("dtls must be an object");
  }
  if (requestedDtls) {
    if (
      "maxEarlyAppDataRecords" in requestedDtls &&
      requestedDtls.maxEarlyAppDataRecords !== undefined
    ) {
      resolveMaxEarlyAppDataRecords(
        requestedDtls.maxEarlyAppDataRecords as number,
      );
    }
    if (
      "maxEarlyAppDataBytes" in requestedDtls &&
      requestedDtls.maxEarlyAppDataBytes !== undefined
    ) {
      resolveMaxEarlyAppDataBytes(requestedDtls.maxEarlyAppDataBytes as number);
    }
    // Test: tests/integrate/dtlsHybridKeyExchange.test.ts "an invalid keyExchange (%s) throws a configuration TypeError"
    if (
      requestedDtls.keyExchange !== undefined &&
      !DtlsKeyExchangeModes.includes(
        requestedDtls.keyExchange as DtlsKeyExchange,
      )
    ) {
      throw createWebRtcTypeError(
        `dtls.keyExchange must be one of ${DtlsKeyExchangeModes.join(", ")}`,
      );
    }
    if (
      requestedDtls.experimentalPeerAuthentication !== undefined &&
      !DtlsPeerAuthenticationModes.includes(
        requestedDtls.experimentalPeerAuthentication as DtlsPeerAuthentication,
      )
    ) {
      throw createWebRtcTypeError(
        `dtls.experimentalPeerAuthentication must be one of ${DtlsPeerAuthenticationModes.join(", ")}`,
      );
    }
    // Test: tests/integrate/dtlsCipherSuites.test.ts "an invalid cipherSuites (%j) throws a configuration TypeError"
    if (requestedDtls.cipherSuites !== undefined) {
      try {
        assertDtls12CipherSuitesOption(
          requestedDtls.cipherSuites as readonly number[],
        );
      } catch (error) {
        throw createWebRtcTypeError(`dtls.${(error as Error).message}`);
      }
    }
    // Test: tests/integrate/dtlsHybridKeyExchange.test.ts "an invalid hybridKeyShares (%s) throws a configuration TypeError"
    if (
      requestedDtls.hybridKeyShares !== undefined &&
      !DtlsHybridKeySharesModes.includes(
        requestedDtls.hybridKeyShares as DtlsHybridKeyShares,
      )
    ) {
      throw createWebRtcTypeError(
        `dtls.hybridKeyShares must be one of ${DtlsHybridKeySharesModes.join(", ")}`,
      );
    }
  }
  if (normalizedConfig.dtls !== undefined) {
    deepMerge(nextDtls, normalizedConfig.dtls);
    normalizedConfig.dtls = nextDtls;
  }
  const nextWarp = { ...config.warp, ...normalizedConfig.warp };
  const nextSped = normalizedConfig.sped ?? config.sped;
  const nextHasDtls13 = (nextDtls.protocolVersions ?? []).some(
    (version) => String(version) === "1.3",
  );
  if (nextSped === true && !nextHasDtls13) {
    throw new Error(
      "PeerConfig.sped requires DTLS 1.3 in dtls.protocolVersions",
    );
  }
  if (nextSped === true && nextDtls.helloRetryRequest) {
    throw new Error(
      "PeerConfig.sped cannot be combined with dtls.helloRetryRequest",
    );
  }
  if (
    nextWarp.allowEarlyServerData === true &&
    (nextSped !== true || !nextHasDtls13)
  ) {
    throw new Error(
      "warp.allowEarlyServerData requires PeerConfig.sped and DTLS 1.3",
    );
  }
  if (nextWarp.sendBeforeNomination === true && nextSped !== true) {
    throw new Error("warp.sendBeforeNomination requires PeerConfig.sped");
  }
  // Test: tests/integrate/dtlsHybridKeyExchange.test.ts "hybridKeyShares other than auto without keyExchange hybrid-preferred throws from the constructor and setConfiguration (%s)"
  if (
    (nextDtls.hybridKeyShares ?? "auto") !== "auto" &&
    nextDtls.keyExchange !== "hybrid-preferred"
  ) {
    throw new Error(
      `dtls.hybridKeyShares "${nextDtls.hybridKeyShares}" requires dtls.keyExchange "hybrid-preferred"`,
    );
  }
  if (isHybridDtlsKeyExchange(nextDtls.keyExchange)) {
    // Test: tests/integrate/dtlsHybridKeyExchange.test.ts "a hybrid keyExchange without DTLS 1.3 throws from the constructor and setConfiguration (%s, protocolVersions %j)"
    if (!nextHasDtls13) {
      throw new Error(
        `dtls.keyExchange "${nextDtls.keyExchange}" requires DTLS 1.3 in dtls.protocolVersions`,
      );
    }
    // Test: tests/integrate/dtlsHybridKeyExchange.test.ts "hybrid-required with DTLS 1.2 in protocolVersions throws from the constructor and setConfiguration (%j)"
    if (
      nextDtls.keyExchange === "hybrid-required" &&
      (nextDtls.protocolVersions ?? []).some(
        (version) => String(version) === "1.2",
      )
    ) {
      throw new Error(
        'dtls.keyExchange "hybrid-required" cannot be combined with DTLS 1.2 in dtls.protocolVersions: a DTLS 1.2 peer would connect with ECDHE; use [1.3] or "hybrid-preferred"',
      );
    }
    // Test: tests/integrate/dtlsHybridKeyExchange.test.ts "a hybrid keyExchange on a runtime without ML-KEM-768 throws instead of downgrading (%s)"
    const supported =
      nextDtls.isX25519MLKEM768Supported ?? isX25519MLKEM768Supported;
    if (!supported()) {
      throw new Error(
        `dtls.keyExchange "${nextDtls.keyExchange}" requires ML-KEM-768 in node:crypto (Node.js 24.7+ with OpenSSL 3.5+)`,
      );
    }
  }

  assertPeerAuthentication(
    nextDtls,
    {
      bundlePolicy: normalizedConfig.bundlePolicy ?? config.bundlePolicy,
      certificates: normalizedConfig.certificates ?? config.certificates,
      sped: nextSped,
    },
    nextHasDtls13,
  );

  if (nextDtls.maxEarlyAppDataRecords !== undefined) {
    resolveMaxEarlyAppDataRecords(nextDtls.maxEarlyAppDataRecords);
  }
  if (nextDtls.maxEarlyAppDataBytes !== undefined) {
    resolveMaxEarlyAppDataBytes(nextDtls.maxEarlyAppDataBytes);
  }

  // The pending offer carries the certificate or keys of the current mode
  // Test: tests/pbt/peerAuthConfiguration/peerAuthConfigurationProperty.test.ts "the mode changes only while stable and without a DTLS transport"
  if (
    hasPendingDescription &&
    (nextDtls.experimentalPeerAuthentication ?? "classic") !==
      (config.dtls.experimentalPeerAuthentication ?? "classic")
  ) {
    throw new Error(
      "dtls.experimentalPeerAuthentication cannot be changed while an offer is pending",
    );
  }

  if (dtlsTransportCreated) {
    // Test: tests/integrate/dtlsEarlyAppDataLimits.test.ts "after a DTLS transport is created, passing the default values to a connection that omitted them is not a change"
    if (
      resolveMaxEarlyAppDataRecords(nextDtls.maxEarlyAppDataRecords) !==
        resolveMaxEarlyAppDataRecords(config.dtls.maxEarlyAppDataRecords) ||
      resolveMaxEarlyAppDataBytes(nextDtls.maxEarlyAppDataBytes) !==
        resolveMaxEarlyAppDataBytes(config.dtls.maxEarlyAppDataBytes)
    ) {
      throw new Error(
        "dtls.maxEarlyAppDataRecords / maxEarlyAppDataBytes cannot be changed after a DTLS transport is created",
      );
    }
    // Test: tests/integrate/dtlsHybridKeyExchange.test.ts "keyExchange cannot be changed after a DTLS transport is created"
    if (
      (nextDtls.keyExchange ?? "classic") !==
      (config.dtls.keyExchange ?? "classic")
    ) {
      throw new Error(
        "dtls.keyExchange cannot be changed after a DTLS transport is created",
      );
    }
    // Test: tests/integrate/dtlsHybridKeyExchange.test.ts "hybridKeyShares cannot be changed after a DTLS transport is created"
    if (
      (nextDtls.hybridKeyShares ?? "auto") !==
      (config.dtls.hybridKeyShares ?? "auto")
    ) {
      throw new Error(
        "dtls.hybridKeyShares cannot be changed after a DTLS transport is created",
      );
    }
    // Test: tests/pbt/peerAuthConfiguration/peerAuthConfigurationProperty.test.ts "the mode changes only while stable and without a DTLS transport"
    if (
      (nextDtls.experimentalPeerAuthentication ?? "classic") !==
      (config.dtls.experimentalPeerAuthentication ?? "classic")
    ) {
      throw new Error(
        "dtls.experimentalPeerAuthentication cannot be changed after a DTLS transport is created",
      );
    }
    // Test: tests/integrate/dtlsCipherSuites.test.ts "cipherSuites cannot be changed after a DTLS transport is created"
    if (
      String(nextDtls.cipherSuites ?? "default") !==
      String(config.dtls.cipherSuites ?? "default")
    ) {
      throw new Error(
        "dtls.cipherSuites cannot be changed after a DTLS transport is created",
      );
    }
    if ("sped" in normalizedConfig && normalizedConfig.sped !== config.sped) {
      throw new Error(
        "sped cannot be changed after a DTLS transport is created",
      );
    }
    if (
      dtlsProtocolVersionsKey(nextDtls.protocolVersions) !==
      dtlsProtocolVersionsKey(config.dtls.protocolVersions)
    ) {
      throw new Error(
        "dtls.protocolVersions cannot be changed after a DTLS transport is created",
      );
    }
    if (
      Boolean(nextDtls.helloRetryRequest) !==
      Boolean(config.dtls.helloRetryRequest)
    ) {
      throw new Error(
        "dtls.helloRetryRequest cannot be changed after a DTLS transport is created",
      );
    }
  }

  if (normalizedConfig.headerExtensions != undefined) {
    normalizedConfig.headerExtensions = assignHeaderExtensionIds(
      normalizedConfig.headerExtensions,
      config.headerExtensions,
    );
  }

  if (normalizedConfig.sctp !== undefined) {
    const requestedSctpMtu = normalizedConfig.sctp.mtu ?? DEFAULT_SCTP_MTU;
    validateSctpMtu(requestedSctpMtu);
    if (hasSctpTransport && requestedSctpMtu !== config.sctp.mtu) {
      throw new Error(
        "sctp.mtu cannot be changed after SCTP transport creation",
      );
    }
  }

  deepMerge(config, normalizedConfig as Partial<PeerConfig>);
  // Omitted keys keep their value, but an explicit `undefined` unsets these
  // optional TURN settings (deepMerge skips undefined).
  for (const key of CLEARABLE_TURN_KEYS) {
    if (Object.hasOwn(normalizedConfig, key) && normalizedConfig[key] == null) {
      // Union-key writes require the intersection of all indexed property
      // types. Narrow the key so each optional setting can be cleared safely.
      switch (key) {
        case "turnTransport":
          config.turnTransport = undefined;
          break;
        case "turnTlsOptions":
          config.turnTlsOptions = undefined;
          break;
        case "turnUdpFamily":
          config.turnUdpFamily = undefined;
          break;
      }
    }
  }
  config.sctp = {
    mtu: config.sctp?.mtu ?? DEFAULT_SCTP_MTU,
  };

  if (config.icePortRange) {
    const [min, max] = config.icePortRange;
    if (min === max) throw new Error("should not be same value");
    if (min >= max) throw new Error("The min must be less than max");
  }

  if (!Number.isInteger(config.maxMessageSize) || config.maxMessageSize < 0) {
    throw new Error("maxMessageSize must be a non-negative integer");
  }

  assignDynamicPayloadTypes(config);

  return normalizedConfig;
}

/**
 * The experimental `dtls.experimentalPeerAuthentication` modes replace the classic
 * authentication, so a configuration that would quietly use the classic one
 * is an error.
 * @see tests/pbt/peerAuthConfiguration/peerAuthConfigurationProperty.test.ts "a configuration throws exactly when it cannot run the mode"
 */
function assertPeerAuthentication(
  dtls: PeerConfig["dtls"],
  {
    bundlePolicy,
    certificates,
    sped,
  }: Partial<Pick<PeerConfig, "bundlePolicy" | "certificates" | "sped">>,
  hasDtls13: boolean,
) {
  const mode = dtls.experimentalPeerAuthentication;
  const mlDsa = usesMlDsaCertificate(mode);
  const hpke = usesSdpHpke(mode);
  if (!mlDsa && !hpke) return;
  const fail = (requirement: string) =>
    new Error(`dtls.experimentalPeerAuthentication "${mode}" requires ${requirement}`);

  const onlyDtls13 = dtls.protocolVersions?.every(
    (version) => String(version) === "1.3",
  );
  if (!hasDtls13 || (mode !== "sdp-hpke-preferred" && !onlyDtls13)) {
    throw fail(
      mode === "sdp-hpke-preferred"
        ? "DTLS 1.3 in dtls.protocolVersions"
        : "dtls.protocolVersions [1.3]: a DTLS 1.2 peer would authenticate with ECDSA / RSA",
    );
  }
  if (mlDsa) {
    if (!(dtls.isMlDsa44Supported ?? isMlDsa44Supported)()) {
      throw fail("ML-DSA in node:crypto (Node.js 24.7+ with OpenSSL 3.5+)");
    }
    const pems = [
      ...(certificates ?? []).map((certificate) => certificate.certPem),
      ...(dtls.keys ? [dtls.keys.certPem] : []),
    ];
    if (!pems.every(isMlDsaCertificatePem)) {
      throw fail("ML-DSA-44 certificates / dtls.keys");
    }
    return;
  }
  if (!(dtls.isX25519MLKEM768Supported ?? isX25519MLKEM768Supported)()) {
    throw fail("ML-KEM-768 in node:crypto (Node.js 24.7+ with OpenSSL 3.5+)");
  }
  if (bundlePolicy !== "max-bundle") throw fail('bundlePolicy "max-bundle"');
  if (sped) throw fail("sped to be off");
}
