// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * TLS/DTLS extension type numbers used without a dedicated handshake class
 * (RFC 7685 padding, RFC 8446 early_data). Other types live on their classes
 * (e.g. {@link CookieExtension.type}, {@link KeyShare.type}).
 */
export const EXT_PADDING = 21;
export const EXT_EARLY_DATA = 42;
/** pre_shared_key (RFC 8446 §4.2.11). */
export const EXT_PRE_SHARED_KEY = 41;
/** psk_key_exchange_modes (RFC 8446 §4.2.9). */
export const EXT_PSK_KEY_EXCHANGE_MODES = 45;
