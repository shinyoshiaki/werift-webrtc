/*
 * Minimal BoringSSL DTLS 1.3 echo peer for werift interop tests.
 * Uses a custom UDP BIO (BoringSSL has no BIO_new_dgram).
 *
 * Usage:
 *   dtls13_echo [options] server <port> <cert.pem> <key.pem>
 *   dtls13_echo [options] client <host> <port> <cert.pem> <key.pem>
 *
 * Options (each also readable from the environment; the flag wins):
 *   --groups <list>         SSL_CTX_set1_groups_list, colon separated
 *                           (env DTLS13_ECHO_GROUPS, default "X25519").
 *                           Example: "X25519MLKEM768:X25519".
 *   --expect-group <name>   group SSL_get_group_id must return after the
 *                           handshake: a group name ("X25519MLKEM768"), a
 *                           number ("0x11ec" / "4588") or "any"
 *                           (env DTLS13_ECHO_EXPECT_GROUP, default "X25519").
 *   --key-shares <list>     client only: SSL_set1_client_key_shares, the
 *                           groups of the initial key_share (default: BoringSSL
 *                           picks the first group plus one of the other kind).
 *   --server-preference     server only: SSL_OP_CIPHER_SERVER_PREFERENCE, so
 *                           the server picks the group by its own order (and
 *                           sends HelloRetryRequest when the client has no
 *                           share for it).
 *   --ml-dsa-44             require a peer certificate and accept only mldsa44
 *                           (0x0904) in its CertificateVerify. The certificate
 *                           chain is not verified (WebRTC compares its
 *                           fingerprint).
 *
 * After the handshake it prints one line to stderr:
 *   bssl-echo: negotiated cipher=<suite> group=<name> group_id=0x<hex> hrr=<0|1> peer_sigalg=0x<hex>
 */
#include <openssl/bio.h>
#include <openssl/err.h>
#include <openssl/ssl.h>

#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include <fcntl.h>
#include <poll.h>

typedef struct {
  int fd;
  struct sockaddr_storage peer;
  socklen_t peer_len;
  int connected;
} UdpState;

static void die_ssl(const char *msg) {
  fprintf(stderr, "bssl-echo: %s\n", msg);
  ERR_print_errors_fp(stderr);
  exit(1);
}

static int udp_new(BIO *bio) {
  UdpState *st = (UdpState *)calloc(1, sizeof(UdpState));
  if (!st) return 0;
  st->fd = -1;
  BIO_set_init(bio, 1);
  BIO_set_data(bio, st);
  return 1;
}

static int udp_free(BIO *bio) {
  if (!bio) return 0;
  UdpState *st = (UdpState *)BIO_get_data(bio);
  if (st) {
    free(st);
    BIO_set_data(bio, NULL);
  }
  BIO_set_init(bio, 0);
  return 1;
}

static int udp_read(BIO *bio, char *out, int outl) {
  UdpState *st = (UdpState *)BIO_get_data(bio);
  if (!st || st->fd < 0 || outl <= 0) return 0;
  BIO_clear_retry_flags(bio);
  struct sockaddr_storage peer;
  socklen_t plen = sizeof(peer);
  ssize_t n =
      recvfrom(st->fd, out, (size_t)outl, 0, (struct sockaddr *)&peer, &plen);
  if (n < 0) {
    if (errno == EAGAIN || errno == EWOULDBLOCK) {
      BIO_set_retry_read(bio);
    }
    return -1;
  }
  if (!st->connected) {
    st->peer = peer;
    st->peer_len = plen;
    st->connected = 1;
    connect(st->fd, (struct sockaddr *)&peer, plen);
  }
  return (int)n;
}

static int udp_write(BIO *bio, const char *in, int inl) {
  UdpState *st = (UdpState *)BIO_get_data(bio);
  if (!st || st->fd < 0 || inl <= 0) return 0;
  BIO_clear_retry_flags(bio);
  ssize_t n;
  if (st->connected) {
    n = send(st->fd, in, (size_t)inl, 0);
  } else {
    n = sendto(st->fd, in, (size_t)inl, 0, (struct sockaddr *)&st->peer,
               st->peer_len);
  }
  if (n < 0) {
    if (errno == EAGAIN || errno == EWOULDBLOCK) {
      BIO_set_retry_write(bio);
    }
    return -1;
  }
  return (int)n;
}

