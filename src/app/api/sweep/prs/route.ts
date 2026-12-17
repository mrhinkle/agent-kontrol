import { NextResponse } from "next/server";
import { apiError, publicError } from "@/lib/api-error";
import { enforceApi } from "@/lib/auth";
import { isConfigured } from "@/lib/db";
import { readPrBlockers } from "@/lib/pr-blockers-store";

export const dynamic = "force-dynamic";

/**
 * GET /api/sweep/prs (#226) is read-only: the PR-blocker read model, one
 * record per observed open PR in the watched repositories, with each
 * repository's coverage. Same access as GET /api/sweep: the dashboard
 * session, MC_TOKEN, or an agent credential with progress:read. One call
 * returns every PR. No database is 503, never an empty list. It never calls
 * GitHub and never writes.
 */
export async function GET(req: Request) {
  const denied = await enforceApi(req);
  if (denied) return denied;
  if (!isConfigured()) {
    return apiError("setup_required", { message: "DATABASE_URL is not set. PR observations live in the database." });
  }
  try {
    return NextResponse.json(await readPrBlockers(), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return publicError("[sweep] pr blocker read failed", e, "PR state is unavailable.");
  }
}
