/**
 * Payo worker — entry point.
 *
 * Bootstraps:
 *   1. Environment variables (dotenv) — must happen before the auth module
 *      reads WORKER_API_TOKEN.
 *   2. The Express app with the health route (no auth) and the
 *      auth-gated /internal/* + /api/v1/* + /api/sandbox/* routes.
 *   3. The push-driven executor that drains the in-memory queue fed by
 *      dashboard push notifications. NO periodic polling for work.
 *   4. One-shot crash-recovery on boot (single GET, not a loop).
 *
 * The worker has no Drizzle, no R2 credentials, no schema. It exists only to run
 * heavy compute (OCR / QR / PDF / HMAC) and call back to the dashboard
 * for every read and write.
 */
import "dotenv/config";
import express, { type Request, type Response } from "express";
import { healthRouter } from "./routes/health.js";
import { verifyRouter } from "./routes/verify.js";
import { verifierRouter } from "./routes/verifier-run.js";
import { webhookRouter } from "./routes/webhook-deliver.js";
import { dispatchRouter } from "./routes/dispatch.js";
import { scanVerifyRouter } from "./routes/scan-verify.js";
import { requireWorkerApi } from "./auth.js";
import { log } from "./log.js";
import { settleWithin } from "./settle.js";
import { drainWebhooks } from "./webhook/queue.js";
import { drainWorkers, startWorkers } from "./workers/tick.js";

const logv = log.child({ module: "server" });

const PORT = Number(process.env.PORT ?? 3004);

/**
 * How long a shutdown waits for running work. The platform's own stop timeout
 * must be at least this long or it kills the process first (Docker's default
 * is only 10s).
 */
const SHUTDOWN_GRACE_MS = Math.max(0, Number(process.env.WORKER_SHUTDOWN_GRACE_MS ?? 60_000));

let shuttingDown = false;

const app = express();

// Body parsing — JSON for the trigger endpoints, raw octet-stream for
// any future binary uploads. Multipart is handled by multer inside the
// verify router.
app.use(express.json({ limit: "1mb" }));
app.use(express.raw({ type: "application/octet-stream", limit: "12mb" }));

app.use((req, res, next) => {
  const startedAt = Date.now();
  logv.debug(`${req.method} ${req.path}`);
  // Completion log — without this, a swallowed request (hung middleware,
  // missing next()) is indistinguishable from slow work: the arrival line
  // prints and then nothing, ever.
  res.on("finish", () => {
    logv.info(
      `${req.method} ${req.path} -> ${res.statusCode} in ${Date.now() - startedAt}ms`,
    );
  });
  next();
});

// Unauthenticated /health (mounted at the root).
app.use(healthRouter());

// A push accepted while shutting down would be lost with this process. Refuse
// it so the dashboard knows the row still needs a worker.
app.use((_req, res, next) => {
  if (!shuttingDown) return next();
  res.status(503).set("connection", "close").json({ error: "Worker is shutting down" });
});

// Authenticated routes. Each router is wrapped with the bearer middleware
// so the request is gated before the handler runs.
app.use("/internal", requireWorkerApi, verifierRouter, webhookRouter);
// NOTE: dispatchRouter is a factory (like healthRouter above) — it must be
// INVOKED. Passed bare, Express calls the factory as if it were middleware;
// it builds a Router, returns it, and never calls next() or responds, so
// every authenticated /internal request hangs until the caller times out.
app.use("/internal", requireWorkerApi, dispatchRouter());
// Stateless QR scan verification (mobile app): compute-only, no storage.
app.use("/internal", requireWorkerApi, scanVerifyRouter);
app.use("/api/v1", requireWorkerApi, verifyRouter);
app.use("/api/sandbox", requireWorkerApi, verifyRouter);

// 404 fallthrough
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found" });
});

const server = app.listen(PORT, () => {
  logv.info(`worker listening on :${PORT}`, {
    dashboardUrl: process.env.DASHBOARD_URL,
  });
  // Push-driven executor — drains the in-memory queue fed by push
  // notifications from the dashboard.
  startWorkers();
  // One-shot crash recovery: pull anything the dashboard enqueued while we
  // were down. Single HTTP GET, not a polling loop.
  void reconcileOnBoot();
});

/**
 * One-shot reconciliation on worker boot. Hits the dashboard's claim
 * endpoint a fixed number of times to seed the local in-memory queue.
 * Not a periodic loop — invoked exactly once per process start.
 */
async function reconcileOnBoot(): Promise<void> {
  const token = process.env.WORKER_API_TOKEN ?? "";
  if (!token) {
    logv.warn(`reconcile skipped: WORKER_API_TOKEN not set`);
    return;
  }
  try {
    // Same PORT the listener above bound to (previously defaulted to 3001,
    // which is the marketing app's port — a latent bug when PORT is unset).
    const res = await fetch(`http://127.0.0.1:${PORT}/internal/dispatch/pending`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      // Bound it — if it stalls, we don't block forever.
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      logv.warn(`reconcile returned ${res.status}`);
      return;
    }
    const body = (await res.json()) as { seeded: number };
    logv.info(`reconcile seeded ${body.seeded} job(s) from dashboard`);
  } catch (err) {
    logv.warn(
      `reconcile failed (continuing): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/** Finish what is running, then exit. Exit code 1 means work was cut off. */
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logv.info(`received ${signal}, draining for up to ${SHUTDOWN_GRACE_MS}ms`);
  // Stops new connections; in-flight requests (e.g. run-sync) may finish.
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  const [jobs, webhooks] = await Promise.all([
    drainWorkers(SHUTDOWN_GRACE_MS),
    drainWebhooks(SHUTDOWN_GRACE_MS),
    settleWithin([closed], SHUTDOWN_GRACE_MS),
  ]);
  if (jobs + webhooks > 0) {
    logv.warn(`grace period over, abandoning ${jobs} job(s) and ${webhooks} webhook(s)`);
    process.exit(1);
  }
  logv.info("drained, exiting");
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