static long udp_ctrl(BIO *bio, int cmd, long num, void *ptr) {
  UdpState *st = (UdpState *)BIO_get_data(bio);
  switch (cmd) {
    case BIO_C_SET_FD:
      if (!st || !ptr) return 0;
      st->fd = *(int *)ptr;
      return 1;
    case BIO_C_GET_FD:
      if (!st) return -1;
      if (ptr) *(int *)ptr = st->fd;
      return st->fd;
    case BIO_CTRL_FLUSH:
      return 1;
    case BIO_CTRL_DGRAM_QUERY_MTU:
      return 1200;
    default:
      return 0;
  }
}

static BIO_METHOD *g_udp_method = NULL;

static BIO_METHOD *udp_method(void) {
  if (g_udp_method) return g_udp_method;
  g_udp_method = BIO_meth_new(BIO_TYPE_DGRAM, "udp");
  if (!g_udp_method) return NULL;
  BIO_meth_set_write(g_udp_method, udp_write);
  BIO_meth_set_read(g_udp_method, udp_read);
  BIO_meth_set_ctrl(g_udp_method, udp_ctrl);
  BIO_meth_set_create(g_udp_method, udp_new);
  BIO_meth_set_destroy(g_udp_method, udp_free);
  return g_udp_method;
}

#ifndef SSL_GROUP_X25519
#define SSL_GROUP_X25519 29
#endif

/* Harness configuration from the command line / environment. */
typedef struct {
  const char *groups;       /* SSL_CTX_set1_groups_list */
  const char *expect_group; /* name, number or "any" */
  const char *key_shares;   /* client: SSL_set1_client_key_shares, or NULL */
  int server_preference;    /* server: SSL_OP_CIPHER_SERVER_PREFERENCE */
  int ml_dsa_44;            /* mutual authentication, mldsa44 only */
} EchoConfig;

/* Group IDs the pinned BoringSSL knows, for name <-> ID lookups. */
static const uint16_t kKnownGroups[] = {23, 24, 25, 29, 0x11ec, 0x0202};

/* Parses a group name ("X25519MLKEM768") or number ("0x11ec", "4588"). */
static int parse_group(const char *s, size_t len, uint16_t *out) {
  char buf[64];
  if (len == 0 || len >= sizeof(buf)) return 0;
  memcpy(buf, s, len);
  buf[len] = 0;
  char *end = NULL;
  unsigned long v = strtoul(buf, &end, 0);
  if (end && *end == 0 && v > 0 && v <= 0xffff) {
    *out = (uint16_t)v;
    return 1;
  }
  for (size_t i = 0; i < sizeof(kKnownGroups) / sizeof(kKnownGroups[0]); i++) {
    const char *name = SSL_get_group_name(kKnownGroups[i]);
    if (name && strcmp(name, buf) == 0) {
      *out = kKnownGroups[i];
      return 1;
    }
  }
  return 0;
}

static const char *group_name(uint16_t id) {
  const char *name = SSL_get_group_name(id);
  return name ? name : "(unknown)";
}

