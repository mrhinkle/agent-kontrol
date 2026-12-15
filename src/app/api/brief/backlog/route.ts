import { apiError, publicError } from "@/lib/api-error";
import { requireTrustedWriter } from "@/lib/auth";
import { loadBacklog } from "@/lib/backlog-brief";
import { briefingEnabled, summarizeBacklog } from "@/lib/backlog-summary";

export const dynamic = "force-dynamic";
export const maxDuration = 30;
const headers = { "Cache-Control": "private, no-store" };

// Opening the panel only checks availability. It cannot bill the operator.
export async function GET(req: Request) {
  const user = await requireTrustedWriter(req, { allowSession: true });
  if (!user.ok) return user.response;
  return Response.json({ enabled: briefingEnabled() }, { headers });
}

export async function POST(req: Request) {
  const user = await requireTrustedWriter(req, { allowSession: true });
  if (!user.ok) return user.response;
  const origin = req.headers.get("origin");
  if (req.headers.get("x-ak-brief") !== "summarize" ||
      (origin !== null && origin !== new URL(req.url).origin) ||
      (user.principal.kind === "session" && !origin)) return apiError("forbidden");
  if (!briefingEnabled()) return apiError("setup_required", { message: "Optional briefing is disabled. Use get_morning_brief over MCP." });
  try {
    const { entries, now } = await loadBacklog("24h");
    return Response.json({ generated_at: now.toISOString(), ...await summarizeBacklog(entries) }, { headers });
  } catch (e) {
    return publicError("[backlog] snapshot read failed", e, "Could not read the backlog.");
  }
}
