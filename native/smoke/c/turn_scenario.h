#ifndef TURN_SCENARIO_H
#define TURN_SCENARIO_H

#include <math.h>
#include <stdint.h>

enum turn_call {
  CLIENT_DATA,
  CLIENT_CLOSED,
  RELAY_PACKET,
  RELAY_BOUND,
  RELAY_BIND_FAILED,
  TIMER,
};

/* One recorded call and what it gave on Node.js. */
struct turn_step {
  const char *note;
  enum turn_call call;
  double id; /* 0: the scenario's session */
  double now;
  uint32_t transport;
  const char *ids[2];
  const char *addr;
  uint32_t port;
  const uint8_t *data;
  int64_t data_len;
  double code;
  const uint8_t *outputs; /* every output, back to back */
  int64_t outputs_len;
  double timeout;
};

#endif
