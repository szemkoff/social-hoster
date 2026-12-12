import { NextRequest, NextResponse } from "next/server";

import { requireApiWorkspaceEditor, requireApiWorkspaceViewer } from "@/lib/api-authorization";
import { getPostAnalytics, logInquiries } from "@/lib/analytics/collect";

/**
 * Latest stored metrics per post and channel, each with a score, plus the
 * post features that beat the channel average.
 * Query: days (1-365, default 60).
 */
export async function GET(request: NextRequest) {
  const tenant = await requireApiWorkspaceViewer();
  if (tenant instanceof NextResponse) return tenant;

  const days = Math.min(Math.max(Number(request.nextUrl.searchParams.get("days")) || 60, 1), 365);
  try {
    const analytics = await getPostAnalytics({ workspaceId: tenant.currentWorkspace.id, sinceDays: days });
    return NextResponse.json({ days, ...analytics });
  } catch (error) {
    console.error("Error reading post analytics:", error);
    return NextResponse.json({ error: "Failed to read post analytics" }, { status: 500 });
  }
}

/**
 * Logs inquiries (WhatsApp, DMs) against a post on one channel.
 * Body: { postId, platformId, inquiries }. Changes nothing on the social platforms.
 */
export async function POST(request: NextRequest) {
  const tenant = await requireApiWorkspaceEditor();
  if (tenant instanceof NextResponse) return tenant;

  try {
    const body = await request.json();
    const postId = typeof body?.postId === "string" ? body.postId : "";
    const platformId = typeof body?.platformId === "string" ? body.platformId : "";
    const inquiries = Number(body?.inquiries);
    if (!postId || !platformId || !Number.isInteger(inquiries) || inquiries < 0) {
      return NextResponse.json(
        { error: "postId, platformId and a whole number of inquiries are required" },
        { status: 400 }
      );
    }

    const saved = await logInquiries({ workspaceId: tenant.currentWorkspace.id, postId, platformId, inquiries });
    if (!saved) {
      return NextResponse.json(
        { error: "No metrics stored for that post and channel yet. Run a sync first." },
        { status: 404 }
      );
    }
    return NextResponse.json({ message: "Inquiries logged", postId, platformId, inquiries });
  } catch (error) {
    console.error("Error logging inquiries:", error);
    return NextResponse.json({ error: "Failed to log inquiries" }, { status: 500 });
  }
}
