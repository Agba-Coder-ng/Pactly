import { serve } from "@hono/node-server";

import { boot } from "./boot.js";
import { config } from "./config.js";

const { app, shutdown } = await boot();

const server = serve({ fetch: app.fetch, port: config.backendPort }, (info) => {
  console.log(`[backend] listening on http://localhost:${info.port}`);
});

let stopping = false;

function onSignal(signal: NodeJS.Signals): void {
  if (stopping) {
    console.error(`[shutdown] ${signal} received again; exiting now`);
    process.exit(1);
  }
  stopping = true;
  console.log(`[shutdown] ${signal} received`);
  shutdown({ server }).then(
    ({ timedOut }) => process.exit(timedOut ? 1 : 0),
    (error: unknown) => {
      console.error("[shutdown] failed", error);
      process.exit(1);
    },
  );
}

process.on("SIGTERM", onSignal);
process.on("SIGINT", onSignal);
