import type { KimaiResponse } from "../services/kimai-client.js";

export interface TimesheetPageSummary {
  [key: string]: unknown;
  scope: "returned_page";
  /** Matches reported by Kimai, or null when it sent no total. Never inferred from the page. */
  total: number | null;
  count: number;
  page: number;
  size: number;
  has_more: boolean;
  next_page?: number;
  total_pages?: number;
  /** Present only when Kimai's page metadata conflicts with the request or rows. */
  pagination_consistent?: false;
  /** True only when Kimai's own totals prove that this page holds every match. */
  covers_all_matches: boolean;
  duration_seconds: number;
  duration_count: number;
  active_count: number;
  missing_duration_count: number;
  /** True when every entry on this page contributed to duration_seconds. */
  duration_complete: boolean;
  user_ids: Array<number | string | null>;
}

/**
 * Reduce one page of timesheets to counts and a duration sum.
 *
 * Everything the caller can no longer see in the rows has to be stated here
 * instead: running entries (Kimai defaults their duration to 0), entries with no
 * usable duration, whose time it is, and whether other pages exist.
 */
export function summarizeTimesheetPage(
  response: KimaiResponse<unknown>,
  page: number,
  size: number
): TimesheetPageSummary {
  // extractItems() wraps an unrecognized body as one row, which is harmless when
  // the row is shown and a wrong count when it is not.
  if (!Array.isArray(response.data)) {
    throw new Error("Kimai did not return a timesheet list, so no summary was calculated.");
  }

  const items = response.data;
  const { page: current = page, per_page: perPage = size, total_count: total = null, total_pages: pages } = response.pagination;
  if (![current, perPage].every((n) => Number.isSafeInteger(n) && n > 0) ||
      !Number.isSafeInteger(current * perPage) ||
      (pages !== undefined && (!Number.isSafeInteger(pages) || pages < 0)) ||
      (total !== null && (!Number.isSafeInteger(total) || total < 0))) {
    throw new Error("Kimai returned invalid pagination metadata for this timesheet summary.");
  }
  // A server may silently cap the requested size. Use its effective page size
  // and the strongest available evidence, including an exact full last page.
  const offset = (current - 1) * perPage;
  const expectedRows = total === null ? null : Math.min(perPage, Math.max(0, total - offset));
  const inconsistent = current !== page || items.length > perPage ||
    (expectedRows !== null && items.length !== expectedRows) ||
    (pages !== undefined && (
      (pages < current && items.length > 0) ||
      (pages > current && items.length < perPage) ||
      (total !== null && pages !== Math.ceil(total / perPage) && !(total === 0 && pages === 1))
    ));
  const more = pages !== undefined ? current < pages :
    total !== null ? offset + items.length < total : items.length === perPage;
  const users = new Set<number | string | null>();
  let seconds = 0;
  let counted = 0;
  let active = 0;
  let missing = 0;

  for (const item of items) {
    const entry = (item && typeof item === "object" ? item : null) as Record<string, unknown> | null;
    users.add(userId(entry?.user));

    if (entry && (entry.end === null || entry.end === undefined || entry.end === "")) {
      active += 1;
    } else if (entry && Number.isSafeInteger(entry.duration) && (entry.duration as number) >= 0) {
      seconds += entry.duration as number;
      if (!Number.isSafeInteger(seconds)) throw new Error("The timesheet duration sum exceeds the safe integer range.");
      counted += 1;
    } else {
      missing += 1;
    }
  }

  return {
    scope: "returned_page",
    total,
    count: items.length,
    page: current,
    size: perPage,
    has_more: more,
    ...(more ? { next_page: current + 1 } : {}),
    ...(pages !== undefined ? { total_pages: pages } : {}),
    ...(inconsistent ? { pagination_consistent: false as const } : {}),
    covers_all_matches: !inconsistent && current === 1 && !more && total === items.length,
    duration_seconds: seconds,
    duration_count: counted,
    active_count: active,
    missing_duration_count: missing,
    duration_complete: counted === items.length,
    user_ids: [...users]
  };
}

export function formatTimesheetSummary(summary: TimesheetPageSummary): string {
  const coverage = summary.pagination_consistent === false
    ? "Inconsistent paging metadata. Check the records before combining pages."
    : summary.covers_all_matches
    ? "This page holds every matching entry."
    : summary.has_more
      ? `Page total only. Check page ${summary.next_page} for more entries.`
      : "Page total only. It does not establish a total for every matching entry.";

  return [
    "# Kimai Timesheet Page Summary",
    "",
    `${summary.count} of ${summary.total ?? "an unreported number of"} matching entries on page ${summary.page}. ${coverage}`,
    "",
    `- duration_seconds: ${summary.duration_seconds} (from ${summary.duration_count} stopped entries)`,
    `- running entries, excluded: ${summary.active_count}`,
    `- entries without a usable duration, excluded: ${summary.missing_duration_count}`,
    `- user IDs: ${summary.user_ids.map((id) => id ?? "unknown").join(", ") || "none"}`
  ].join("\n");
}

/** `user` is an ID normally and an object when the caller asked for full records. */
function userId(user: unknown): number | string | null {
  const id = user && typeof user === "object" ? (user as Record<string, unknown>).id : user;
  return typeof id === "number" || typeof id === "string" ? id : null;
}