static void check_negotiated(SSL *ssl, const EchoConfig *cfg) {
  const SSL_CIPHER *cipher = SSL_get_current_cipher(ssl);
  const char *name = cipher ? SSL_CIPHER_standard_name(cipher) : NULL;
  if (!name) {
    name = cipher ? SSL_CIPHER_get_name(cipher) : NULL;
  }
  if (!name || strcmp(name, "TLS_AES_128_GCM_SHA256") != 0) {
    fprintf(stderr, "bssl-echo: negotiated cipher=%s, expected TLS_AES_128_GCM_SHA256\n",
            name ? name : "(null)");
    exit(1);
  }
  uint16_t gid = SSL_get_group_id(ssl);
  int hrr = SSL_used_hello_retry_request(ssl) ? 1 : 0;
  if (strcmp(cfg->expect_group, "any") != 0) {
    uint16_t want = 0;
    if (!parse_group(cfg->expect_group, strlen(cfg->expect_group), &want)) {
      fprintf(stderr, "bssl-echo: bad --expect-group %s\n", cfg->expect_group);
      exit(2);
    }
    if (gid != want) {
      fprintf(stderr,
              "bssl-echo: negotiated group=%s group_id=0x%04x, expected %s (0x%04x)\n",
              group_name(gid), (unsigned)gid, group_name(want), (unsigned)want);
      exit(1);
    }
  }
  fprintf(stderr,
          "bssl-echo: negotiated cipher=TLS_AES_128_GCM_SHA256 group=%s group_id=0x%04x hrr=%d peer_sigalg=0x%04x\n",
          group_name(gid), (unsigned)gid, hrr,
          (unsigned)SSL_get_peer_signature_algorithm(ssl));
  fflush(stderr);
}

/* Client: initial key_share groups from a colon separated list. */
static void apply_client_key_shares(SSL *ssl, const char *list) {
  uint16_t ids[8];
  size_t n = 0;
  const char *p = list;
  while (*p) {
    const char *colon = strchr(p, ':');
    size_t len = colon ? (size_t)(colon - p) : strlen(p);
    if (n == sizeof(ids) / sizeof(ids[0]) || !parse_group(p, len, &ids[n])) {
      fprintf(stderr, "bssl-echo: bad --key-shares %s\n", list);
      exit(2);
    }
    n++;
    p += len;
    if (*p == ':') p++;
  }
  if (!SSL_set1_client_key_shares(ssl, ids, n)) {
    die_ssl("SSL_set1_client_key_shares");
  }
}

/*
 * Runs an SSL operation (handshake / read / write) on the non-blocking
 * socket and drives BoringSSL's DTLS timer while it waits for data, so lost
 * flights are retransmitted and pending ACKs are sent the way Chromium's
 * event loop does (DTLSv1_get_timeout / DTLSv1_handle_timeout).
 */
typedef int (*ssl_op)(SSL *ssl, void *buf, int len);
static int op_handshake(SSL *ssl, void *buf, int len) {
  (void)buf;
  (void)len;
  return SSL_do_handshake(ssl);
}
static int op_read(SSL *ssl, void *buf, int len) {
  return SSL_read(ssl, buf, len);
}
static int op_write(SSL *ssl, void *buf, int len) {
  return SSL_write(ssl, buf, len);
}
static int drive(SSL *ssl, int fd, ssl_op op, void *buf, int len) {
  for (;;) {
    int ret = op(ssl, buf, len);
    if (ret > 0) return ret;
    int err = SSL_get_error(ssl, ret);
    if (err != SSL_ERROR_WANT_READ && err != SSL_ERROR_WANT_WRITE) return ret;
    struct timeval tv;
    int timeout_ms = -1;
    if (DTLSv1_get_timeout(ssl, &tv)) {
      timeout_ms = (int)(tv.tv_sec * 1000 + tv.tv_usec / 1000);
    }
    struct pollfd pfd = {fd, err == SSL_ERROR_WANT_WRITE ? POLLOUT : POLLIN, 0};
    int n = poll(&pfd, 1, timeout_ms);
    if (n < 0 && errno != EINTR) return -1;
    if (n == 0 && DTLSv1_handle_timeout(ssl) < 0) return -1;
  }
}

static void set_nonblocking(int fd) {
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) {
    perror("fcntl");
    exit(1);
  }
}

static BIO *BIO_new_udp(int fd) {
  BIO *bio = BIO_new(udp_method());
  if (!bio) return NULL;
  BIO_int_ctrl(bio, BIO_C_SET_FD, 0, fd);
  return bio;
}

/* WebRTC compares a fingerprint instead of verifying the chain. */
static enum ssl_verify_result_t accept_certificate(SSL *ssl,
                                                   uint8_t *out_alert) {
  (void)ssl;
  (void)out_alert;
  return ssl_verify_ok;
}

