// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { DtlsAlert } from "../alert";
import { Alert } from "../handshake/message/alert";
import { DtlsVersion, normalizeProtocolVersions } from "../version";
import { alertDescName, ContentType } from "./const";
import { FragmentedHandshake } from "./message/fragment";
import { DtlsPlaintext } from "./message/plaintext";

/** The association state {@link parsePlainText} reads (`DtlsContext` has it). */
export interface Dtls12ReceiveState {
  readonly options: { protocolVersions?: readonly DtlsVersion[] };
  readonly sessionId: string;
  /** Write epoch of this side. */
  readonly epoch: number;
  /** Highest epoch of an authenticated record; advanced by the parser. */
  remoteEpoch: number;
}

/** The record protection {@link parsePlainText} needs (`CipherContext` has it). */
export interface Dtls12RecordOpener {
  decryptPacket(pkt: DtlsPlaintext): Buffer;
}

type Log = (
  sessionId: string,
  message: string,
  detail?: unknown,
  extra?: unknown,
) => void;

/** Optional debug output of {@link parsePlainText}. */
export interface Dtls12ReceiveLogs {
  log?: Log;
  err?: Log;
}

/** Whether the association offers DTLS 1.3 (dual-version probing). */
function offersDtls13(dtls: Dtls12ReceiveState): boolean {
  return normalizeProtocolVersions(dtls.options.protocolVersions).includes(
    DtlsVersion.V1_3,
  );
}

/** DTLS record header: type(1) version(2) epoch(2) sequence(6) length(2). */
const recordHeaderLength = 13;

/**
 * Split a datagram into its records. A truncated record (shorter than its
 * header or its length field) ends the datagram: the records before it are
 * kept, the rest is discarded (RFC 6347 §4.1.2.1: invalid records are
 * silently discarded).
 */
export const parsePacket = (data: Buffer) => {
  let start = 0;
  const packets: DtlsPlaintext[] = [];
  while (data.length - start >= recordHeaderLength) {
    const fragmentLength = data.readUInt16BE(start + 11);
    if (data.length < start + recordHeaderLength + fragmentLength) {
      break;
    }
    const packet = DtlsPlaintext.deSerialize(
      start === 0 ? data : data.subarray(start),
    );
    packets.push(packet);

    start += recordHeaderLength + fragmentLength;
  }

  return packets;
};

/** @internal */
export const parsePlainTextRecord = (
  dtls: Dtls12ReceiveState,
  cipher: Dtls12RecordOpener,
  plain: DtlsPlaintext,
  logs: Dtls12ReceiveLogs = {},
): {
  type: ContentType;
  data: any;
}[] => {
  const contentType = plain.recordLayerHeader.contentType;

  switch (contentType) {
    case ContentType.changeCipherSpec: {
      logs.log?.(dtls.sessionId, "change cipher spec");
      return [
        {
          type: ContentType.changeCipherSpec,
          data: undefined,
        },
      ];
    }
    case ContentType.handshake: {
      let raw = plain.fragment;
      try {
        if (plain.recordLayerHeader.epoch > 0) {
          logs.log?.(dtls.sessionId, "decrypt handshake");
          raw = cipher.decryptPacket(plain);
          dtls.remoteEpoch = Math.max(
            dtls.remoteEpoch,
            plain.recordLayerHeader.epoch,
          );
        }
      } catch (error) {
        logs.err?.(dtls.sessionId, "decrypt failed", error);
        throw error;
      }
      try {
        let start = 0;
        const handshakes: { type: ContentType; data: any }[] = [];
        while (raw.length > start) {
          const handshake = FragmentedHandshake.deSerialize(
            raw.subarray(start),
          );
          handshakes.push({ type: ContentType.handshake, data: handshake });
          start += handshake.fragment_length + 12;
        }

        return handshakes;
      } catch (error) {
        logs.err?.(dtls.sessionId, "decSerialize failed", error, raw);
        throw error;
      }
    }
    case ContentType.applicationData: {
      const data = cipher.decryptPacket(plain);
      dtls.remoteEpoch = Math.max(
        dtls.remoteEpoch,
        plain.recordLayerHeader.epoch,
      );
      return [{ type: ContentType.applicationData, data }];
    }
    case ContentType.alert: {
      // Older record epochs cannot carry lifecycle alerts after authenticated
      // protected traffic has advanced the peer epoch.
      const epoch = plain.recordLayerHeader.epoch;
      if (epoch < dtls.remoteEpoch) {
        throw new Error("alert from a stale epoch");
      }
      let raw = plain.fragment;
      if (epoch > 0) {
        try {
          raw = cipher.decryptPacket(plain);
          dtls.remoteEpoch = Math.max(dtls.remoteEpoch, epoch);
        } catch (error) {
          // During dual-version probing (this side offers DTLS 1.3), epoch>0
          // may be a structurally valid pre-key alert; retain that
          // compatibility only before local keys. A DTLS 1.2-only
          // association discards a record that fails to decrypt
          // (RFC 6347 §4.1.2.1).
          if (dtls.epoch > 0 || !offersDtls13(dtls)) throw error;
          raw = plain.fragment;
        }
      }
      if (raw.length < 2) throw new Error("malformed alert record");
      const alerts: { type: ContentType; data: DtlsAlert }[] = [];
      for (let start = 0; start + 2 <= raw.length; start += 2) {
        const alert = Alert.deSerialize(raw.subarray(start, start + 2));
        logs.err?.(
          dtls.sessionId,
          "ContentType.alert",
          alert,
          alertDescName(alert.description),
        );
        alerts.push({
          type: ContentType.alert,
          data: { level: alert.level, description: alert.description },
        });
      }
      if (raw.length % 2 !== 0) {
        logs.err?.(
          dtls.sessionId,
          "drop a partial alert at the end of the record",
        );
      }
      return alerts;
    }
    default: {
      // Unknown content type: nothing to deliver (RFC 6347 §4.1.2.1).
      return [];
    }
  }
};

export const parsePlainText =
  (
    dtls: Dtls12ReceiveState,
    cipher: Dtls12RecordOpener,
    logs: Dtls12ReceiveLogs = {},
  ) =>
  (plain: DtlsPlaintext) =>
    parsePlainTextRecord(dtls, cipher, plain, logs);
