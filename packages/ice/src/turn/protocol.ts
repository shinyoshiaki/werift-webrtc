import { isIP } from "node:net";
import * as tls from "node:tls";
import { setTimeout as sleep } from "timers/promises";

import {
  encodePasswordAlgorithm,
  makeLongTermKey,
  makeTurnIntegrityKey,
  PasswordAlgorithm,
} from "../../../ice-server/src/turn/auth";
import type { Candidate } from "../candidate";
import {
  TransactionCancelled,
  TransactionChallenge,
  TransactionFailed,
  TurnRedirectError,
} from "../exceptions";
import { type Cancelable, cancelable, randomTransactionId } from "../helper";
import {
  type Address,
  bufferReader,
  debug,
  Event,
  EventDisposer,
  type InterfaceAddresses,
  int,
  TcpTransport,
  type TlsConnectionOptions,
  TlsTransport,
  type Transport,
  type TransportSendOptions,
  UdpTransport,
} from "../imports/common";
import { classes, methods } from "../stun/const";
import { Message, paddingLength, parseMessage } from "../stun/message";
import { DataSendConfirmation, isPathBrokenSendError } from "../stun/protocol";
import {
  addressEquals,
  buildTransactionOptions,
  hasMessageIntegrity,
  isUnauthenticatedChallenge,
  resolveRequestAddress,
  Transaction,
  transactionIntegrityKey,
} from "../stun/transaction";
import type { Protocol, TransactionRequestOptions } from "../types/model";
import type { PasswordAlgorithmNegotiation } from "./credential";
import { credentialRetryDecisionOf } from "./credentialMessage";
import {
  decodeChannelData,
  encodeChannelData,
  isChannelData,
  padTurnFrame,
  splitTurnTcpFrames,
} from "./frame";

const log = debug("werift-ice:packages/ice/src/turn/protocol.ts");

const DEFAULT_CHANNEL_REFRESH_TIME = 500;
const DEFAULT_ALLOCATION_LIFETIME = 600;
const UDP_TRANSPORT = 0x11000000;
/** 300 (Try Alternate) redirects followed for one Allocate before giving up. */
const DEFAULT_MAX_ALLOCATE_REDIRECTS = 3;
/**
 * How long `TurnProtocol.close()` waits for the server to delete the
 * allocation, a 438 (Stale Nonce) retry included. With the 50 ms RTO an
 * unanswered request is sent 4 times (at 0 / 50 / 150 / 350 ms).
 */
const ALLOCATION_RELEASE_TIMEOUT_MS = 500;

export {
  TurnRedirectError,
  type TurnRedirectFailureReason,
} from "../exceptions";

/**
 * Opens a new stream transport to the TURN server named by a 300 (Try
 * Alternate) ALTERNATE-SERVER. `alternateDomain` is the ALTERNATE-DOMAIN
 * attribute, if any, which a TLS transport must validate the certificate
 * against (RFC 8489 §10).
 */
export type TurnStreamReconnect = (
  server: Address,
  alternateDomain: string | undefined,
) => Promise<Transport>;

/** Where a 300 (Try Alternate) response tells the client to go. */
interface TurnAlternate {
  server: Address;
  domain?: string;
}

/** Channel binding state for a single peer transport address. */
export interface TurnChannel {
  number: number;
  address: Address;
  /** Unix seconds when this channel should be refreshed. */
  refreshAt: number;
}

function isStreamTransport(transport: Transport) {
  return transport.type === "tcp" || transport.type === "tls";
}

/** Permission is peer-IP scoped (RFC 8656). */
function permissionKey(addr: Address): string {
  return addr[0];
}

/** ChannelBind is peer transport-address scoped (IP + port). */
function channelKey(addr: Address): string {
  return JSON.stringify(addr);
}

export class StunOverTurnProtocol implements Protocol {
  public turn: TurnProtocol;
  /**
   * The transport the TURN server was configured with. A UDP entry whose
   * allocation fell back to TCP keeps "udp" here, so a restart that removes
   * that entry also releases the fallback allocation.
   */
  configuredTransport?: "udp" | "tcp" | "tls";

  static type = "turn";
  readonly type = StunOverTurnProtocol.type;
  localCandidate!: Candidate;
  private disposer = new EventDisposer();
  onRequestReceived: Event<[Message, Address, Buffer]> = new Event();
  onDataReceived: Event<[Buffer, Address]> = new Event();
  /** See `Protocol.onPathBroken`: the TURN allocation is lost (every path of this protocol). */
  readonly onPathBroken = new Event<[Address | undefined, Error]>();

  constructor(turn: TurnProtocol) {
    this.turn = turn;
    turn.onData
      .subscribe((data, addr) => {
        this.handleStunMessage(data, addr);
      })
      .disposer(this.disposer);
    turn.onAllocationLost
      .subscribe((error) => {
        this.onPathBroken.execute(undefined, error);
      })
      .disposer(this.disposer);
  }

  private handleStunMessage = (data: Buffer, addr: Address) => {
    try {
      const message = parseMessage(data);
      if (!message) {
        this.onDataReceived.execute(data, addr);
        return;
      }

      if (
        message.messageClass === classes.RESPONSE ||
        message.messageClass === classes.ERROR
      ) {
        const transaction = this.turn.transactions[message.transactionIdHex];
        if (transaction) {
          const verified = transaction.verifyKey
            ? parseMessage(data, transaction.verifyKey)
            : message;
          if (!verified) {
            log("STUN over TURN response failed MESSAGE-INTEGRITY check");
            return;
          }
          transaction.responseReceived(verified, addr);
        }
      } else if (message.messageClass === classes.REQUEST) {
        this.onRequestReceived.execute(message, addr, data);
      }
    } catch (error) {
      log("datagramReceived error", error);
    }
  };

