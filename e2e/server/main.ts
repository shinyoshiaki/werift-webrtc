import { createServer } from "node:http";
import express from "express";

import { Room, WebSocketServer } from "protoo-server";
import { cleanupGstreamerProcesses } from "./gstreamer";
import {
  bundle_disable_answer,
  bundle_disable_offer,
} from "./handler/bundle/disable";
import {
  bundle_max_bundle_answer,
  bundle_max_bundle_offer,
} from "./handler/bundle/max-bundle";
import {
  bundle_max_compat_answer,
  bundle_max_compat_offer,
} from "./handler/bundle/max-compat";
import { bundle_tag_only_candidates } from "./handler/bundle/tagOnlyCandidates";
import {
  combination_all_media_answer,
  combination_all_media_offer,
} from "./handler/combination/allmedia";
import {
  datachannel_close_client_create_close,
  datachannel_close_client_create_server_close,
  datachannel_close_server_create_client_close,
  datachannel_close_server_create_close,
} from "./handler/datachannel/close";
import {
  datachannel_answer,
  datachannel_binary_echo,
  datachannel_early_message,
  datachannel_offer,
} from "./handler/datachannel/datachannel";
import { dtls_alert } from "./handler/datachannel/dtlsAlert";
import { datachannel_handover } from "./handler/datachannel/handover";
import { datachannel_ice_lite_answer } from "./handler/datachannel/iceLite";
import { datachannel_ice_tcp } from "./handler/datachannel/iceTcp";
import { datachannel_turn_relay } from "./handler/datachannel/turnRelay";
import {
  dtls_datachannel_answer,
  dtls_datachannel_offer,
} from "./handler/dtls/datachannel";
import {
  dtls_fingerprint_answer,
  dtls_fingerprint_offer,
} from "./handler/dtls/fingerprint";
import { dtls_media_answer, dtls_media_offer } from "./handler/dtls/media";
import { dtls_peer_authentication } from "./handler/dtls/peerAuthentication";
import { ice_failover } from "./handler/ice/failover";
import { ice_nomination } from "./handler/ice/nomination";
import {
  ice_restart_node_trigger,
  ice_restart_web_trigger,
} from "./handler/ice/restart";
import { ice_trickle_answer, ice_trickle_offer } from "./handler/ice/trickle";
import {
  mediachannel_addTrack_answer,
  mediachannel_addTrack_offer,
} from "./handler/mediachannel/addTrack";
import { codecRtpHandlers } from "./handler/mediachannel/codecRtp";
import {
  mediachannel_header_extension_answer,
  mediachannel_header_extension_offer,
} from "./handler/mediachannel/headerExtension";
import {
  mediachannel_oneway_answer,
  mediachannel_oneway_offer,
} from "./handler/mediachannel/oneway";
import { recordPlaybackHandlers } from "./handler/mediachannel/recordPlayback";
import {
  mediachannel_red_client_answer,
  mediachannel_red_client_offer,
} from "./handler/mediachannel/red";
import {
  mediachannel_addtrack_removefirst_addtrack,
  mediachannel_offer_replace_second,
  mediachannel_removetrack_addtrack,
} from "./handler/mediachannel/removeTrack";
import {
  mediachannel_reject_unsupported_video,
  mediachannel_reuse_aggressive,
  mediachannel_reuse_standard,
} from "./handler/mediachannel/reuse";
import {
  mediachannel_rtx_client_answer,
  mediachannel_rtx_client_offer,
} from "./handler/mediachannel/rtx";
import {
  mediachannel_sendrecv_answer,
  mediachannel_sendrecv_offer,
} from "./handler/mediachannel/sendrecv";
import {
  mediachannel_simulcast_answer,
  mediachannel_simulcast_offer,
  mediachannel_simulcast_rtx_answer,
} from "./handler/mediachannel/simulcast";
import { vp8PlaybackHandlers } from "./handler/mediachannel/vp8Playback";
import { sim_gcc_twcc_chrome } from "./simulations/gccTwccChrome";
import { sim_retransmission_budget_chrome } from "./simulations/retransmissionBudgetChrome";
import { getTurnRelayConfig, startTurnServer, stopTurnServer } from "./turn";

