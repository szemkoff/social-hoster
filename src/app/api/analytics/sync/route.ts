import { NextRequest, NextResponse } from "next/server";

import { requireApiWorkspaceEditor } from "@/lib/api-authorization";
import { collectPostMetrics } from "@/lib/analytics/collect";

/**
 * Pulls engagement numbers for published posts from the connected channels and
 * stores today's snapshot. Read-only towards the social platforms.
 * Query: days (1-365, default 60).
 */
export async function POST(request: NextRequest) {
  const tenant = await requireApiWorkspaceEditor();
  if (tenant instanceof NextResponse) return tenant;

  const days = Math.min(Math.max(Number(request.nextUrl.searchParams.get("days")) || 60, 1), 365);
  try {
    const summary = await collectPostMetrics({ workspaceId: tenant.currentWorkspace.id, sinceDays: days });
    return NextResponse.json(summary);
  } catch (error) {
    console.error("Error syncing post metrics:", error);
    return NextResponse.json({ error: "Failed to sync post metrics" }, { status: 500 });
  }
}
