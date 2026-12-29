/**
 * Dashboard → worker: `POST /internal/webhook/deliver`, "send this merchant
 * webhook". Body: `{ deliveryId: string }`.
 *
 * Returns 202 + `{accepted, deduped}` straight away; `webhook/queue.ts` claims
 * the row, sends it and reports the outcome. Used for new deliveries, manual
 * replays and the dashboard's sweep.
 */
import { Router } from "express";
import { z } from "zod";
import { enqueueWebhook } from "../webhook/queue.js";
import { log } from "../log.js";

const logv = log.child({ module: "webhook-deliver-route" });

const Body = z.object({ deliveryId: z.string().min(1).max(128) });

export const webhookRouter: Router = Router();

// Relative to the /internal mount in server.ts (Express strips the prefix).
webhookRouter.post("/webhook/deliver", (req, res) => {
  const parsed = Body.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid body" });
    return;
  }
  const { deduped } = enqueueWebhook(parsed.data.deliveryId);
  logv.info(`webhook accepted deliveryId=${parsed.data.deliveryId} deduped=${deduped}`);
  res.status(202).json({ accepted: true, deduped });
});
