/** `/health` must ask the dashboard at the address it really serves. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, expect, it } from "vitest";
import { healthRouter } from "../src/routes/health.js";

const token = "t".repeat(32);
let dashboardStatus = 200;

const dashboard = createServer((req, res) => {
  const known =
    req.url === "/api/internal/worker/health-check" &&
    req.headers.authorization === `Bearer ${token}`;
  res.writeHead(known ? dashboardStatus : 404).end();
});
const worker = createServer(express().use(healthRouter()));

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let workerUrl: string;
beforeAll(async () => {
  process.env.DASHBOARD_URL = await listen(dashboard);
  process.env.WORKER_API_TOKEN = token;
  workerUrl = await listen(worker);
});
afterAll(() => {
  dashboard.close();
  worker.close();
});

it("reports ok when the dashboard answers", async () => {
  dashboardStatus = 200;
  const res = await fetch(`${workerUrl}/health`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ status: "ok", dashboardUp: true });
});

it("reports degraded, still with a 200, when the dashboard is unhealthy", async () => {
  dashboardStatus = 503;
  const res = await fetch(`${workerUrl}/health`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ status: "degraded", dashboardUp: false });
});
