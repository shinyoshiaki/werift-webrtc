/**
 * A minimal, synthetic offer in the shape Chrome sends to Google Meet (and
 * Meet's own client produces), for the interoperability issues reported by
 * react-x11-components PR #1472 ("fix(html): Google Meet joins a call over
 * werift, with camera and microphone",
 * https://github.com/sidorares/react-x11-components/pull/1472).
 *
 * It is not a capture: ICE credentials, the fingerprint, SSRCs and msids are
 * made up. What it keeps from the browser shape:
 * - BUNDLE with one ID per URI across audio and video (abs-send-time 2,
 *   transport-cc 3, mid 4 in both m-lines), plus kind-specific IDs
 *   (ssrc-audio-level 1, toffset 14, video-orientation 13), as Chrome numbers
 *   them;
 * - video VP8 96 + RTX 97 (apt=96) and VP9 98 + RTX 99 (apt=98), with an
 *   `a=ssrc-group:FID` for the video sender, which Meet's client always splits.
 */

export const MEET_AUDIO_SSRC = 1001;
export const MEET_VIDEO_SSRC = 2001;
export const MEET_VIDEO_RTX_SSRC = 2002;

/** The header extension IDs of {@link meetShapedOffer}, per m-line. */
export const meetExtmapIds = {
  audio: {
    "urn:ietf:params:rtp-hdrext:ssrc-audio-level": 1,
    "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time": 2,
    "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01": 3,
    "urn:ietf:params:rtp-hdrext:sdes:mid": 4,
  },
  video: {
    "urn:ietf:params:rtp-hdrext:toffset": 14,
    "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time": 2,
    "urn:3gpp:video-orientation": 13,
    "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01": 3,
    "urn:ietf:params:rtp-hdrext:sdes:mid": 4,
  },
} as const;

const transport = [
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:mEeT",
  "a=ice-pwd:syntheticMeetFixturePwd0",
  "a=ice-options:trickle",
  "a=fingerprint:sha-256 0A:1B:2C:3D:4E:5F:60:71:82:93:A4:B5:C6:D7:E8:F9:0A:1B:2C:3D:4E:5F:60:71:82:93:A4:B5:C6:D7:E8:F9",
  "a=setup:actpass",
];

const extmaps = (ids: Record<string, number>) =>
  Object.entries(ids).map(([uri, id]) => `a=extmap:${id} ${uri}`);

export const meetShapedOffer = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0 1",
  "a=extmap-allow-mixed",
  "a=msid-semantic: WMS meet-stream",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  ...transport,
  "a=mid:0",
  ...extmaps(meetExtmapIds.audio),
  "a=sendrecv",
  "a=msid:meet-stream meet-audio",
  "a=rtcp-mux",
  "a=rtpmap:111 opus/48000/2",
  "a=rtcp-fb:111 transport-cc",
  "a=fmtp:111 minptime=10;useinbandfec=1",
  `a=ssrc:${MEET_AUDIO_SSRC} cname:meet-cname`,
  `a=ssrc:${MEET_AUDIO_SSRC} msid:meet-stream meet-audio`,
  "m=video 9 UDP/TLS/RTP/SAVPF 96 97 98 99",
  ...transport,
  "a=mid:1",
  ...extmaps(meetExtmapIds.video),
  "a=sendrecv",
  "a=msid:meet-stream meet-video",
  "a=rtcp-mux",
  "a=rtcp-rsize",
  "a=rtpmap:96 VP8/90000",
  "a=rtcp-fb:96 goog-remb",
  "a=rtcp-fb:96 transport-cc",
  "a=rtcp-fb:96 ccm fir",
  "a=rtcp-fb:96 nack",
  "a=rtcp-fb:96 nack pli",
  "a=rtpmap:97 rtx/90000",
  "a=fmtp:97 apt=96",
  "a=rtpmap:98 VP9/90000",
  "a=rtcp-fb:98 goog-remb",
  "a=rtcp-fb:98 transport-cc",
  "a=rtcp-fb:98 ccm fir",
  "a=rtcp-fb:98 nack",
  "a=rtcp-fb:98 nack pli",
  "a=fmtp:98 profile-id=0",
  "a=rtpmap:99 rtx/90000",
  "a=fmtp:99 apt=98",
  `a=ssrc-group:FID ${MEET_VIDEO_SSRC} ${MEET_VIDEO_RTX_SSRC}`,
  `a=ssrc:${MEET_VIDEO_SSRC} cname:meet-cname`,
  `a=ssrc:${MEET_VIDEO_SSRC} msid:meet-stream meet-video`,
  `a=ssrc:${MEET_VIDEO_RTX_SSRC} cname:meet-cname`,
  `a=ssrc:${MEET_VIDEO_RTX_SSRC} msid:meet-stream meet-video`,
  "",
].join("\r\n");
