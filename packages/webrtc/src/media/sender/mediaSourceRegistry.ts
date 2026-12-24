import { randomUUID } from "crypto";
import { generateStatsId } from "../stats";
import type { MediaStreamTrack } from "../track";

/**
 * The `media-source` stats objects of one RTCPeerConnection (W3C webrtc-stats
 * §8.11): one per track attached to at least one of its senders, shared by the
 * senders of the same track.
 *
 * A stats object ends when no sender has the track any more, and its ID is
 * never used again (§4.3): attaching the track later creates another one. So
 * {@link sync} must run at every change of the attached tracks, not only when
 * stats are read, or a detach and reattach in between would go unnoticed.
 *
 * Tracks are told apart by object: `MediaStreamTrack.id` is chosen by the
 * application and may repeat (the RID tracks of a received simulcast m-line
 * have the same one).
 * @see tests/integrate/getStats.test.ts "a reattached track gets a new media-source (stats read while detached: %s)"
 * @see tests/integrate/getStats.test.ts "two tracks with the same id have their own media-source"
 * @internal
 */
export class MediaSourceRegistry {
  private readonly statsIds = new Map<MediaStreamTrack, string>();
  private readonly attachedTracks: () => Iterable<MediaStreamTrack>;

  /** @param attachedTracks the tracks the senders have now (may repeat) */
  constructor(attachedTracks: () => Iterable<MediaStreamTrack>) {
    this.attachedTracks = attachedTracks;
  }

  /** End the sources no sender has any more and create the new ones. */
  sync() {
    const attached = new Set(this.attachedTracks());
    for (const track of [...this.statsIds.keys()]) {
      if (!attached.has(track)) this.statsIds.delete(track);
    }
    for (const track of attached) {
      if (this.statsIds.has(track)) continue;
      this.statsIds.set(track, generateStatsId("media-source", randomUUID()));
    }
  }

  /** Stats ID of the source of `track`; `undefined` when it is not attached. */
  statsIdOf(track: MediaStreamTrack): string | undefined {
    return this.statsIds.get(track);
  }
}
