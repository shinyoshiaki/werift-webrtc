// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { StunIntegrityKey } from "../stun/message";

/** How many passwords stay prepared (local, remote, and a restart's next pair). */
const STUN_KEY_CACHE_SIZE = 4;

/**
 * The prepared STUN integrity keys of the passwords an ICE agent signs and
 * verifies with, so a connectivity or consent check does not prepare the HMAC
 * key again. Looked up by the password itself, so a changed password (an ICE
 * restart) gets a new key and the old one is evicted, never reused.
 */
export class StunKeyCache {
  private readonly keys = new Map<string, StunIntegrityKey>();

  /** The key of `password`, prepared on first use. */
  get(password: string): StunIntegrityKey {
    const cached = this.keys.get(password);
    if (cached) {
      // Most recently used last, so eviction drops the oldest password.
      this.keys.delete(password);
      this.keys.set(password, cached);
      return cached;
    }
    const key = StunIntegrityKey.fromPassword(password);
    this.keys.set(password, key);
    if (this.keys.size > STUN_KEY_CACHE_SIZE) {
      this.keys.delete(this.keys.keys().next().value!);
    }
    return key;
  }

  /** Drop every prepared key (the agent closed). */
  clear() {
    this.keys.clear();
  }
}