const app = express();
app.use(express.json() as never);
app.use(express.urlencoded({ extended: true }) as never);
app.use((_, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header(
    "Access-Control-Allow-Headers",
    "Origin, X-Requested-With, Content-Type, Accept",
  );
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  next();
});
const port = Number(process.env.E2E_PORT ?? 8886);
const http = createServer(app);
let shutdownPromise: Promise<void> | undefined;

const signalExitCode = (signal: NodeJS.Signals) =>
  signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1;

function closeHttpServer() {
  if (!http.listening) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    http.close((error) => {
      if (!error) {
        resolve();
        return;
      }

      if ((error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING") {
        resolve();
        return;
      }

      reject(error);
    });
  });
}

async function shutdown(exitCode: number) {
  if (!shutdownPromise) {
    shutdownPromise = (async () => {
      let finalExitCode = exitCode;

      try {
        await cleanupGstreamerProcesses();
        await stopTurnServer();
        await closeHttpServer();
      } catch (error) {
        finalExitCode = 1;
        console.error("failed to cleanup e2e server", error);
      }

      process.exit(finalExitCode);
    })();
  }

  await shutdownPromise;
}

app.put("/stop", (_, res) => {
  res.once("finish", () => {
    void shutdown(0);
  });
  res.send();
});

app.get("/turn-config", (_, res) => {
  res.json(getTurnRelayConfig());
});

const room = new Room();