static SSL_CTX *make_ctx(const char *cert, const char *key,
                         const EchoConfig *cfg) {
  SSL_CTX *ctx = SSL_CTX_new(DTLS_method());
  if (!ctx) die_ssl("SSL_CTX_new");

  if (!SSL_CTX_set_min_proto_version(ctx, DTLS1_3_VERSION) ||
      !SSL_CTX_set_max_proto_version(ctx, DTLS1_3_VERSION)) {
    die_ssl("set proto version");
  }

  /* BoringSSL TLS 1.3 ciphers are not configured via SSL_CTX_set_strict_cipher_list
   * (that API is TLS 1.2-only and rejects TLS_AES_128_GCM_SHA256). The 1.3 suite
   * is verified after handshake in check_negotiated(). */
  /* Default "X25519" (ticket P0 required group); hybrid interop passes
   * "X25519MLKEM768:X25519" and friends via --groups. */
  if (!SSL_CTX_set1_groups_list(ctx, cfg->groups)) {
    fprintf(stderr, "bssl-echo: groups=%s\n", cfg->groups);
    die_ssl("SSL_CTX_set1_groups_list");
  }
  if (cfg->server_preference) {
    SSL_CTX_set_options(ctx, SSL_OP_CIPHER_SERVER_PREFERENCE);
  }

  if (SSL_CTX_use_certificate_file(ctx, cert, SSL_FILETYPE_PEM) != 1) {
    die_ssl("use certificate");
  }
  if (SSL_CTX_use_PrivateKey_file(ctx, key, SSL_FILETYPE_PEM) != 1) {
    die_ssl("use private key");
  }
  if (cfg->ml_dsa_44) {
    static const uint16_t kMlDsa44[] = {SSL_SIGN_ML_DSA_44};
    if (!SSL_CTX_set_verify_algorithm_prefs(ctx, kMlDsa44, 1)) {
      die_ssl("SSL_CTX_set_verify_algorithm_prefs");
    }
    SSL_CTX_set_custom_verify(
        ctx, SSL_VERIFY_PEER | SSL_VERIFY_FAIL_IF_NO_PEER_CERT,
        accept_certificate);
  } else {
    SSL_CTX_set_verify(ctx, SSL_VERIFY_NONE, NULL);
  }
  return ctx;
}

static int run_server(int port, const char *cert, const char *key,
                      const EchoConfig *cfg) {
  SSL_CTX *ctx = make_ctx(cert, key, cfg);

  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  if (fd < 0) {
    perror("socket");
    return 1;
  }
  int on = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on));
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_ANY);
  addr.sin_port = htons((uint16_t)port);
  if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    perror("bind");
    return 1;
  }

  fprintf(stderr, "bssl-echo: server listening on UDP %d (DTLS 1.3) groups=%s\n",
          port, cfg->groups);
  fflush(stderr);

  BIO *bio = BIO_new_udp(fd);
  SSL *ssl = SSL_new(ctx);
  SSL_set_bio(ssl, bio, bio);
  SSL_set_accept_state(ssl);

  set_nonblocking(fd);
  if (drive(ssl, fd, op_handshake, NULL, 0) != 1) {
    die_ssl("SSL_accept");
  }
  check_negotiated(ssl, cfg);
  fprintf(stderr, "bssl-echo: server handshake done\n");
  fflush(stderr);

  char rbuf[4096];
  int r = drive(ssl, fd, op_read, rbuf, sizeof(rbuf));
  if (r > 0) {
    fprintf(stderr, "bssl-echo: server got %d bytes\n", r);
    drive(ssl, fd, op_write, rbuf, r);
  }

  SSL_shutdown(ssl);
  SSL_free(ssl);
  SSL_CTX_free(ctx);
  close(fd);
  return 0;
}

