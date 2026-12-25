/*
 * C functions of the Rust library (native/rust/ffi/src/capi.rs) for packets,
 * made for the Swift package. Servers are controlled through UniFFI.
 *
 * Not to be confused with werift_native.h, the ABI of the archive below it.
 *
 * - Batches are encoded as native/schema.json defines, entries back to back.
 * - A session belongs to the thread that created it. Another thread gets
 *   WERIFTRS_WRONG_THREAD, from the free function too.
 * - Use a thread of your own: when the library hits an internal error, the
 *   calling thread stops for good.
 * - Pointers may be NULL when the length is 0. Buffers must not overlap.
 */
#ifndef WERIFTRS_H
#define WERIFTRS_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* The call failed; weriftrs_last_error has the reason. */
#define WERIFTRS_FAILED (-1)
#define WERIFTRS_WRONG_THREAD (-2)

/*
 * Copies the UTF-8 reason of the last failure on this thread when it fits.
 * Returns its length either way.
 */
size_t weriftrs_last_error(uint8_t *out, size_t capacity);

/*
 * A TURN / STUN server without I/O. A client is known by its transport and
 * address alone: connect at most one listening socket per transport, and use a
 * session of its own for every other one.
 */
typedef struct WeriftrsTurnSession WeriftrsTurnSession;

/* Takes an encoded TurnConfig. Returns NULL on failure. */
WeriftrsTurnSession *weriftrs_turn_new(const uint8_t *config, size_t config_len);

/*
 * Handles a batch of TurnInput at now_ms (a monotonic clock, never negative),
 * then the timer when it is due. Returns the size of the waiting TurnOutput
 * batch, or a negative code. When the size is larger than out_capacity nothing
 * was copied: call weriftrs_turn_take with a larger buffer. After a failure the outputs of
 * the inputs before it wait there as well.
 */
int64_t weriftrs_turn_step(WeriftrsTurnSession *session, double now_ms,
                           const uint8_t *inputs, size_t inputs_len,
                           uint8_t *out, size_t out_capacity);

/* Copies the waiting outputs when they fit. Returns their size either way. */
int64_t weriftrs_turn_take(WeriftrsTurnSession *session, uint8_t *out,
                           size_t capacity);

/*
 * When to call weriftrs_turn_step even without an input, on the clock of
 * now_ms; infinity when there is nothing to wait for, negative on failure.
 */
double weriftrs_turn_next_timeout(WeriftrsTurnSession *session);

/* Returns 0, or WERIFTRS_WRONG_THREAD and keeps the session. */
int64_t weriftrs_turn_free(WeriftrsTurnSession *session);

/* SRTP / SRTCP of one DTLS-SRTP association, both directions. */
typedef struct WeriftrsSrtpSession WeriftrsSrtpSession;

#define WERIFTRS_SRTP_AES128_CM_HMAC_SHA1_80 1
#define WERIFTRS_SRTP_AEAD_AES_128_GCM 7

#define WERIFTRS_SRTP_PROTECT_RTP 0
#define WERIFTRS_SRTP_UNPROTECT_RTP 1
#define WERIFTRS_SRTP_PROTECT_RTCP 2
#define WERIFTRS_SRTP_UNPROTECT_RTCP 3

/* Room a packet needs behind it to be protected. */
#define WERIFTRS_SRTP_MAX_OVERHEAD 20

/* Why one packet was refused, in place of its length. */
#define WERIFTRS_SRTP_FAILED (-1) /* malformed, or not authentic */
#define WERIFTRS_SRTP_REPLAYED (-2)
#define WERIFTRS_SRTP_KEY_EXHAUSTED (-3) /* protecting only: new keys needed */
#define WERIFTRS_SRTP_NO_ROOM (-4)

/*
 * keys: local master key (16 bytes) and salt (14 bytes for AES-CM, 12 for
 * GCM), then the remote ones. Wipe them after the call. Returns NULL on
 * failure.
 */
WeriftrsSrtpSession *weriftrs_srtp_new(uint32_t profile, const uint8_t *keys,
                                       size_t keys_len);

/*
 * Runs one operation on count packets in place, one after another. Packet i is
 * at packets + i * stride and has lengths[i] bytes; protecting needs
 * WERIFTRS_SRTP_MAX_OVERHEAD more in its stride. Each length becomes the new
 * one or a WERIFTRS_SRTP_* reason. Do not use the bytes of a refused packet.
 * Returns how many succeeded, or a negative code when nothing was done.
 */
int64_t weriftrs_srtp_process(WeriftrsSrtpSession *session, uint32_t operation,
                              uint8_t *packets, size_t packets_len,
                              size_t stride, int32_t *lengths, size_t count);

/* Returns 0, or WERIFTRS_WRONG_THREAD and keeps the session. */
int64_t weriftrs_srtp_free(WeriftrsSrtpSession *session);

#ifdef __cplusplus
}
#endif

#endif
