/**
 * Shared process boot for the local Node listener and the Vercel
 * serverless handler: open SQLite, seed demo listings if the file is
 * empty, start the reconciler. `createApp` itself stays side-effect free
 * so unit tests keep constructing it directly.
 */
import { createApp, type App } from "./app.js";
import { config } from "./config.js";
import { closeDatabase, openDatabase, type Db } from "./db/client.js";
import { listCategories } from "./db/categories.js";
import { seedDemoData } from "./seed/demoData.js";
import { startRunner, type RunnerHandle } from "./runner.js";
import { createShutdown, type Shutdown } from "./shutdown.js";

export interface BootedServer {
  db: Db;
  app: App;
  runner: RunnerHandle;
  /** Stops everything in order, once (see `shutdown.ts`). */
  shutdown: Shutdown;
}

let booting: Promise<BootedServer> | undefined;

async function seedIfEmpty(db: Db): Promise<void> {
  const existing = await listCategories(db);
  if (existing.length > 0) {
    return;
  }
  await seedDemoData(db, "[boot]");
}

export function boot(): Promise<BootedServer> {
  if (!booting) {
    booting = (async () => {
      const database = openDatabase(config.databasePath);
      const { db } = database;
      await seedIfEmpty(db);
      let shuttingDown = false;
      const app = createApp(db, { isShuttingDown: () => shuttingDown });
      const runner = startRunner(db);
      const shutdown = createShutdown({
        runner,
        refuseRequests: () => {
          shuttingDown = true;
        },
        closeDatabase: () => closeDatabase(database),
      });
      return { db, app, runner, shutdown };
    })();
  }
  return booting as Promise<BootedServer>;
}