static int run_client(const char *host, int port, const char *cert,
                      const char *key, const EchoConfig *cfg) {
  SSL_CTX *ctx = make_ctx(cert, key, cfg);

  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  if (fd < 0) {
    perror("socket");
    return 1;
  }
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons((uint16_t)port);
  if (inet_pton(AF_INET, host, &addr.sin_addr) != 1) {
    fprintf(stderr, "bad host\n");
    return 1;
  }
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    perror("connect");
    return 1;
  }

  BIO *bio = BIO_new_udp(fd);
  UdpState *st = (UdpState *)BIO_get_data(bio);
  st->connected = 1;
  memcpy(&st->peer, &addr, sizeof(addr));
  st->peer_len = sizeof(addr);

  SSL *ssl = SSL_new(ctx);
  SSL_set_bio(ssl, bio, bio);
  SSL_set_connect_state(ssl);
  if (cfg->key_shares) {
    apply_client_key_shares(ssl, cfg->key_shares);
  }

  set_nonblocking(fd);
  if (drive(ssl, fd, op_handshake, NULL, 0) != 1) {
    die_ssl("SSL_connect");
  }
  check_negotiated(ssl, cfg);
  fprintf(stderr, "bssl-echo: client handshake done\n");
  fflush(stderr);

  const char *msg = "hello-from-bssl";
  if (drive(ssl, fd, op_write, (void *)msg, (int)strlen(msg)) <= 0) {
    die_ssl("SSL_write");
  }
  char rbuf[4096];
  int r = drive(ssl, fd, op_read, rbuf, sizeof(rbuf) - 1);
  if (r > 0) {
    rbuf[r] = 0;
    fprintf(stderr, "bssl-echo: client got: %s\n", rbuf);
    printf("%s\n", rbuf);
  }

  SSL_shutdown(ssl);
  SSL_free(ssl);
  SSL_CTX_free(ctx);
  close(fd);
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stderr, NULL, _IONBF, 0);
  EchoConfig cfg;
  const char *env_groups = getenv("DTLS13_ECHO_GROUPS");
  const char *env_expect = getenv("DTLS13_ECHO_EXPECT_GROUP");
  cfg.groups = env_groups && *env_groups ? env_groups : "X25519";
  cfg.expect_group = env_expect && *env_expect ? env_expect : "X25519";
  cfg.key_shares = NULL;
  cfg.server_preference = 0;
  cfg.ml_dsa_44 = 0;

  int i = 1;
  for (; i < argc && strncmp(argv[i], "--", 2) == 0; i++) {
    if (strcmp(argv[i], "--groups") == 0 && i + 1 < argc) {
      cfg.groups = argv[++i];
    } else if (strcmp(argv[i], "--expect-group") == 0 && i + 1 < argc) {
      cfg.expect_group = argv[++i];
    } else if (strcmp(argv[i], "--key-shares") == 0 && i + 1 < argc) {
      cfg.key_shares = argv[++i];
    } else if (strcmp(argv[i], "--server-preference") == 0) {
      cfg.server_preference = 1;
    } else if (strcmp(argv[i], "--ml-dsa-44") == 0) {
      cfg.ml_dsa_44 = 1;
    } else {
      fprintf(stderr, "bad option %s\n", argv[i]);
      return 2;
    }
  }
  int rest = argc - i;
  char **args = argv + i;
  if (rest < 1) {
    fprintf(stderr,
            "usage: %s [--groups LIST] [--expect-group NAME|ID|any] "
            "[--server-preference] [--ml-dsa-44] server <port> <cert> <key>\n"
            "       %s [--groups LIST] [--expect-group NAME|ID|any] "
            "[--key-shares LIST] [--ml-dsa-44] client <host> <port> <cert> <key>\n",
            argv[0], argv[0]);
    return 2;
  }
  if (strcmp(args[0], "server") == 0 && rest == 4 && !cfg.key_shares) {
    return run_server(atoi(args[1]), args[2], args[3], &cfg);
  }
  if (strcmp(args[0], "client") == 0 && rest == 5 && !cfg.server_preference) {
    return run_client(args[1], atoi(args[2]), args[3], args[4], &cfg);
  }
  fprintf(stderr, "bad arguments\n");
  return 2;
}
