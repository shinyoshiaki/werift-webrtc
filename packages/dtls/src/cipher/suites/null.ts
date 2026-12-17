// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { createNULLKeyExchange } from "../key-exchange";
import Cipher from "./abstract";

/**
 * Default passthrough cipher.
 */
export default class NullCipher extends Cipher {
  /**
   * @class NullCipher
   */
  constructor() {
    super();

    this.name = "NULL_NULL_NULL"; // key, mac, hash
    this.blockAlgorithm = undefined;
    this.kx = createNULLKeyExchange();
    this.hashAlgorithm = "NULL";
  }

  // The signatures match the base class: scriptc --lib (Sans-I/O build)
  // rejects overrides with a different parameter list.

  /**
   * Encrypts data (passthrough).
   * @param args `(session, data)`; returns `data` as is.
   */
  encrypt(...args: any): Buffer {
    return args[1];
  }

  /**
   * Decrypts data (passthrough).
   * @param args `(session, data)`; returns `data` as is.
   */
  decrypt(...args: any): Buffer {
    return args[1];
  }
}
