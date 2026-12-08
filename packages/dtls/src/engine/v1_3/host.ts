import type { ClientHello } from "../../handshake/message/client/hello";
import type { TransportSendOptions } from "../../imports/common";
/**
 * Host object for DTLS 1.3 flight / record functions (`this` parameter).
 *
 * {@link Dtls13Connection} extends {@link Dtls13ConnectionBase} (single level)
 * and assigns these methods from the flight/record modules. Functions must not
 * form another class inheritance chain.
 */
import type { FragmentedHandshake } from "../../record/message/fragment";
import type { EpochProtection } from "../../record/v1_3/record";
import type { Extension } from "../../typings/domain";
import type { Dtls13ConnectionBase } from "./connection-base";
import type { Epoch0RecordSequenceSource } from "./epoch0-record-sequence";

/** True when an async receive continuation belongs to an obsolete carrier generation. */
export function isStaleRxGeneration(
  host: Pick<Dtls13ConnectionBase, "expectedRxGeneration">,
  acceptedGeneration?: number,
): boolean {
  if (acceptedGeneration === undefined) return false;
  const expected = host.expectedRxGeneration?.();
  return expected !== undefined && acceptedGeneration !== expected;
}

export interface Dtls13HostMethods {
  nextEpoch0RecordSequence(): number;
  /** @internal */
  useEpoch0RecordSequence(source: Epoch0RecordSequenceSource): void;
  sendHandshakeFlight(
    fragments: FragmentedHandshake[],
    epoch: number,
    retransmittable: boolean,
    dest?: [string, number],
  ): Promise<void>;
  rebuildPendingFlightFromRecords(): void;
  /** SPED: rebuild pending datagrams after path MTU shrinks (no wire send). */
  refragmentPendingFlightIfNeeded(): boolean;
  consumeSendBudget(len: number, dest?: [string, number]): boolean;
  sendWithBudget(
    record: Buffer,
    dest?: [string, number],
    sendOptions?: TransportSendOptions,
  ): Promise<boolean>;
  computeRetransmitRtoMs(): number;
  scheduleRetransmit(): void;
  doRetransmit(): Promise<void>;
  maxAckRecordsForMtu(): number;
  sendAck(opts?: { allowEmpty?: boolean }): Promise<number>;
  sendEmptyAck(): Promise<void>;
  sendFatalAlert(description: number, dest?: [string, number]): Promise<void>;
  alertDescForHandshakeError(err: Error): number;
  failAuthenticatedHandshake(
    err: Error,
    acceptedGeneration?: number,
  ): Promise<void>;
  sendProtocolVersionAlert(dest?: [string, number]): Promise<void>;
  noteHandshakeRecordForAck(epoch: number, sequenceNumber: number): boolean;
  noteReplayForAck(epoch: number, sequenceNumber: number): boolean;

  handleDatagram(
    data: Buffer,
    addr?: [string, number] | { address?: string; port?: number } | string,
    rxGeneration?: number,
  ): void | Promise<void>;
  handleDatagramAsync(
    data: Buffer,
    peerKey?: string,
    peerAddr?: [string, number],
    rxGeneration?: number,
  ): Promise<void>;
  processDatagramRecords(data: Buffer, rxGeneration?: number): Promise<void>;
  finishHandshakeRecordAck(
    epoch: number,
    sequenceNumber: number,
    acceptedGeneration?: number,
  ): Promise<void>;
  hasProtectedWriteKeys(): boolean;
  handleAck(
    content: Buffer,
    receivedEpoch: number,
    acceptedGeneration?: number,
  ): void;
  processHandshakeBytes(raw: Buffer, epoch: number): Promise<boolean>;
  enqueueHandshake(hs: FragmentedHandshake, epoch: number): Promise<void>;
  resolveEpochCandidates(low: number): EpochProtection[];
  onPlaintextRecordAsync(
    rec: {
      contentType: number;
      epoch: number;
      sequenceNumber: number;
      fragment: Buffer;
    },
    acceptedGeneration?: number,
  ): Promise<boolean>;
  onCiphertextRecordAsync(
    rec: {
      contentType: number;
      epoch: number;
      sequenceNumber: number;
      content: Buffer;
    },
    acceptedGeneration?: number,
  ): Promise<boolean>;
  handleAlert(
    fragment: Buffer,
    receivedEpoch: number,
    sequenceNumber?: number,
    acceptedGeneration?: number,
  ): void;
  isAllowedHandshake(
    msgType: number,
    epoch: number,
    messageSeq: number,
  ): boolean;
  evictExpiredFragments(): void;
  reassemble(
    hs: FragmentedHandshake,
    epoch: number,
  ): { complete: FragmentedHandshake | null; buffered: boolean };
  buildHelloRetryRequestBody(
    group: number | undefined,
    cookie?: Buffer,
  ): Buffer;
  validateClientHelloAfterHrr(
    ch1Body: Buffer,
    ch2: ClientHello,
    ch2Body: Buffer,
  ): void;

  isExpectedHandshakeType(msgType: number): boolean;
  dispatchHandshake(hs: FragmentedHandshake, epoch: number): Promise<void>;

  sendClientHello(hrrGroup?: number): Promise<void>;
  buildClientHelloExtensions(): Extension[];
  onClientHello(body: Buffer, messageSeq: number): Promise<void>;
  onServerHello(body: Buffer, messageSeq: number): Promise<void>;
  onEncryptedExtensions(body: Buffer): Promise<void>;
  onCertificateRequest(body: Buffer): Promise<void>;
  onCertificate(body: Buffer): Promise<void>;
  onCertificateVerify(body: Buffer): Promise<void>;
  onFinished(body: Buffer, epoch: number): Promise<void>;
  onServerFinished(body: Buffer, epoch: number): Promise<void>;
  onClientFinished(body: Buffer, epoch: number): Promise<void>;
  onKeyUpdate(body: Buffer): void;
  onNewSessionTicket(body: Buffer): void;
  keyUpdate(requestUpdate?: boolean): Promise<void>;
  nextAppEpoch(current: number): number;
  sendHelloRetryRequest(
    group: number | undefined,
    withCookie: boolean,
    clientHelloBody: Buffer,
    peerKeyForAttempt?: string,
  ): Promise<void>;
  sendServerFlight(): Promise<void>;
}

export type Dtls13Host = Dtls13ConnectionBase & Dtls13HostMethods;
