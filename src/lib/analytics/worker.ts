import "server-only";

import { db } from "@/db";
import { workspaces } from "@/db/schema";
import { collectPostMetrics } from "./collect";

let interval: NodeJS.Timeout | null = null;
let bootTimer: NodeJS.Timeout | null = null;

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function isPostMetricsSyncEnabled(env: Record<string, string | undefined> = process.env) {
  return env.POST_METRICS_SYNC_ENABLED === "true";
}

export function readPostMetricsIntervalMs(env: Record<string, string | undefined> = process.env) {
  const hours = Number(env.POST_METRICS_SYNC_INTERVAL_HOURS);
  return Number.isFinite(hours) && hours >= 1 ? hours * 60 * 60 * 1000 : DEFAULT_INTERVAL_MS;
}

async function runSweep() {
  try {
    const rows = await db.select({ id: workspaces.id }).from(workspaces);
    for (const row of rows) {
      const summary = await collectPostMetrics({ workspaceId: row.id });
      if (summary.postRowsWritten > 0 || summary.errors.length > 0) {
        console.log(
          `[scheduler] post metrics sweep (${row.id}): ${summary.postRowsWritten} post rows, ${summary.accountRowsWritten} account rows, ${summary.errors.length} errors`
        );
      }
    }
  } catch (error) {
    console.error("[scheduler] post metrics sweep failed:", error);
  }
}

/**
 * Starts the background metrics sweep. Off unless POST_METRICS_SYNC_ENABLED=true,
 * so deploying this code changes nothing until the flag is set.
 */
export function ensurePostMetricsWorker() {
  if (!isPostMetricsSyncEnabled()) return;
  if (interval || bootTimer) return;

  bootTimer = setTimeout(() => {
    bootTimer = null;
    void runSweep();
  }, 60_000);
  bootTimer.unref?.();

  interval = setInterval(() => {
    void runSweep();
  }, readPostMetricsIntervalMs());
  interval.unref?.();
}
