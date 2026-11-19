## Problem
Downstream react-x11-components PR #1582 reports that a werift connection can remain `connected` for roughly 30 seconds after connectivity is lost; the downstream adapter added a 7-second receive-inactivity heuristic to report `disconnected`.

## Desired investigation
- Reproduce abrupt network-path loss (without calling `close()`) against current `develop`.
- Measure ICE consent-freshness/check timers and `iceConnectionState` / `connectionState` transition timing.
- Compare expected WebRTC/browser behavior and RFC 7675 requirements; do not equate media silence with connectivity loss (a healthy receive-only/silent stream may be idle).
- If behavior is incorrect, fix transition timing or expose configurable detection while preserving protocol safety.
- Add deterministic tests for transient loss, recovery, and sustained failure.

## Scope / caveat
This is a request to verify whether a defect remains, not a confirmed regression. Review existing consent-freshness PR #649 and current `develop` before implementing a fix.