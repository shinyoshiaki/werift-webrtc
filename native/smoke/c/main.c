/* Replays the recorded TURN / STUN scenario on the werift_native archive and
 * compares every result code, output byte and timer with Node.js; then carries
 * a message between two SCTP associations. */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>

#include "../../include/werift_native.h"
#include "turn_fixtures.h"

/* The library's only source of randomness here; the recording used the same
 * bytes, so nonces and transaction IDs are equal. */
ssize_t getrandom(void *buf, size_t len, unsigned int flags) {
  (void)flags;
  memset(buf, 0x42, len);
  return (ssize_t)len;
}

static void sink(void *ctx, const uint8_t *msg, size_t len, uint64_t address) {
  (void)ctx;
  (void)address;
  fprintf(stderr, "trap: %.*s\n", (int)len, (const char *)msg);
}

static const uint8_t *str(const char *s) { return (const uint8_t *)s; }

static double run(double id, const struct turn_step *s) {
  int64_t addr_len = (int64_t)strlen(s->addr);
  int64_t id0 = (int64_t)strlen(s->ids[0]);
  int64_t id1 = (int64_t)strlen(s->ids[1]);
  switch (s->call) {
    case CLIENT_DATA:
      return werift_turn_client_datagram(id, s->now, s->transport, str(s->addr), addr_len, s->port, s->data, s->data_len);
    case CLIENT_CLOSED:
      return werift_turn_client_closed(id, s->now, s->transport, str(s->addr), addr_len, s->port);
    case RELAY_PACKET:
      return werift_turn_relay_packet(id, s->now, str(s->ids[0]), id0, str(s->addr), addr_len, s->port, s->data, s->data_len);
    case RELAY_BOUND:
      return werift_turn_relay_bound(id, s->now, str(s->ids[0]), id0, str(s->ids[1]), id1, str(s->addr), addr_len, s->port);
    case RELAY_BIND_FAILED:
      return werift_turn_relay_bind_failed(id, s->now, str(s->ids[0]), id0);
    case TIMER:
      return werift_turn_timer(id, s->now);
  }
  abort();
}

#ifdef WERIFT_WITH_SCTP
/* Tags of SctpOutput in native/schema.json. */
enum { SCTP_PACKET = 2, SCTP_MESSAGE = 3 };

/* Hands the packets of both associations over until neither has output left;
 * returns how many messages equal to `text` arrived, or -1. */
static int exchange(const double pair[2], const char *text) {
  int messages = 0;
  for (int idle = 0, from = 0; idle < 2; from = 1 - from) {
    const uint8_t *out;
    int64_t len;
    werift_sctp_poll_output(pair[from], &out, &len);
    if (len == 0) {
      idle++;
      werift_reset();
      continue;
    }
    idle = 0;
    if (out[0] == SCTP_PACKET) {
      /* The library copies the input, so its own output may be passed back. */
      if (werift_sctp_packet(pair[1 - from], 1, out + 5, len - 5) != 0) return -1;
    } else if (out[0] == SCTP_MESSAGE) {
      /* tag, stream (2), PPID (4), length (4), data */
      if (len - 11 == (int64_t)strlen(text) && memcmp(out + 11, text, strlen(text)) == 0) messages++;
    }
  }
  return messages;
}

static int sctp_smoke(void) {
  /* client, port 5000, no MTU */
  const uint8_t client[] = {1, 0x13, 0x88, 0};
  const uint8_t server[] = {0, 0x13, 0x88, 0};
  const char *text = "hello over SCTP";
  const double pair[2] = {werift_sctp_new(client, sizeof client), werift_sctp_new(server, sizeof server)};
  int ok = pair[0] > 0 && pair[1] > 0;
  ok = ok && werift_sctp_start(pair[1], 0, 5000) == 0 && werift_sctp_start(pair[0], 0, 5000) == 0;
  ok = ok && exchange(pair, text) == 0;
  ok = ok && werift_sctp_send(pair[0], 1, 1, 51, true, -1, -1, str(text), (int64_t)strlen(text)) > 0;
  ok = ok && exchange(pair, text) == 1;
  for (int i = 0; i < 2; i++) {
    werift_sctp_free(pair[i]);
    ok = ok && werift_sctp_timer(pair[i], 1) == WERIFT_RESULT_UNKNOWN_SESSION;
  }
  printf("%s SCTP handshake and one message\n", ok ? "ok  " : "FAIL");
  return ok ? 0 : 1;
}
#endif

int main(void) {
  int failures = 0;
  werift_sink(sink, NULL);
  werift_init();

  const uint8_t *out;
  int64_t len;
  werift_schema_hash(&out, &len);
  if (len != (int64_t)strlen(WERIFT_SCHEMA_HASH) || memcmp(out, WERIFT_SCHEMA_HASH, (size_t)len) != 0) {
    fprintf(stderr, "schema hash mismatch\n");
    return 1;
  }
  werift_reset();

  /* A configuration cut short is refused with a message, not a trap. */
  if (werift_turn_new(turn_config, turn_config_len - 1) != 0) {
    fprintf(stderr, "truncated config was accepted\n");
    failures++;
  }
  werift_last_error(&out, &len);
  if (len == 0) {
    fprintf(stderr, "no message for the truncated config\n");
    failures++;
  }
  werift_reset();

  double session = werift_turn_new(turn_config, turn_config_len);
  size_t count = sizeof turn_steps / sizeof turn_steps[0];
  for (size_t i = 0; i < count; i++) {
    const struct turn_step *s = &turn_steps[i];
    double id = s->id != 0 ? s->id : session;
    double code = run(id, s);
    int64_t at = 0;
    int same = 1;
    for (;;) {
      werift_turn_poll_output(id, &out, &len);
      if (len == 0) break;
      if (at + len > s->outputs_len || memcmp(out, s->outputs + at, (size_t)len) != 0) same = 0;
      at += len;
    }
    werift_reset();
    double timeout = werift_turn_poll_timeout(id);
    int ok = same && at == s->outputs_len && code == s->code && timeout == s->timeout;
    printf("%s %s (result %g, %lld output bytes)\n", ok ? "ok  " : "FAIL", s->note, code, (long long)at);
    if (!ok) failures++;
  }
  werift_turn_free(session);
  if (werift_turn_timer(session, 0) != WERIFT_RESULT_UNKNOWN_SESSION) {
    fprintf(stderr, "freed session still answers\n");
    failures++;
  }
#ifdef WERIFT_WITH_SCTP
  failures += sctp_smoke();
#endif
  printf("c smoke: %zu steps, %d failure(s)\n", count, failures);
  return failures != 0;
}