function attachWebSocketServer() {
  const server = new WebSocketServer(http);
  server.on("connectionrequest", async (_, accept) => {
    const tests = {
      datachannel_answer: new datachannel_answer(),
      dtls_datachannel_answer: new dtls_datachannel_answer(),
      dtls_datachannel_offer: new dtls_datachannel_offer(),
      dtls_peer_authentication: new dtls_peer_authentication(),
      dtls_media_answer: new dtls_media_answer(),
      dtls_media_offer: new dtls_media_offer(),
      dtls_fingerprint_answer: new dtls_fingerprint_answer(),
      dtls_fingerprint_offer: new dtls_fingerprint_offer(),
      datachannel_binary_echo: new datachannel_binary_echo(),
      datachannel_early_message: new datachannel_early_message(),
      datachannel_ice_lite_answer: new datachannel_ice_lite_answer(),
      datachannel_ice_tcp: new datachannel_ice_tcp(),
      datachannel_offer: new datachannel_offer(),
      datachannel_turn_relay: new datachannel_turn_relay(),
      mediachannel_sendrecv_answer: new mediachannel_sendrecv_answer(),
      mediachannel_sendrecv_offer: new mediachannel_sendrecv_offer(),
      mediachannel_simulcast_answer: new mediachannel_simulcast_answer(),
      mediachannel_simulcast_offer: new mediachannel_simulcast_offer(),
      mediachannel_simulcast_rtx_answer:
        new mediachannel_simulcast_rtx_answer(),
      mediachannel_oneway_answer: new mediachannel_oneway_answer(),
      mediachannel_header_extension_offer:
        new mediachannel_header_extension_offer(),
      mediachannel_header_extension_answer:
        new mediachannel_header_extension_answer(),
      mediachannel_oneway_offer: new mediachannel_oneway_offer(),
      mediachannel_addTrack_answer: new mediachannel_addTrack_answer(),
      mediachannel_addTrack_offer: new mediachannel_addTrack_offer(),
      datachannel_close_server_create_close:
        new datachannel_close_server_create_close(),
      datachannel_close_client_create_close:
        new datachannel_close_client_create_close(),
      datachannel_close_client_create_server_close:
        new datachannel_close_client_create_server_close(),
      datachannel_close_server_create_client_close:
        new datachannel_close_server_create_client_close(),
      ice_failover: new ice_failover(),
      ice_nomination: new ice_nomination(),
      dtls_alert_close_notify_from_werift: new dtls_alert(),
      dtls_alert_close_notify_from_chrome: new dtls_alert(),
      dtls_alert_bad_certificate: new dtls_alert(),
      datachannel_handover_from_browser: new datachannel_handover("old"),
      datachannel_handover_to_browser: new datachannel_handover("new"),
      ice_trickle_answer: new ice_trickle_answer(),
      ice_trickle_offer: new ice_trickle_offer(),
      mediachannel_rtx_client_answer: new mediachannel_rtx_client_answer(),
      mediachannel_rtx_client_offer: new mediachannel_rtx_client_offer(),
      mediachannel_red_client_answer: new mediachannel_red_client_answer(),
      mediachannel_red_client_offer: new mediachannel_red_client_offer(),
      combination_all_media_answer: new combination_all_media_answer(),
      combination_all_media_offer: new combination_all_media_offer(),
      bundle_max_compat_answer: new bundle_max_compat_answer(),
      bundle_max_compat_offer: new bundle_max_compat_offer(),
      bundle_disable_answer: new bundle_disable_answer(),
      bundle_disable_offer: new bundle_disable_offer(),
      bundle_max_bundle_answer: new bundle_max_bundle_answer(),
      bundle_max_bundle_offer: new bundle_max_bundle_offer(),
      bundle_tag_only_candidates: new bundle_tag_only_candidates(),
      mediachannel_removetrack_addtrack:
        new mediachannel_removetrack_addtrack(),
      mediachannel_addtrack_removefirst_addtrack:
        new mediachannel_addtrack_removefirst_addtrack(),
      mediachannel_offer_replace_second:
        new mediachannel_offer_replace_second(),
      // Issue #705: aggressive モードでも removeTrack の挙動が変わらないことを確認する
      mediachannel_removetrack_addtrack_aggressive:
        new mediachannel_removetrack_addtrack("aggressive"),
      mediachannel_addtrack_removefirst_addtrack_aggressive:
        new mediachannel_addtrack_removefirst_addtrack("aggressive"),
      mediachannel_offer_replace_second_aggressive:
        new mediachannel_offer_replace_second("aggressive"),
      mediachannel_reuse_standard: new mediachannel_reuse_standard(),
      mediachannel_reuse_aggressive: new mediachannel_reuse_aggressive(),
      mediachannel_reject_unsupported_video:
        new mediachannel_reject_unsupported_video(),
      ice_restart_web_trigger: new ice_restart_web_trigger(),
      ice_restart_node_trigger: new ice_restart_node_trigger(),
      // CI 対象外: e2e/simulations/ から明示実行される帯域 sim
      sim_gcc_twcc_chrome: new sim_gcc_twcc_chrome(),
      sim_retransmission_budget_chrome: new sim_retransmission_budget_chrome(),
      // packages/rtp Packetizer / Depacketizer Chrome E2E
      ...codecRtpHandlers,
      // werift VP8 sources (file playback / dummy media) → Chrome decode E2E
      ...vp8PlaybackHandlers,
      // Chrome media → werift MediaRecorder (WebM) → DataChannel → Chrome playback
      ...recordPlaybackHandlers,
    };

    const transport = accept();
    const peer = await room.createPeer(Math.random().toString(), transport);

    peer.on("request", async (request, accept) => {
      const { type, payload } = request.data;
      try {
        await tests[request.method].exec(type, payload, accept, peer);
      } catch (error) {
        console.log(error);
      }
    });
  });
}

async function main() {
  await startTurnServer();
  attachWebSocketServer();
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, () => {
      http.off("error", reject);
      resolve();
    });
  });

  console.log("start", { port, turn: getTurnRelayConfig().turn });
}

process.once("SIGINT", () => {
  void shutdown(signalExitCode("SIGINT"));
});

process.once("SIGTERM", () => {
  void shutdown(signalExitCode("SIGTERM"));
});

process.once("uncaughtException", (error) => {
  console.error(error);
  void shutdown(1);
});

process.once("unhandledRejection", (reason) => {
  console.error(reason);
  void shutdown(1);
});

void main().catch((error) => {
  console.error(error);
  void shutdown(1);
});