  async request(
    request: Message,
    addr: Address,
    integrityKey?: Buffer,
    retransmissionsOrOptions?: number | TransactionRequestOptions,
    onRequestSent?: (attempt: number) => void,
  ) {
    if (this.turn.transactions[request.transactionIdHex]) {
      throw new Error("exist");
    }

    const options = buildTransactionOptions(
      integrityKey,
      retransmissionsOrOptions,
      onRequestSent,
    );
    if (integrityKey) {
      request.addIntegrity(
        transactionIntegrityKey({
          integrityKey,
          preparedIntegrityKey: options.preparedIntegrityKey,
        })!,
        options.integrityAlgorithm,
      );
      request.addFingerprint();
    }

    // Peer-facing STUN over TURN must honor retransmissions/responseTimeout
    // (consent uses retransmissions: 0). Do not confuse with TURN server
    // allocation/refresh policy on TurnProtocol.
    // Peer addresses are already IPs from candidates; resolve for safety.
    const resolvedAddr = await resolveRequestAddress(addr);
    // The allocation may have gone before or during the lookup.
    this.turn.assertUsable();
    const transaction = new Transaction(request, resolvedAddr, this, options);
    this.turn.transactions[request.transactionIdHex] = transaction;

    try {
      return await transaction.run();
    } catch (e) {
      throw e;
    } finally {
      delete this.turn.transactions[request.transactionIdHex];
    }
  }
  async connectionMade() {}
  async sendData(data: Buffer, addr: Address) {
    await this.turn.sendData(data, addr);
  }
  async sendStun(message: Message, addr: Address) {
    // Confirmed: the send error of a check tells a TURN server that cannot
    // be reached (`TurnProtocol.onAllocationLost`).
    await this.turn.sendData(message.bytes, addr, { confirm: true });
  }
  async close() {
    this.disposer.dispose();
    this.onPathBroken.complete();
    return this.turn.close();
  }
}

export class TurnProtocol implements Protocol {
  /**
   * TURN server the allocation is made on; the host may be a hostname.
   * Starts as the configured server and becomes the ALTERNATE-SERVER when
   * an Allocate is redirected with 300 (Try Alternate).
   */
  public server: Address;
  public username: string;
  public password: string;
  public lifetime: number;
  public transport: Transport;
  public options: {
    /**sec */
    channelRefreshTime?: number;
    /**
     * 300 (Try Alternate) redirects followed for one Allocate.
     * Defaults to 3.
     */
    maxAllocateRedirects?: number;
    /**
     * Reconnects a TCP/TLS transport to an ALTERNATE-SERVER. Without it, a
     * redirect over a stream transport fails with TurnRedirectError
     * ("unsupported-transport"). UDP needs no reconnect.
     */
    reconnect?: TurnStreamReconnect;
  };

  static type = "turn";
  readonly type = TurnProtocol.type;
  readonly onData = new Event<[Buffer, Address]>();
  /**
   * The allocation is lost while in use (once, never after `close()`): the
   * TCP/TLS connection to the server closed, a Refresh failed, or sending to
   * the server failed with a routing error (`PATH_BROKEN_SEND_ERRORS`).
   */
  readonly onAllocationLost = new Event<[Error]>();
  /** The allocation succeeded and is not lost yet (see `onAllocationLost`). */
  private allocated = false;
  /**
   * Until when (Unix ms) the server may still hold the allocation; undefined
   * once it is known to be gone. Unlike `allocated`, a Refresh that timed out
   * or a routing error keeps it: `close()` still has to delete the allocation.
   */
  private allocationExpiresAt?: number;
  /**
   * The Refresh with LIFETIME 0 `close()` is waiting for: the only request
   * that is sent, and whose response is processed, once `closed` is set.
   */
  private releaseRequest?: Message;
  /** The first `close()`, which every later call shares. */
  private closing?: Promise<void>;
  /** Why the connection to the server closed by itself (see `transportLost`). */
  private lostTransportError?: Error;
  private readonly dataConfirmation = new DataSendConfirmation();
  onRequestReceived: Event<[Message, Address, Buffer]> = new Event();
  onDataReceived: Event<[Buffer, Address]> = new Event();
  integrityKey?: Buffer;
  nonce?: Buffer;
  realm?: string;
  /**
   * @internal The password algorithm the server's PASSWORD-ALGORITHMS led to;
   * undefined signs RFC 5389 style.
   */
  passwordAlgorithm?: PasswordAlgorithmNegotiation;
  relayedAddress!: Address;
  mappedAddress!: Address;
  localCandidate!: Candidate;
  transactions: { [hexId: string]: Transaction } = {};
  /** close() ran: no new transaction starts, except `releaseRequest`. */
  private closed = false;
  private refreshHandle?: Cancelable<void>;
  private channelNumber = 0x4000;
  private channelByAddr: { [key: string]: TurnChannel } = {};
  private addrByChannel: { [channel: number]: Address } = {};
  /**sec */
  private channelRefreshTime: number;
  /**
   * Serializes ChannelBind requests so allocation-wide auth state
   * (nonce/realm/integrityKey) is not updated concurrently. Rejections
   * must not poison this tail — see channelBindQueue assignment sites.
   */
  private channelBindQueue: Promise<void> = Promise.resolve();
  /** In-flight ChannelBind per peer transport address (dedupe concurrent). */
  private channelBindingByAddr = new Map<string, Promise<TurnChannel>>();
  private tcpBuffer: Buffer = Buffer.alloc(0);
  /** Permission cache keyed by peer IP only (RFC 8656). */
  private permissionByAddr: { [peerIp: string]: boolean } = {};
  /**
   * Serializes CreatePermission requests (auth state race avoidance).
   * Rejections must not poison this tail.
   */
  private permissionQueue: Promise<void> = Promise.resolve();
  /** In-flight CreatePermission per peer IP (dedupe concurrent). */
  private creatingPermissionByAddr = new Map<string, Promise<void>>();
  /** Concrete TURN server address the allocation lives on, once selected. */
  private pinnedServerEndpoint?: Address;
  private serverEndpointSelection?: Promise<Address>;

  /** TURN server as configured, before any 300 (Try Alternate) redirect. */
  readonly configuredServer: Address;

