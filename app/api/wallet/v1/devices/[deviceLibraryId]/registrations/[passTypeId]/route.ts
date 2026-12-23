import { NextRequest, NextResponse } from "next/server";
import { parseUpdatedSince, updatedSerialsForDevice } from "@/lib/wallet/web-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = Promise<{ deviceLibraryId: string; passTypeId: string }>;

/**
 * Which of a device's passes have changed since a tag (Apple asks this after a push, to
 * know which passes to download again).
 * GET /v1/devices/{deviceLibraryId}/registrations/{passTypeId}?passesUpdatedSince={tag}
 *
 * A pass counts as changed only once an update has been sent to it. Until that happens
 * this answers 204 No Content for every device, exactly as it always has — asking never
 * causes a pass to be re-downloaded. Apple sends no Authorization header on this call.
 */
export async function GET(req: NextRequest, ctx: { params: Params }) {
  const { deviceLibraryId, passTypeId } = await ctx.params;
  const since = parseUpdatedSince(req.nextUrl.searchParams.get("passesUpdatedSince"));

  const updated = await updatedSerialsForDevice(deviceLibraryId, passTypeId, since);
  if (!updated) return new NextResponse(null, { status: 204 });

  return NextResponse.json(updated, { headers: { "Cache-Control": "no-store" } });
}
