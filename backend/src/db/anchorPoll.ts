/**
 * Persistence for the runner's anchor poll: which transfers are still open,
 * the once-only status transitions, the re-auth mark, and the minimum job
 * lease that keeps two instances off the same pass.
 */
import { randomBytes } from "node:crypto";
import { and, eq, isNotNull, isNull, lt, notInArray, or } from "drizzle-orm";

import type { Db } from "./client.js";
import { anchorStatusTransitions, bookings, cashOuts, jobLeases, type HoldReleaseReason } from "./schema.js";
import type { BookingRow } from "./bookings.js";
import type { CashOutRow } from "./cashOuts.js";

const FINAL_DEPOSIT_STATUSES = ["completed", "error", "expired", "refunded", "no_market", "too_small", "too_large"];

export async function listOpenAnchorDeposits(db: Db): Promise<BookingRow[]> {
  return db
    .select()
    .from(bookings)
    .where(
      and(
        isNotNull(bookings.anchorDepositId),
        isNull(bookings.escrowState),
        or(isNull(bookings.anchorDepositStatus), notInArray(bookings.anchorDepositStatus, FINAL_DEPOSIT_STATUSES)),
      ),
    );
}

export async function listOpenCashOuts(db: Db): Promise<CashOutRow[]> {
  return db
    .select()
    .from(cashOuts)
    .where(and(notInArray(cashOuts.status, ["paid_out", "failed", "awaiting_signature"])));
}

export async function recordAnchorStatusTransition(
  db: Db,
  kind: "deposit" | "cash-out",
  subjectId: string,
  previousStatus: string | null,
  status: string,
  createdAt: number,
): Promise<void> {
  if (previousStatus === status) return;
  await db.insert(anchorStatusTransitions).values({
    id: randomBytes(16).toString("hex"),
    kind,
    subjectId,
    previousStatus,
    status,
    createdAt,
  });
}

export async function listAnchorStatusTransitions(
  db: Db,
  kind: "deposit" | "cash-out",
  subjectId: string,
): Promise<{ previousStatus: string | null; status: string }[]> {
  return db
    .select({
      previousStatus: anchorStatusTransitions.previousStatus,
      status: anchorStatusTransitions.status,
    })
    .from(anchorStatusTransitions)
    .where(and(eq(anchorStatusTransitions.kind, kind), eq(anchorStatusTransitions.subjectId, subjectId)));
}

export async function setDepositNeedsReauth(db: Db, bookingId: string, needsReauth: boolean): Promise<void> {
  await db.update(bookings).set({ anchorDepositNeedsReauth: needsReauth ? 1 : 0 }).where(eq(bookings.id, bookingId));
}

export async function setCashOutNeedsReauth(db: Db, id: string, needsReauth: boolean): Promise<void> {
  await db.update(cashOuts).set({ needsReauth: needsReauth ? 1 : 0 }).where(eq(cashOuts.id, id));
}

/** Ends an unpaid hold and records why. A declined or already released hold
 * is left alone. */
export async function releaseHoldWithReason(
  db: Db,
  bookingId: string,
  now: number,
  reason: HoldReleaseReason,
): Promise<boolean> {
  const result = await db
    .update(bookings)
    .set({ holdExpiresAt: now - 1, holdReleasedAt: now, holdReleaseReason: reason })
    .where(
      and(
        eq(bookings.id, bookingId),
        isNull(bookings.escrowState),
        isNull(bookings.declinedAt),
        isNull(bookings.holdReleasedAt),
      ),
    );
  return result.changes > 0;
}

export async function acquireJobLease(
  db: Db,
  name: string,
  owner: string,
  nowMs: number,
  ttlMs: number,
): Promise<boolean> {
  const expiresAt = nowMs + ttlMs;
  db.insert(jobLeases)
    .values({ name, owner, expiresAt })
    .onConflictDoNothing()
    .run();
  const taken = await db
    .update(jobLeases)
    .set({ owner, expiresAt })
    .where(and(eq(jobLeases.name, name), or(eq(jobLeases.owner, owner), lt(jobLeases.expiresAt, nowMs))));
  return taken.changes > 0;
}

export async function releaseJobLease(db: Db, name: string, owner: string): Promise<void> {
  await db.delete(jobLeases).where(and(eq(jobLeases.name, name), eq(jobLeases.owner, owner)));
}