  constructor(
    server: Address,
    username: string,
    password: string,
    lifetime: number,
    transport: Transport,
    options: {
      /**sec */
      channelRefreshTime?: number;
      /**
       * 300 (Try Alternate) redirects followed for one Allocate.
       * Defaults to 3.
       */
      maxAllocateRedirects?: number;
      /**
       * Reconnects a TCP/TLS transport to an ALTERNATE-SERVER. Without it, a
       * redirect over a stream transport fails with TurnRedirectError
       * ("unsupported-transport"). UDP needs no reconnect.
       */
      reconnect?: TurnStreamReconnect;
    } = {},
  ) {
    this.server = server;
    this.username = username;
    this.password = password;
    this.lifetime = lifetime;
    this.transport = transport;
    this.options = options;
    this.configuredServer = server;
    this.channelRefreshTime =
      this.options.channelRefreshTime ?? DEFAULT_CHANNEL_REFRESH_TIME;
  }

  async connectionMade() {
    this.attachTransport();

    const [response] = await this.allocate().catch((e) => {
      log("connect error", e);
      throw e;
    });
    this.relayedAddress = response.getAttributeValue("XOR-RELAYED-ADDRESS");
    this.mappedAddress = response.getAttributeValue("XOR-MAPPED-ADDRESS");
    const exp = response.getAttributeValue("LIFETIME");
    log("connect", this.relayedAddress, this.mappedAddress, { exp });

    // close() ran while the response was in flight: no refresh starts.
    if (this.closed) throw new TransactionCancelled();
    this.allocated = true;
    this.allocationRenewed(exp);
    this.refresh(exp);
  }

  /** The server keeps the allocation for `lifetime` seconds from now. */
  private allocationRenewed(lifetime: number | undefined) {
    this.allocationExpiresAt = Date.now() + (lifetime ?? this.lifetime) * 1000;
  }

  /**
   * The connection to the server closed by itself: nothing sent on it can be
   * answered any more. The refresh loop stops, requests in flight fail with
   * `error` instead of retransmitting until their timeout, and later
   * requests fail at once.
   */
  private transportLost(error: Error) {
    if (this.lostTransportError) return;
    this.lostTransportError = error;
    // The server deletes the allocation of a closed TCP/TLS connection.
    this.allocationExpiresAt = undefined;
    this.refreshHandle?.resolve?.();
    for (const transaction of Object.values(this.transactions)) {
      transaction.fail(error);
    }
    this.allocationLost(error);
  }

  /**
   * Throws why no new transaction can start: the connection to the server is
   * lost, or `close()` ran. Call it right before registering a transaction,
   * with no `await` in between: `transportLost()` and `close()` only end the
   * transactions registered by then. After `close()` only the request that
   * deletes the allocation may still start.
   *
   * @internal
   */
  assertUsable(request?: Message) {
    if (this.lostTransportError) throw this.lostTransportError;
    if (this.closed && !this.isReleaseRequest(request)) {
      throw new TransactionCancelled();
    }
  }

  private isReleaseRequest(request: Message | undefined) {
    return request !== undefined && request === this.releaseRequest;
  }

  /** See `onAllocationLost`. */
  private allocationLost(error: Error) {
    if (!this.allocated || this.closed) return;
    this.allocated = false;
    log("allocation lost", error);
    this.onAllocationLost.execute(error);
  }

  private attachTransport() {
    const transport = this.transport;
    transport.onData = (data, addr) => {
      this.dataReceived(data, addr);
    };
    transport.onError?.subscribe((error) => {
      log("transport error", error);
    });
    transport.onClosed?.subscribe(() => {
      // A transport replaced by a redirect closes locally.
      if (this.transport !== transport) return;
      this.transportLost(
        new Error(`connection to the TURN server closed (${transport.type})`),
      );
    });
  }

  /**
   * Allocate on the current server, following 300 (Try Alternate) to the
   * ALTERNATE-SERVER with the same transport protocol and credentials
   * (RFC 8656 §7.4, RFC 8489 §10). Only Allocate is redirected: an existing
   * allocation lives on one server, so Refresh, CreatePermission and
   * ChannelBind never move.
   */
  private async allocate(): Promise<[Message, Address]> {
    const maxRedirects =
      this.options.maxAllocateRedirects ?? DEFAULT_MAX_ALLOCATE_REDIRECTS;
    /** Servers this Allocate has been sent to, to detect redirect loops. */
    const tried: Address[] = [];

    for (let redirects = 0; ; redirects++) {
      // A fresh request per server: a redirected request may already carry
      // MESSAGE-INTEGRITY for the previous server's realm and nonce.
      const request = new Message(methods.ALLOCATE, classes.REQUEST)
        .setAttribute("LIFETIME", this.lifetime)
        .setAttribute("REQUESTED-TRANSPORT", UDP_TRANSPORT);

      try {
        return await this.requestWithRetry(request, this.server);
      } catch (error) {
        const alternate = tryAlternateOf(error, this.transport.addressFamily);
        if (!alternate) {
          throw error;
        }
        // The request has resolved the configured host, so its endpoint is
        // known here: a redirect to the resolved IP of a host name is a loop.
        tried.push(this.server);
        if (this.pinnedServerEndpoint) {
          tried.push(this.pinnedServerEndpoint);
        }
        const failed = error as TransactionFailed;
        const fail = (
          reason: ConstructorParameters<typeof TurnRedirectError>[0],
        ) =>
          new TurnRedirectError(reason, this.server, alternate.server, failed);

        if (!alternate.server) {
          throw new TurnRedirectError(
            "missing-alternate",
            this.server,
            undefined,
            failed,
          );
        }
        if (tried.some((addr) => addressEquals(addr, alternate.server!))) {
          throw fail("loop");
        }
        if (redirects >= maxRedirects) {
          throw fail("too-many-redirects");
        }
        if (isStreamTransport(this.transport) && !this.options.reconnect) {
          throw fail("unsupported-transport");
        }

        log("allocate redirected", this.server, "->", alternate);
        await this.switchServer(alternate as TurnAlternate);
      }
    }
  }

