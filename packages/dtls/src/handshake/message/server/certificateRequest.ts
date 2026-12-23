// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type {
  HashAlgorithms,
  SignatureAlgorithms,
} from "../../../cipher/const";
import { binaryData } from "../../../imports/commonSansIo";
import { FragmentedHandshake } from "../../../record/message/fragment";
import type { Handshake } from "../../../typings/domain";
import {
  ClientCertificateType,
  DistinguishedName,
  SignatureHashAlgorithm,
} from "../../binary";
import { HandshakeType } from "../../const";

const { decode, encode, types } = binaryData;

// 7.4.4.  Certificate Request

export class ServerCertificateRequest implements Handshake {
  public certificateTypes: number[];
  public signatures: {
    hash: HashAlgorithms;
    signature: SignatureAlgorithms;
  }[];
  public authorities: number[];

  msgType: HandshakeType = HandshakeType.certificate_request_13;
  messageSeq?: number;
  static readonly spec = {
    certificateTypes: types.array(ClientCertificateType, types.uint8, "bytes"),
    signatures: types.array(SignatureHashAlgorithm, types.uint16be, "bytes"),
    authorities: types.array(DistinguishedName, types.uint16be, "bytes"),
  };

  constructor(
    certificateTypes: number[],
    signatures: {
      hash: HashAlgorithms;
      signature: SignatureAlgorithms;
    }[],
    authorities: number[],
  ) {
    this.certificateTypes = certificateTypes;
    this.signatures = signatures;
    this.authorities = authorities;
  }

  static createEmpty() {
    return new ServerCertificateRequest(
      undefined as any,
      undefined as any,
      undefined as any,
    );
  }

  static deSerialize(buf: Buffer) {
    return new ServerCertificateRequest(
      //@ts-expect-error
      ...Object.values(decode(buf, ServerCertificateRequest.spec)),
    );
  }

  serialize() {
    return encode(this, ServerCertificateRequest.spec);
  }

  toFragment() {
    const body = this.serialize();
    return new FragmentedHandshake(
      this.msgType,
      body.length,
      this.messageSeq!,
      0,
      body.length,
      body,
    );
  }
}
