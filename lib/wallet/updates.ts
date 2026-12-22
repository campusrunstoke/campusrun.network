import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { passRegistrations, passes } from "@/lib/db/schema";

/**
 * Who a Send update would reach right now, for one campaign. Read-only: counting never
 * touches a pass, a registration or Apple.
 *
 * A pass is in the audience when at least one device still has it registered with a push
 * token we can use — that is Apple's own condition for delivering an update. Test passes
 * are never in it. Android and web-version users have no pass, so they can't be either.
 */
export type UpdateAudience = {
  passes: number; // people: passes with at least one usable registration
  devices: number; // distinct push tokens behind those passes (one person, two iPhones = 2)
  inWallet: number; // passes Apple last told us are in a Wallet ("Still in Wallet")
  unreachable: number; // in a Wallet, but with no usable push token on file
};

export async function updateAudience(campaignId: string): Promise<UpdateAudience> {
  // Only registrations we could actually push to: a token on file, not marked dead (410).
  const usable = and(
    eq(passRegistrations.passSerial, passes.serial),
    ne(passRegistrations.pushToken, ""),
    isNull(passRegistrations.pushDeadAt),
  );
  const [row] = await db
    .select({
      passes: sql<number>`count(distinct ${passes.serial}) filter (where ${passRegistrations.id} is not null)::int`,
      devices: sql<number>`count(distinct ${passRegistrations.pushToken})::int`,
      inWallet: sql<number>`count(distinct ${passes.serial}) filter (where ${passes.status} = 'added')::int`,
      unreachable: sql<number>`count(distinct ${passes.serial}) filter (where ${passes.status} = 'added' and ${passRegistrations.id} is null)::int`,
    })
    .from(passes)
    .leftJoin(passRegistrations, usable)
    .where(and(eq(passes.campaignId, campaignId), eq(passes.isTest, false)));
  return row;
}
