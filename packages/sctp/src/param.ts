// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

// This parameter is used by the sender to request the reset of some or
// all outgoing streams.
//  0                   1                   2                   3
//  0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |     Parameter Type = 13       | Parameter Length = 16 + 2 * N |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |           Re-configuration Request Sequence Number            |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |           Re-configuration Response Sequence Number           |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |                Sender's Last Assigned TSN                     |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |  Stream Number 1 (optional)   |    Stream Number 2 (optional) |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// /                            ......                             /
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |  Stream Number N-1 (optional) |    Stream Number N (optional) |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+

export class OutgoingSSNResetRequestParam {
  public requestSequence: number;
  public responseSequence: number;
  public lastTsn: number;
  public streams: number[];

  static type = 13; // Outgoing SSN Reset Request Parameter

  constructor(
    requestSequence: number,
    responseSequence: number,
    lastTsn: number,
    streams: number[],
  ) {
    this.requestSequence = requestSequence;
    this.responseSequence = responseSequence;
    this.lastTsn = lastTsn;
    this.streams = streams;
  }

  get type() {
    return OutgoingSSNResetRequestParam.type;
  }

  get bytes() {
    // !LLL — requestSequence / responseSequence / lastTsn (big-endian uint32)
    const data = Buffer.allocUnsafe(12);
    data.writeUInt32BE(this.requestSequence, 0);
    data.writeUInt32BE(this.responseSequence, 4);
    data.writeUInt32BE(this.lastTsn, 8);

    return Buffer.concat([
      data,
      ...this.streams.map((stream) => {
        const buf = Buffer.allocUnsafe(2);
        buf.writeUInt16BE(stream, 0);
        return buf;
      }),
    ]);
  }

  static parse(data: Buffer) {
    const requestSequence = data.readUInt32BE(0);
    const responseSequence = data.readUInt32BE(4);
    const lastTsn = data.readUInt32BE(8);
    const stream: number[] = [];

    for (let pos = 12; pos < data.length; pos += 2) {
      stream.push(data.readUInt16BE(pos));
    }

    return new OutgoingSSNResetRequestParam(
      requestSequence,
      responseSequence,
      lastTsn,
      stream,
    );
  }
}

export class StreamAddOutgoingParam {
  public requestSequence: number;
  public newStreams: number;

  static type = 17; // Add Outgoing Streams Request Parameter

  constructor(requestSequence: number, newStreams: number) {
    this.requestSequence = requestSequence;
    this.newStreams = newStreams;
  }

  get type() {
    return StreamAddOutgoingParam.type;
  }

  get bytes() {
    // !LHH — requestSequence / newStreams / reserved
    const buf = Buffer.allocUnsafe(8);
    buf.writeUInt32BE(this.requestSequence, 0);
    buf.writeUInt16BE(this.newStreams, 4);
    buf.writeUInt16BE(0, 6);
    return buf;
  }

  static parse(data: Buffer) {
    const requestSequence = data.readUInt32BE(0);
    const newStreams = data.readUInt16BE(4);
    return new StreamAddOutgoingParam(requestSequence, newStreams);
  }
}

// This parameter is used by the receiver of a Re-configuration Request
// Parameter to respond to the request.
//
// 0                   1                   2                   3
// 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |     Parameter Type = 16       |      Parameter Length         |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |         Re-configuration Response Sequence Number             |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |                            Result                             |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |                   Sender's Next TSN (optional)                |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
// |                  Receiver's Next TSN (optional)               |
// +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+

// RFC 6525 §4.4 Result values.
export const reconfigResult = {
  SuccessNothingToDo: 0,
  ReconfigResultSuccessPerformed: 1,
  Denied: 2,
  ErrorWrongSSN: 3,
  ErrorRequestAlreadyInProgress: 4,
  BadSequenceNumber: 5,
  InProgress: 6,
} as const;
export type ReconfigResult =
  (typeof reconfigResult)[keyof typeof reconfigResult];

export class ReconfigResponseParam {
  public responseSequence: number;
  public result: ReconfigResult;

  static type = 16; // Re-configuration Response Parameter
  constructor(responseSequence: number, result: ReconfigResult) {
    this.responseSequence = responseSequence;
    this.result = result;
  }

  get type() {
    return ReconfigResponseParam.type;
  }

  get bytes() {
    // !LL — responseSequence / result
    const buf = Buffer.allocUnsafe(8);
    buf.writeUInt32BE(this.responseSequence, 0);
    buf.writeUInt32BE(this.result, 4);
    return buf;
  }

  static parse(data: Buffer) {
    const requestSequence = data.readUInt32BE(0);
    const result = data.readUInt32BE(4);
    return new ReconfigResponseParam(requestSequence, result as ReconfigResult);
  }
}

export type StreamParam =
  | OutgoingSSNResetRequestParam
  | StreamAddOutgoingParam
  | ReconfigResponseParam;

export type StreamParamType =
  | typeof OutgoingSSNResetRequestParam
  | typeof StreamAddOutgoingParam
  | typeof ReconfigResponseParam;

export const RECONFIG_PARAM_BY_TYPES: { [type: number]: StreamParamType } = {
  13: OutgoingSSNResetRequestParam, // Outgoing SSN Reset Request Parameter
  16: ReconfigResponseParam, // Re-configuration Response Parameter
  17: StreamAddOutgoingParam, // Add Outgoing Streams Request Parameter
};
