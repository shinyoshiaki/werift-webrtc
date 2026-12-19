// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { Context } from "./context/context";

export type SessionKeys = {
  localMasterKey: Buffer;
  localMasterSalt: Buffer;
  remoteMasterKey: Buffer;
  remoteMasterSalt: Buffer;
};

export type Config = {
  keys: SessionKeys;
  profile: number;
};

/**
 * Contexts of both directions of an SRTP / SRTCP session. `SrtpSession` /
 * `SrtcpSession` create them in `start` with their context class and AES
 * implementation (no virtual call here: scriptc --lib cannot lower an
 * abstract factory method, see docs/design/sans-io-followup-plan.md).
 */
export class Session<T extends Context> {
  localContext!: T;
  remoteContext!: T;
  onData?: (buf: Buffer) => void;
}
