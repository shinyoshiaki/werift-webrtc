// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

// Pure equivalents of Node.js `net.isIPv4` / `net.isIPv6` so Sans-I/O code does
// not import `node:net`. They scan the characters: the regular expressions of
// Node.js `lib/internal/net.js` take about 256 KiB in every instance of the
// native library.

const PERCENT = 0x25;
const DOT = 0x2e;
const COLON = 0x3a;

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isHexDigit(code: number): boolean {
  return (
    isDigit(code) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

/** Four numbers of 0-255 without leading zeros in `s[start..end)`. */
function isDottedQuad(s: string, start: number, end: number): boolean {
  let dots = 0;
  let digits = 0;
  let value = 0;
  for (let at = start; at < end; at++) {
    const code = s.charCodeAt(at);
    if (code === DOT) {
      if (digits === 0 || dots === 3) return false;
      dots++;
      digits = 0;
      value = 0;
    } else {
      if (!isDigit(code) || (digits > 0 && value === 0)) return false;
      digits++;
      value = value * 10 + code - 0x30;
      if (value > 255) return false;
    }
  }
  return dots === 3 && digits > 0;
}

/** One or more letters, digits, `-`, `.` or `:` from `start` to the end. */
function isZoneId(s: string, start: number): boolean {
  if (start >= s.length) return false;
  for (let at = start; at < s.length; at++) {
    const code = s.charCodeAt(at);
    const allowed =
      isDigit(code) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x2d ||
      code === DOT ||
      code === COLON;
    if (!allowed) return false;
  }
  return true;
}

/** Same result as Node.js `net.isIPv4`; `false` for a value that is no string. */
export function isIPv4(s: string): boolean {
  if (typeof s !== "string") return false;
  return isDottedQuad(s, 0, s.length);
}

/**
 * Same result as Node.js `net.isIPv6` (zone ID and IPv4 embedding included);
 * `false` for a value that is no string.
 */
export function isIPv6(s: string): boolean {
  if (typeof s !== "string") return false;
  let end = 0;
  while (end < s.length && s.charCodeAt(end) !== PERCENT) end++;
  if (end < 2) return false;
  if (end < s.length && !isZoneId(s, end + 1)) return false;

  let at = 0;
  let words = 0;
  let compressed = false;
  if (s.charCodeAt(0) === COLON) {
    if (s.charCodeAt(1) !== COLON) return false;
    compressed = true;
    at = 2;
  }
  // `at` is where a word has to start, or the end right after a `::`.
  while (at < end) {
    const first = at;
    while (at < end && at - first < 4 && isHexDigit(s.charCodeAt(at))) at++;
    if (at === first) return false;
    if (at < end && s.charCodeAt(at) === DOT) {
      if (!isDottedQuad(s, first, end)) return false;
      words += 2;
      break;
    }
    words++;
    if (at === end) break;
    if (words > 7 || s.charCodeAt(at) !== COLON) return false;
    at++;
    if (at === end) return false;
    if (s.charCodeAt(at) === COLON) {
      if (compressed) return false;
      compressed = true;
      at++;
    }
  }
  return compressed ? words <= 7 : words === 8;
}

export function normalizeFamilyNodeV18(family: string | number): 4 | 6 {
  if (family === "IPv4") return 4;
  if (family === "IPv6") return 6;

  return family as 4 | 6;
}
