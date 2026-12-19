// How long a submission that has passed verification can expect to wait for
// its automated review to start. The review itself usually takes minutes; the
// wait before it can take hours when reviews back up, and a page that showed
// only the first figure made a queued submission look stuck.

import { readState } from "./github.js";
import { OPEN_INDEX_PATH, reviewerOpen } from "./state-contract.js";
import { statePath } from "./submission.js";

// Only waits for reviews that started this recently count, and only the most
// recent of those, so the figure follows the current backlog rather than
// averaging it with quieter weeks.
export const RECENT_WAIT_WINDOW_SECONDS = 7 * 24 * 3600;
export const RECENT_WAIT_SAMPLES = 10;
// Each open record is one State read. Past this the summary is not computed at
// all, rather than spending a status poll's subrequest budget on it.
export const MAX_QUEUE_READS = 200;
// Status pages poll, and every waiting submission's page asks the same
// question, so one answer is shared within an isolate for this long.
const CACHE_MILLISECONDS = 5 * 60 * 1000;

function instant(value) {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Seconds from a record first reaching `awaiting-review` to its first review
 * starting after that, or null when the record does not show both.
 *
 * Taken from the timeline rather than `review_started_at`, which a retried
 * review overwrites and which would then also count the first attempt.
 */
export function reviewWait(record) {
  const events = Array.isArray(record?.events) ? record.events : [];
  const queued = events.findIndex((event) => event?.status === "awaiting-review");
  if (queued < 0) return null;
  const started = events.slice(queued + 1).find((event) => event?.status === "reviewing");
  const from = instant(events[queued].at);
  const to = instant(started?.at);
  if (from === null || to === null || to < from) return null;
  return { seconds: (to - from) / 1000, startedAt: to };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)]) : null;
}

/**
 * The queue as one waiting submission's page shows it: how many submissions
 * are waiting for review, how many of those the reviewer takes before this
 * one, and the median recent wait from passing verification to review start.
 *
 * Counts and a duration only. Nothing here names another submission.
 * The reviewer takes the oldest waiting submission first, by `created_at`
 * and then id, so that is the order `ahead` counts in.
 */
export function reviewQueueSummary(records, { id, now }) {
  const waiting = records.filter((record) => record?.status === "awaiting-review");
  if (!waiting.length) return null;
  const self = waiting.find((record) => record.id === id);
  const order = (record) => [record.created_at ?? "", record.id];
  const ahead = self
    ? waiting.filter((record) => {
        const [a, b] = [order(record), order(self)];
        return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
      }).length
    : null;
  const recent = records
    .map(reviewWait)
    .filter((wait) => wait && now - wait.startedAt <= RECENT_WAIT_WINDOW_SECONDS * 1000)
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, RECENT_WAIT_SAMPLES);
  return {
    waiting: waiting.length,
    ahead,
    typical_wait_seconds: median(recent.map((wait) => wait.seconds)),
  };
}

let cached = null;

/** Forget the shared answer. Tests change State between requests. */
export function forgetReviewQueue() {
  cached = null;
}

async function openRecords(env) {
  const now = Date.now();
  if (cached && cached.repo === env.STATE_REPO && now - cached.at < CACHE_MILLISECONDS) {
    return cached.records;
  }
  const ids = reviewerOpen((await readState(env, OPEN_INDEX_PATH)).value);
  if (ids.length > MAX_QUEUE_READS) return null;
  const records = (await Promise.all(
    ids.map((name) => readState(env, statePath(name, "state.json"))),
  )).map((entry) => entry.value).filter(Boolean);
  cached = { repo: env.STATE_REPO, at: now, records };
  return records;
}

/**
 * The summary for a submission waiting for review, or null when it is not
 * waiting or the queue cannot be read. An unreadable queue only means the page
 * says less; it never stops the status page answering.
 */
export async function reviewQueue(env, record) {
  if (record.status !== "awaiting-review") return null;
  try {
    const records = await openRecords(env);
    if (!records) return null;
    // This record is read fresh for the page, so it counts even if the shared
    // answer predates it reaching the queue.
    const current = [...records.filter((item) => item.id !== record.id), record];
    return reviewQueueSummary(current, { id: record.id, now: Date.now() });
  } catch (error) {
    console.error("review-queue", String(error?.message ?? error));
    return null;
  }
}
