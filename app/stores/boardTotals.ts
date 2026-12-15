/**
 * RS-V4 P2 W1-pages (#171): the deal counts and sums of the whole Pipeline board.
 *
 * The Pipeline loads its deals one page at a time, so a column header built from the loaded cards would undercount
 * (192 of 1,500 deals). `dashboard.summary` (#227) counts every deal in one call. Pure TSX (the route is in
 * `coreRoute.ts`), so it tests without a core.
 */
import { viaPort } from "./coreRoute";
import { type BoardTotals, boardTotals } from "./pipeline";

/**
 * The counts and sums of every deal, or `null` when the worker does not answer `Dashboard.summary` (not started, a
 * binary without the op, the legacy core) or its answer cannot be read. It never throws: the screen then keeps the
 * numbers of the loaded cards, which on the legacy core are all of them.
 */
export async function dealBoardTotals(): Promise<BoardTotals | null> {
  try {
    const viaWorker = viaPort("Dashboard.summary", []);
    if (viaWorker === null) return null;
    return boardTotals(await viaWorker);
  } catch {
    return null;
  }
}