  /**
   * Point the client at an ALTERNATE-SERVER. Authentication state belongs to
   * the previous server, so the alternate starts again with an
   * unauthenticated Allocate and its own 401 realm/nonce; username and
   * password are kept.
   */
  private async switchServer({ server, domain }: TurnAlternate) {
    let endpoint: Address;
    if (isStreamTransport(this.transport)) {
      const previous = this.transport;
      previous.onData = () => {};
      await previous.close();
      const reconnected = await this.options.reconnect!(server, domain);
      // close() ran while reconnecting: it saw only the closed previous
      // transport, so the new connection is released here.
      if (this.closed) {
        reconnected.onData = () => {};
        await reconnected.close();
        throw new TransactionCancelled();
      }
      this.transport = reconnected;
      this.tcpBuffer = Buffer.alloc(0);
      this.attachTransport();
      endpoint = this.transport.remoteAddress ?? server;
    } else {
      // ALTERNATE-SERVER is an IP literal. One of the other family cannot be
      // reached from this socket (AddressFamilyMismatch).
      endpoint = await resolveRequestAddress(
        server,
        this.transport.addressFamily ?? 0,
      );
    }

    this.server = server;
    this.pinnedServerEndpoint = endpoint;
    this.serverEndpointSelection = Promise.resolve(endpoint);
    this.nonce = undefined;
    this.realm = undefined;
    this.integrityKey = undefined;
    this.passwordAlgorithm = undefined;
  }

  private handleChannelData(data: Buffer) {
    const decoded = decodeChannelData(data);
    const addr = decoded && this.addrByChannel[decoded.channelNumber];

    if (addr && decoded) {
      this.deliver(decoded.data, addr);
    }
  }

  /** Report relayed data; none after `close()`, though the socket may still be open. */
  private deliver(data: Buffer, addr: Address) {
    if (this.closed) return;
    this.onData.execute(data, addr);
  }

  private handleSTUNMessage(data: Buffer, addr: Address) {
    try {
      const message = parseMessage(data);
      if (!message) {
        throw new Error("not stun message");
      }

      if (
        message.messageClass === classes.RESPONSE ||
        message.messageClass === classes.ERROR
      ) {
        const transaction = this.transactions[message.transactionIdHex];
        if (transaction) {
          this.handleResponse(transaction, message, data, addr);
        }
      } else if (message.messageClass === classes.REQUEST) {
        this.deliver(data, addr);
      }

      if (message.getAttributeValue("DATA")) {
        const buf: Buffer = message.getAttributeValue("DATA");
        const peerAddress =
          message.getAttributeValue("XOR-PEER-ADDRESS") ?? addr;
        this.deliver(buf, peerAddress);
      }
    } catch (error) {
      log("parse error", data.toString());
    }
  }

  /**
   * Long-term credentials (RFC 8489 §9.2.5): a response to an authenticated
   * request must carry a valid MESSAGE-INTEGRITY, except a 401/438 challenge
   * without one, which goes to the retry logic of requestWithRetry. Over
   * UDP an unverified response is dropped and retransmissions continue; over
   * TCP/TLS it ends the transaction, except an unsigned 400, which is
   * discarded as if never received.
   */
  private handleResponse(
    transaction: Transaction,
    message: Message,
    data: Buffer,
    addr: Address,
  ) {
    if (!transaction.verifyKey) {
      transaction.responseReceived(message, addr);
      return;
    }
    if (isUnauthenticatedChallenge(message)) {
      transaction.challengeReceived(message, addr);
      return;
    }
    const verified = parseMessage(data, transaction.verifyKey);
    if (verified) {
      transaction.responseReceived(verified, addr);
      return;
    }
    log("TURN STUN response failed MESSAGE-INTEGRITY check");
    const [errorCode] = message.getAttributeValue("ERROR-CODE") ?? [];
    const unsignedBadRequest =
      message.messageClass === classes.ERROR &&
      errorCode === 400 &&
      !hasMessageIntegrity(message);
    if (isStreamTransport(this.transport) && !unsignedBadRequest) {
      transaction.integrityViolated(addr);
    }
  }

  private dataReceived(data: Buffer, addr: Address) {
    const datagramReceived = (data: Buffer, addr: Address) => {
      if (data.length >= 4 && isChannelData(data)) {
        this.handleChannelData(data);
      } else {
        this.handleSTUNMessage(data, addr);
      }
    };

    if (isStreamTransport(this.transport)) {
      this.tcpBuffer = Buffer.concat([this.tcpBuffer, data]);
      const { frames, rest } = splitTurnTcpFrames(this.tcpBuffer);
      this.tcpBuffer = rest;
      for (const frame of frames) {
        datagramReceived(frame, addr);
      }
    } else {
      datagramReceived(data, addr);
    }
  }

  private async send(
    data: Buffer,
    addr: Address,
    options?: TransportSendOptions,
    request?: Message,
  ) {
    const releasing = this.isReleaseRequest(request);
    if (this.transport.closed) {
      if (releasing) throw new Error("transport closed");
      return;
    }
    // close() waits for the allocation's deletion with the socket still open.
    if (this.closed && !releasing) return;

    const stream = isStreamTransport(this.transport);
    try {
      await this.transport.send(
        stream ? padTurnFrame(data) : data,
        addr,
        options,
      );
    } catch (error) {
      // The server cannot be reached: every path through it is gone.
      if (isPathBrokenSendError(error)) this.allocationLost(error);
      // A datagram to an IP address reported no error before `confirm`
      // (the callers do not expect one); the others still reject.
      // `close()` does: it stops waiting when the deletion cannot be sent.
      if (!releasing && !stream && isIP(addr[0]) !== 0) {
        log("send failed", addr, error);
        return;
      }
      throw error;
    }
  }

  private async createPermission(peerAddress: Address) {
    const request = new Message(methods.CREATE_PERMISSION, classes.REQUEST);
    request
      .setAttribute("XOR-PEER-ADDRESS", peerAddress)
      .setAttribute("USERNAME", this.username)
      .setAttribute("REALM", this.realm)
      .setAttribute("NONCE", this.nonce);
    // Use requestWithRetry for stale-nonce (438) consistency with ChannelBind.
    await this.requestWithRetry(request, this.server);
  }

