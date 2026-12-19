import { deserializeUint16BE, serializeTransportWideCC } from "../../../packages/rtp/src/rtp/headerExtension.ts";
import { ProtectionProfileAes128CmHmacSha1_80, ProtectionProfileAeadAes128Gcm } from "../../../packages/rtp/src/srtp/const.ts";
import type { SrtpAeadSealed, SrtpAesProvider } from "../../../packages/rtp/src/srtp/cipher/provider.ts";
import { Context } from "../../../packages/rtp/src/srtp/context/context.ts";
import { CipherAesCtr } from "../../../packages/rtp/src/srtp/cipher/ctr.ts";
import { CipherAesGcm } from "../../../packages/rtp/src/srtp/cipher/gcm.ts";
/**
 * NOT AES: a keyed XOR stand-in so the facade can drive the SRTP contexts and
 * ciphers through `SrtpAesProvider`. A native host supplies real AES-128
 * (ECB / CTR / GCM) the same way; scriptc 0.6.0 cannot lower
 * `createCipheriv` (SC4005).
 */
class FacadeXorAes implements SrtpAesProvider {
  ecbEncryptBlock(key: Buffer, block: Buffer): Buffer {
    const out = Buffer.alloc(block.length);
    for (let i = 0; i < block.length; i++) {
      out[i] = block[i] ^ key[i % key.length];
    }
    return out;
  }

  ctr(key: Buffer, counter: Buffer, data: Buffer): Buffer {
    const stream = this.ecbEncryptBlock(key, counter);
    const out = Buffer.alloc(data.length);
    for (let i = 0; i < data.length; i++) {
      out[i] = data[i] ^ stream[i % stream.length];
    }
    return out;
  }

  gcmSeal(key: Buffer, iv: Buffer, aad: Buffer, plaintext: Buffer): SrtpAeadSealed {
    const ciphertext = this.ctr(key, iv, plaintext);
    return { ciphertext, tag: this.tag(key, aad, ciphertext) };
  }

  gcmOpen(
    key: Buffer,
    iv: Buffer,
    aad: Buffer,
    ciphertext: Buffer,
    tag: Buffer,
  ): Buffer | undefined {
    if (Buffer.compare(this.tag(key, aad, ciphertext), tag) !== 0) {
      return undefined;
    }
    return this.ctr(key, iv, ciphertext);
  }

  private tag(key: Buffer, aad: Buffer, ciphertext: Buffer): Buffer {
    const tag = Buffer.alloc(16);
    for (let i = 0; i < aad.length; i++) tag[i % 16] ^= aad[i];
    for (let i = 0; i < ciphertext.length; i++) tag[(i + 7) % 16] ^= ciphertext[i];
    return this.ecbEncryptBlock(key, tag);
  }
}

export function tw(seq: number): number { return deserializeUint16BE(serializeTransportWideCC(seq)); }
export function probe(k: Uint8Array): Uint8Array { const key = Buffer.from(k); return new Context(key, key, ProtectionProfileAes128CmHmacSha1_80, new FacadeXorAes()).srtpSessionKey; }