  private refresh = (exp: number) => {
    this.refreshHandle = cancelable<void>(async (_, __, onCancel) => {
      const abort = new AbortController();
      onCancel.once(() => {
        abort.abort();
      });

      while (!abort.signal.aborted) {
        // refresh before expire
        const delay = (5 / 6) * exp * 1000;
        log("refresh delay", delay, { exp });
        try {
          await sleep(delay, undefined, { signal: abort.signal });
        } catch (error) {
          if (abort.signal.aborted) {
            return;
          }
          throw error;
        }

        if (abort.signal.aborted) {
          return;
        }

        const request = new Message(methods.REFRESH, classes.REQUEST);
        request.setAttribute("LIFETIME", exp);

        try {
          const [message] = await this.requestWithRetry(
            request,
            this.server,
            abort.signal,
          );
          exp = message.getAttributeValue("LIFETIME");
          this.allocationRenewed(exp);
          log("refresh", { exp });
        } catch (error) {
          if (abort.signal.aborted) {
            return;
          }
          log("refresh error", error);
          // RFC 8656 §8: a Refresh that failed (an error response such as
          // 437 Allocation Mismatch, or no response) leaves no allocation
          // to rely on. Only 437 says that the server has none.
          if (isAllocationMismatch(error)) this.allocationExpiresAt = undefined;
          this.allocationLost(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    });
  };

  async request(
    request: Message,
    addr: Address,
    _integrityKey?: Buffer,
    retransmissionsOrOptions?: number | TransactionRequestOptions,
    onRequestSent?: (attempt: number) => void,
    credentials?: {
      realm: string;
      nonce: Buffer;
      integrityKey: Buffer;
      /** @internal */
      passwordAlgorithm?: PasswordAlgorithmNegotiation;
    },
  ): Promise<[Message, Address]> {
    if (this.transactions[request.transactionIdHex]) {
      throw new Error("exist");
    }
    if (this.lostTransportError) throw this.lostTransportError;
    // options.integrityAlgorithm is not applied: the server's
    // PASSWORD-ALGORITHMS decides between MESSAGE-INTEGRITY and
    // MESSAGE-INTEGRITY-SHA256 (RFC 8489 §9.2.5).
    // Test: tests/ice/turn-long-term-credential.test.ts "初回 Allocate の署名なし 401 の後、RFC 5389 形式の認証付き Allocate で成功する"
    // Test: tests/ice/turn-long-term-credential.test.ts "$name: PASSWORD-ALGORITHMS 付きの 401 の後、PASSWORD-ALGORITHM(S) と MESSAGE-INTEGRITY-SHA256 で Allocate して以降も同じ形で署名する"
    const signing = credentials ?? {
      realm: this.realm,
      nonce: this.nonce,
      integrityKey: this.integrityKey,
      passwordAlgorithm: this.passwordAlgorithm,
    };
    if (signing.integrityKey) {
      // A retried request still carries the previous signature, which would
      // otherwise be covered by the new MESSAGE-INTEGRITY.
      request
        .removeAttribute("MESSAGE-INTEGRITY")
        .removeAttribute("MESSAGE-INTEGRITY-SHA256")
        .removeAttribute("FINGERPRINT")
        .removeAttribute("PASSWORD-ALGORITHMS")
        .removeAttribute("PASSWORD-ALGORITHM")
        .setAttribute("USERNAME", this.username)
        .setAttribute("REALM", signing.realm)
        .setAttribute("NONCE", signing.nonce);
      const negotiation = signing.passwordAlgorithm;
      if (negotiation) {
        request
          .setAttribute("PASSWORD-ALGORITHMS", negotiation.passwordAlgorithms)
          .setAttribute(
            "PASSWORD-ALGORITHM",
            encodePasswordAlgorithm({
              algorithm: negotiation.algorithm,
              parameters: Buffer.alloc(0),
            }),
          )
          .addMessageIntegritySha256(signing.integrityKey);
      } else {
        request.addMessageIntegrity(signing.integrityKey);
      }
      request.addFingerprint();
    }

    // TURN server allocation/refresh uses default STUN retry policy unless
    // callers pass explicit options. Peer consent goes through StunOverTurnProtocol.
    // Prefer the TURN session integrity key for response verification.
    const resolvedAddr = await this.resolveRequestTarget(addr);
    // close() or a connection loss during the lookup: no transaction starts.
    this.assertUsable(request);
    const options = buildTransactionOptions(
      signing.integrityKey,
      retransmissionsOrOptions,
      onRequestSent,
    );
    if (this.isReleaseRequest(request)) options.failOnSendError = true;
    const transaction = new Transaction(request, resolvedAddr, this, options);
    this.transactions[request.transactionIdHex] = transaction;

    try {
      return await transaction.run();
    } catch (e) {
      throw e;
    } finally {
      delete this.transactions[request.transactionIdHex];
    }
  }

  /**
   * The concrete TURN server address, selected on the first request and
   * pinned for the rest of the allocation, so a later DNS answer can never
   * move REFRESH, CREATE_PERMISSION, CHANNEL_BIND or data to another server.
   */
  get serverEndpoint(): Address | undefined {
    return this.pinnedServerEndpoint;
  }

  /**
   * Address a request to `addr` is sent to, and the address its response
   * must come from. A stream carries every request to the peer it is
   * connected to, so it always uses the server endpoint.
   */
  private async resolveRequestTarget(addr: Address): Promise<Address> {
    if (isStreamTransport(this.transport) || addressEquals(addr, this.server)) {
      return this.selectServerEndpoint();
    }
    return resolveRequestAddress(addr, this.transport.addressFamily ?? 0);
  }

  private async serverDestination(): Promise<Address> {
    return this.pinnedServerEndpoint ?? this.selectServerEndpoint();
  }

  private selectServerEndpoint(): Promise<Address> {
    this.serverEndpointSelection ??= this.resolveServerEndpoint().then(
      (endpoint) => {
        this.pinnedServerEndpoint = endpoint;
        return endpoint;
      },
      (error) => {
        // Let a later request try again, e.g. after a transient DNS failure.
        this.serverEndpointSelection = undefined;
        throw error;
      },
    );
    return this.serverEndpointSelection;
  }

  /**
   * UDP: resolve the configured server in the bound socket's family; a udp4
   * socket cannot send to an IPv6 answer. TCP/TLS: use the peer the socket
   * actually connected to. Looking the hostname up again could return a
   * different A/AAAA record, and responses from the real peer would then be
   * dropped as coming from an unexpected address.
   */
  private async resolveServerEndpoint(): Promise<Address> {
    const transport = this.transport;
    if (!isStreamTransport(transport)) {
      return resolveRequestAddress(this.server, transport.addressFamily ?? 0);
    }
    if (transport.remoteAddress) {
      return transport.remoteAddress;
    }
    if (
      transport instanceof TcpTransport ||
      transport instanceof TlsTransport
    ) {
      throw new Error(`${transport.type} transport has no remote address`);
    }
    // A custom stream transport that does not report its peer: fall back to
    // a lookup with no family preference.
    return resolveRequestAddress(this.server);
  }

  /**
   * Send a request and follow the long-term credential mechanism of
   * RFC 8489 §9.2.5: a 401 (Unauthenticated) or 438 (Stale Nonce) that
   * allows it (see credentialRetryOf) is retried once with the new realm and
   * nonce; any other error, or a second challenge, is thrown. The allocation's
   * realm, nonce and integrity key change only when a retry is made; a retry
   * under a new realm adopts them only once the server accepted it.
   */
  async requestWithRetry(
    request: Message,
    addr: Address,
    signal?: AbortSignal,
  ): Promise<[Message, Address]> {
    try {
      return await this.request(request, addr, undefined, { signal });
    } catch (error) {
      if (error instanceof TransactionFailed == false) {
        log("requestWithRetry error", error);
        throw error;
      }

      // request() signed the request with the credentials of that moment.
      const authenticated =
        request.attributesKeys.includes("MESSAGE-INTEGRITY") ||
        request.attributesKeys.includes("MESSAGE-INTEGRITY-SHA256");
      const sentRealm: string | undefined = authenticated
        ? request.getAttributeValue("REALM")
        : undefined;
      const decision = credentialRetryDecisionOf(
        error.response,
        { authenticated, realm: sentRealm },
        this.realm,
      );
      if (!("retry" in decision)) {
        log("no credential retry", error.str, decision.reason);
        throw error;
      }
      const { retry } = decision;
      log("retry with nonce", error.str, {
        signedError: !(error instanceof TransactionChallenge),
      });

      // A 438 without PASSWORD-ALGORITHMS keeps the negotiated algorithm.
      const passwordAlgorithm =
        retry.passwordAlgorithm ??
        (error.response.getAttributeValue("ERROR-CODE")?.[0] === 438
          ? this.passwordAlgorithm
          : undefined);
      const integrityKey = makeLongTermKey(
        passwordAlgorithm?.algorithm ?? PasswordAlgorithm.MD5,
        this.username,
        retry.realm,
        this.password,
      );
      request.transactionId = randomTransactionId();

      // A new realm on an authenticated request rekeys the whole allocation.
      // Sign the retry with its own credentials and adopt them only once the
      // server accepted it, so concurrent failures never overwrite the shared
      // state with credentials that were rejected.
      if (authenticated && retry.realm !== sentRealm) {
        const credentials = {
          realm: retry.realm,
          nonce: retry.nonce,
          integrityKey,
          passwordAlgorithm,
        };
        const result = await this.request(
          request,
          this.server,
          undefined,
          { signal },
          undefined,
          credentials,
        );
        this.nonce = credentials.nonce;
        this.realm = credentials.realm;
        this.integrityKey = credentials.integrityKey;
        this.passwordAlgorithm = credentials.passwordAlgorithm;
        return result;
      }

      this.nonce = retry.nonce;
      this.realm = retry.realm;
      this.integrityKey = integrityKey;
      this.passwordAlgorithm = passwordAlgorithm;
      return await this.request(request, this.server, undefined, { signal });
    }
  }

  /**
   * Relay `data` to the peer `addr` (ChannelData, else a Send indication).
   * `options.confirm` waits for the datagram's send error (a STUN check,
   * see `onAllocationLost`); application data is confirmed only as a sample
   * (`DataSendConfirmation`), for speed.
   */
  async sendData(data: Buffer, addr: Address, options?: TransportSendOptions) {
    if (!options?.confirm && this.dataConfirmation.due()) {
      options = { ...options, confirm: true };
    }
    let channel: TurnChannel | undefined;
    try {
      channel = await this.getChannel(addr);
    } catch (e) {
      // Keep original ChannelBind error for diagnostics (403/438/timeout).
      log("channelBind error; falling back to Send Indication", e);
    }

    if (!channel) {
      await this.getPermission(addr);
      const indicate = new Message(methods.SEND, classes.INDICATION)
        .setAttribute("DATA", data)
        .setAttribute("XOR-PEER-ADDRESS", addr);

      await this.sendStun(indicate, await this.serverDestination());
      return;
    }

    await this.send(
      encodeChannelData(channel.number, data),
      await this.serverDestination(),
      options,
    );
  }

  /**
   * Ensure a CreatePermission exists for the peer IP.
   * Peer failures are isolated: a rejection for peer A does not poison peer B.
   */
  async getPermission(addr: Address) {
    const key = permissionKey(addr);

    if (this.permissionByAddr[key]) {
      return;
    }

    const existing = this.creatingPermissionByAddr.get(key);
    if (existing) {
      return existing;
    }

    const operation = this.permissionQueue.then(async () => {
      // Another caller may have succeeded while we waited on the queue.
      if (this.permissionByAddr[key]) {
        return;
      }

      await this.createPermission(addr);
      // Cache only after successful CreatePermission.
      this.permissionByAddr[key] = true;
    });

    // Do not let rejection poison subsequent peers on the shared queue.
    this.permissionQueue = operation.then(
      () => undefined,
      () => undefined,
    );

    this.creatingPermissionByAddr.set(key, operation);

    try {
      await operation;
    } catch (error) {
      log("createPermission error", error);
      throw error;
    } finally {
      if (this.creatingPermissionByAddr.get(key) === operation) {
        this.creatingPermissionByAddr.delete(key);
      }
    }
  }

  /**
   * Ensure a ChannelBind exists for the peer transport address.
   * Peer failures are isolated; concurrent same-peer calls share one Promise.
   */
  async getChannel(addr: Address): Promise<TurnChannel> {
    const key = channelKey(addr);

    const existing = this.channelBindingByAddr.get(key);
    if (existing) {
      return existing;
    }

    // Fast path: bound and not due for refresh.
    const cached = this.channelByAddr[key];
    const now = int(Date.now() / 1000);
    if (cached && cached.refreshAt > now) {
      return cached;
    }

    const operation = this.channelBindQueue.then(() =>
      this.ensureChannel(addr),
    );

    // Do not let rejection poison subsequent peers on the shared queue.
    this.channelBindQueue = operation.then(
      () => undefined,
      () => undefined,
    );

    this.channelBindingByAddr.set(key, operation);

    try {
      return await operation;
    } catch (error) {
      log("channelBind error", error);
      throw error;
    } finally {
      if (this.channelBindingByAddr.get(key) === operation) {
        this.channelBindingByAddr.delete(key);
      }
    }
  }

  /**
   * Create or refresh a channel for addr. Provisional mapping is installed
   * before the request so early ChannelData can be decoded; only a failed
   * *initial* bind rolls the mapping back. Failed channel numbers are never
   * reused.
   */
  private async ensureChannel(addr: Address): Promise<TurnChannel> {
    const key = channelKey(addr);
    const now = int(Date.now() / 1000);

    let channel = this.channelByAddr[key];
    if (channel && channel.refreshAt > now) {
      return channel;
    }

    const isNew = !channel;

    if (!channel) {
      channel = {
        number: this.channelNumber++,
        address: addr,
        refreshAt: 0,
      };
      // Provisional mapping for ChannelData that may arrive before success.
      this.channelByAddr[key] = channel;
      this.addrByChannel[channel.number] = addr;
    }

    try {
      await this.channelBind(channel.number, addr);
      channel.refreshAt = int(Date.now() / 1000) + this.channelRefreshTime;
      log(isNew ? "channelBind" : "channelBind refresh", channel);
      return channel;
    } catch (error) {
      if (isNew) {
        // Roll back provisional mapping only for a failed initial bind.
        delete this.channelByAddr[key];
        delete this.addrByChannel[channel.number];
        // Do not reuse the channel number (no channelNumber--).
      }
      throw error;
    }
  }

  private async channelBind(channelNumber: number, addr: Address) {
    const request = new Message(methods.CHANNEL_BIND, classes.REQUEST);
    request
      .setAttribute("CHANNEL-NUMBER", channelNumber)
      .setAttribute("XOR-PEER-ADDRESS", addr);
    const [response] = await this.requestWithRetry(request, this.server);
    if (response.messageMethod !== methods.CHANNEL_BIND) {
      throw new Error("should be CHANNEL_BIND");
    }
  }

  async sendStun(message: Message, addr: Address) {
    await this.send(message.bytes, addr, { confirm: true }, message);
  }

  /**
   * Release the client. Its transactions, refresh timer and data end at once.
   * An allocation the server may still hold is then deleted with a Refresh of
   * LIFETIME 0 (RFC 8656 §8.1), so the same 5-tuple can allocate again, and
   * the socket closes when the server answered, the request could not be
   * sent, or after 500 ms at most. The deletion is best effort: its failure
   * does not reject. Every call shares the first one's completion.
   *
   * Known constraint: an allocation whose Allocate response was not processed
   * before `close()` is not deleted; the server keeps it until it expires.
   */
  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown() {
    this.closed = true;
    // An allocation, refresh or ChannelBind still waiting settles now.
    for (const transaction of Object.values(this.transactions)) {
      transaction.cancel();
    }
    this.refreshHandle?.resolve?.();
    try {
      if (
        this.allocationExpiresAt !== undefined &&
        Date.now() < this.allocationExpiresAt &&
        !this.transport.closed
      ) {
        await this.releaseAllocation();
      }
    } finally {
      try {
        await this.transport.close();
      } finally {
        this.onAllocationLost.complete();
      }
    }
  }

  /** Delete the allocation on the server (see `close()`); never rejects. */
  private async releaseAllocation() {
    this.allocationExpiresAt = undefined;
    const request = new Message(methods.REFRESH, classes.REQUEST).setAttribute(
      "LIFETIME",
      0,
    );
    this.releaseRequest = request;
    // Not AbortSignal.timeout(): its timer cannot be cleared.
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(),
      ALLOCATION_RELEASE_TIMEOUT_MS,
    );
    try {
      await this.requestWithRetry(request, this.server, deadline.signal);
      log("allocation released");
    } catch (error) {
      // RFC 8656 §8.3: a 437 to a deletion is a success, the server has no
      // such allocation (e.g. the response to an earlier transmission was lost).
      if (isAllocationMismatch(error)) log("allocation already released");
      else log("failed to release the allocation", error);
    } finally {
      clearTimeout(timer);
      this.releaseRequest = undefined;
    }
  }
}

export interface TurnClientConfig {
  address: Address;
  username: string;
  password: string;
}
export interface TurnClientOptions {
  lifetime?: number;
  ssl?: boolean;
  transport?: "udp" | "tcp" | "tls";
  tlsOptions?: TlsConnectionOptions;
  portRange?: [number, number];
  interfaceAddresses?: InterfaceAddresses;
  /** Maximum time to wait for TCP/TLS connection establishment, in milliseconds. */
  connectTimeoutMs?: number;
  /**
   * Preferred IP family of the UDP socket, applied only when the server
   * address is a hostname. Ignored for an IP literal server address, whose
   * own family always selects the socket. Defaults to 4.
   */
  udpFamily?: 4 | 6;
  /**
   * Requested OS receive buffer size (`SO_RCVBUF`) of the UDP socket, in
   * bytes (an integer from 1 to 2147483647, else a `RangeError`). Applied only
   * with `transport: "udp"`. Unset keeps the OS default; the OS may clamp or
   * refuse the value (see `UdpTransportOptions.recvBufferSize`).
   */
  udpRecvBufferSize?: number;
  /** As `udpRecvBufferSize`, for the send buffer (`SO_SNDBUF`). */
  udpSendBufferSize?: number;
  /**
   * Aborting it while the TCP/TLS connection is established or the
   * allocation runs closes the client (its socket and transactions) and
   * rejects with `TransactionCancelled`, without waiting for
   * `connectTimeoutMs`.
   */
  signal?: AbortSignal;
}

/**
 * Select the UDP socket type for a TURN server.
 * Precedence: IP literal family > udpFamily > 4.
 * An IP literal fixes the destination family, so a conflicting udpFamily is
 * ignored (and logged) rather than making the server unreachable.
 */
function selectTurnUdpSocketType(
  address: Address,
  udpFamily: 4 | 6 | undefined,
): "udp4" | "udp6" {
  const literalFamily = isIP(address[0]);
  if (literalFamily === 4 || literalFamily === 6) {
    if (udpFamily && udpFamily !== literalFamily) {
      log("udpFamily ignored for IP literal TURN server", {
        address,
        udpFamily,
        literalFamily,
      });
    }
    return literalFamily === 6 ? "udp6" : "udp4";
  }
  return (udpFamily ?? 4) === 6 ? "udp6" : "udp4";
}

export async function createTurnClient(
  { address, username, password }: TurnClientConfig,
  {
    lifetime,
    portRange,
    interfaceAddresses,
    ssl,
    tlsOptions,
    transport: transportType,
    connectTimeoutMs,
    udpFamily,
    udpRecvBufferSize,
    udpSendBufferSize,
    signal,
  }: TurnClientOptions = {},
) {
  lifetime ??= DEFAULT_ALLOCATION_LIFETIME;
  transportType ??= ssl ? "tls" : "udp";
  // The signal also aborts a TCP/TLS connect still in progress, so a closed
  // owner does not keep the socket until connectTimeoutMs.
  const streamOptions = { connectTimeoutMs, signal };
  let transport: Transport;
  try {
    transport =
      transportType === "udp"
        ? await UdpTransport.init(selectTurnUdpSocketType(address, udpFamily), {
            portRange,
            interfaceAddresses,
            recvBufferSize: udpRecvBufferSize,
            sendBufferSize: udpSendBufferSize,
          })
        : transportType === "tcp"
          ? await TcpTransport.init(address, streamOptions)
          : await TlsTransport.init(address, tlsOptions, streamOptions);
  } catch (error) {
    // init() already released the socket of an aborted connect.
    if (signal?.aborted) throw new TransactionCancelled();
    throw error;
  }

  const turn = new TurnProtocol(
    address,
    username,
    password,
    lifetime,
    transport,
    {
      reconnect:
        transportType === "udp"
          ? undefined
          : (alternate, alternateDomain) =>
              transportType === "tcp"
                ? TcpTransport.init(alternate, streamOptions)
                : TlsTransport.init(
                    alternate,
                    alternateTlsOptions(address, alternateDomain, tlsOptions),
                    streamOptions,
                  ),
    },
  );
  // The owner (an ICE agent) closed while the allocation runs: release the
  // socket and its retransmissions now instead of after the allocation.
  const abort = () => {
    turn
      .close()
      .catch((error) => log("failed to close aborted TURN client", error));
  };
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort, { once: true });

  try {
    if (signal?.aborted) throw new TransactionCancelled();
    await turn.connectionMade();
    if (signal?.aborted) throw new TransactionCancelled();
  } catch (error) {
    try {
      await turn.close();
    } catch (closeError) {
      log("failed to close TURN client after allocation failure", closeError);
    }
    // A redirect's reconnect the abort interrupted fails with its own error.
    throw signal?.aborted ? new TransactionCancelled() : error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
  return turn;
}

export async function createStunOverTurnClient(
  config: TurnClientConfig,
  options: TurnClientOptions = {},
) {
  const turn = await createTurnClient(config, options);
  const turnTransport = new StunOverTurnProtocol(turn);
  return turnTransport;
}

/**
 * TLS options for a connection to an ALTERNATE-SERVER (an IP literal). The
 * certificate is validated against ALTERNATE-DOMAIN when present, otherwise
 * against the name the original server would have been validated with
 * (RFC 8489 §10): `tlsOptions.servername`, else the configured host.
 */
function alternateTlsOptions(
  configured: Address,
  alternateDomain: string | undefined,
  tlsOptions: TlsConnectionOptions = {},
): TlsConnectionOptions {
  const identity = alternateDomain ?? tlsOptions.servername ?? configured[0];
  const checkServerIdentity =
    tlsOptions.checkServerIdentity ?? tls.checkServerIdentity;
  return {
    ...tlsOptions,
    // SNI cannot carry an IP literal.
    servername: isIP(identity) ? undefined : identity,
    checkServerIdentity: (_host, cert) => checkServerIdentity(identity, cert),
  };
}

/**
 * The redirect target of a 300 (Try Alternate) error response, or undefined
 * for any other error. `server` is undefined when ALTERNATE-SERVER is
 * missing.
 */
function tryAlternateOf(
  error: unknown,
  addressFamily?: number,
): { server?: Address; domain?: string } | undefined {
  if (!(error instanceof TransactionFailed)) {
    return undefined;
  }
  const [errorCode] = error.response.getAttributeValue("ERROR-CODE") ?? [];
  if (errorCode !== 300) {
    return undefined;
  }
  // A response may carry one ALTERNATE-SERVER per address family (RFC 8489
  // §10): take the first one this transport can reach, else the first.
  const servers = error.response.alternateServers;
  const reachable = servers.find(
    ([host]) => addressFamily === undefined || ipFamily(host) === addressFamily,
  );
  return {
    server: reachable ?? servers[0],
    domain: error.response.getAttributeValue("ALTERNATE-DOMAIN"),
  };
}

/** Whether `error` is a 437 (Allocation Mismatch): the server has no such allocation. */
function isAllocationMismatch(error: unknown) {
  return (
    error instanceof TransactionFailed &&
    error.response.getAttributeValue("ERROR-CODE")?.[0] === 437
  );
}

function ipFamily(host: string): number {
  return host.includes(":") ? 6 : 4;
}

export function makeIntegrityKey(
  username: string,
  realm: string,
  password: string,
) {
  return makeTurnIntegrityKey(username, realm, password);
}
