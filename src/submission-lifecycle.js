/**
 * Durable submission lifecycle and scheduled maintenance.
 *
 * This module owns validated admission/reviewer index reads, their optimistic
 * writes, verification reconciliation, and abandoned-intake cleanup. Route
 * policy and HTTP presentation stay in the Worker composition root.
 */

import { confidentialRunsConfigured } from "./confidential-intake.js";
import { confidentialRunInputs } from "./confidential.js";
import {
  fallbackDue,
  fallbackPossible,
  fallbackProjection,
  isRoutedToSlots,
  readTrialConfig,
} from "./baif-shared.js";
import {
  cancelRun,
  deleteState,
  dispatchVerification,
  dispatchReviewer,
  findVerificationRun,
  GitHubError,
  listRunJobs,
  listState,
  readState,
  writeState,
} from "./github.js";
import { authorizationRelationshipLabel } from "./intake-contract.js";
import { recordedAt, statePath } from "./submission.js";
import { escalationDecision, maybeEscalate } from "./resource-escalation.js";
import { reconcileRateResets } from "./rate-reset.js";
import {
  INFLIGHT_INDEX_PATH,
  inflightOpen,
  OPEN_INDEX_PATH,
  reviewerOpen,
  StateContractError,
} from "./state-contract.js";

// GitHub normally lists a dispatched run within seconds. Waiting five minutes
// before retrying makes a successful-but-ambiguous dispatch overwhelmingly
// likely to be found first, while the ten-minute scheduled pass still repairs
// a crash before dispatch or a rejected dispatch without operator action.
const DISPATCH_RETRY_MS = 5 * 60_000;
const MAX_DISPATCH_ATTEMPTS = 3;

async function readContractIndex(env, path, validate) {
  let index;
  try {
    index = await readState(env, path);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new StateContractError(`${path} must contain valid JSON`);
  }
  return { ...index, open: validate(index.value) };
}

export function readInflightIndex(env) {
  return readContractIndex(env, INFLIGHT_INDEX_PATH, inflightOpen);
}

function readReviewerIndex(env) {
  return readContractIndex(env, OPEN_INDEX_PATH, reviewerOpen);
}

function reportStateContract(error) {
  console.error("state-contract", error.message);
}

export function activeSubmissionPhase(record) {
  if (record.status === "preflighting") {
    return {
      mode: "preflight",
      runField: "preflight_run",
      missesField: "preflight_run_misses",
      leaseAtField: "preflight_dispatch_lease_at",
      leaseCountField: "preflight_dispatch_lease_count",
    };
  }
  if (record.status === "verifying") {
    return {
      mode: record.registry_correction ? "correction" : "full",
      runField: "run",
      missesField: "run_misses",
      leaseAtField: "dispatch_lease_at",
      leaseCountField: "dispatch_lease_count",
    };
  }
  return null;
}

function clearPhaseOutbox(record, phase) {
  delete record[phase.missesField];
  delete record[phase.leaseAtField];
  delete record[phase.leaseCountField];
}

async function failUnrecoverableRun(env, item, record, phase, note) {
  const status = phase.mode === "preflight" ? "preflight-failed" : "dispatch-lost";
  const failed = {
    ...record.value,
    status,
    failure: {
      schema_version: 1,
      mode: phase.mode,
      run: record.value[phase.runField] ?? null,
      diagnostics: [{
        code: "palomar.dispatch_lost",
        stage: "dispatch",
        owner: "palomar",
        summary: "Palomar lost track of the workflow run it started.",
        explanation: note,
        next_action: "Do not change the repository. Retry the same commit later.",
        retryable: true,
        repairable: false,
      }],
    },
    events: [
      ...record.value.events,
      { at: recordedAt(), status, note },
    ],
  };
  clearPhaseOutbox(failed, phase);
  await writeState(
    env,
    statePath(item.id, "state.json"),
    failed,
    `Fail unrecoverable ${phase.mode} ${item.id}`,
    record.sha,
  );
}

/**
 * Where a record's verification runs, decided by its durable visibility.
 *
 * A confidential record names its run repository, and that name must still
 * be the configured one. Anything else fails closed: dispatching a
 * confidential submission to the public repository would make public exactly what
 * the mode exists to hold back, and there is no later undo.
 */
export function verificationOrigin(env, record) {
  if (record?.visibility === undefined || record?.visibility === "public") {
    if (record?.confidential !== undefined) {
      throw new StateContractError(`${record?.id}: a public record carries a confidential block`);
    }
    return { repository: env.SUBMISSION_REPO, workflow: env.VERIFY_WORKFLOW, private: false };
  }
  if (record.visibility !== "confidential") {
    throw new StateContractError(`${record.id}: unknown visibility`);
  }
  // Every confidential run is in the one configured private caller, so the
  // record names no repository; without that configuration nothing runs.
  if (!confidentialRunsConfigured(env)) {
    throw new StateContractError(`${record.id}: confidential runs are not configured`);
  }
  return {
    repository: env.CONFIDENTIAL_RUNS_REPO,
    workflow: env.CONFIDENTIAL_VERIFY_WORKFLOW,
    private: true,
  };
}

/** Dispatch the verification described entirely by one durable State record. */
export async function dispatchSubmissionVerification(env, record, mode = "full") {
  const effectiveMode = record.registry_correction ? "correction" : mode;
  const origin = verificationOrigin(env, record);
  // A confidential job gets its source as a presigned read of the tarball,
  // and the tombstone URL it checks before starting and before each upload.
  const extraInputs = origin.private ? await confidentialRunInputs(env, record) : null;
  return dispatchVerification(env, {
    origin,
    extraInputs,
    repositoryName: record.repository,
    commit: record.commit,
    requestId: record.id,
    executionProfile: record.execution?.profile,
    executionAttempt: record.execution?.attempt,
    mode: effectiveMode,
    options: {
      authorization_relationship: authorizationRelationshipLabel(
        record.authorization.relationship,
      ),
      ...Object.fromEntries(
        Object.entries(record.requested_paths ?? {}).filter(([, value]) => value),
      ),
      ...(record.authorization.evidence
        ? { authorization_evidence: record.authorization.evidence }
        : {}),
      ...(record.existing_id ? { existing_id: record.existing_id } : {}),
      ...(record.registry_correction
        ? { registry_correction: JSON.stringify(record.registry_correction) }
        : {}),
      // The submitter's notes are deliberately absent. Dispatch inputs are
      // world-readable on the public submission repository's run page, the
      // form promises the notes never reach that workflow, and the workflow
      // never reads them: the AI review takes them from the private State
      // record.
    },
  });
}

/**
 * Say that a submission has work outstanding.
 *
 * The reviewer's pass used to find its work by listing `submissions/`, which is
 * an API call per submission per pass however few of them are moving, and which
 * stops working altogether at the thousand names the contents API will list.
 * It reads `index/open.json` instead, so a pass costs the queue rather than the
 * size of the registry.
 *
 * Admission adds its first queue entry inside the atomic admission commit.
 * This helper repairs or reopens the queue later, after verification or a
 * submitter retry. It remains an optimistic single-file update because the
 * surrounding record transition is deliberately ordered and retryable.
 */
export async function openSubmission(env, id) {
  const index = await readReviewerIndex(env);
  const open = index.open;
  if (open.includes(id)) return;
  await writeState(
    env,
    OPEN_INDEX_PATH,
    { ...index.value, open: [...open, id] },
    `Open ${id}`,
    index.sha,
  );
}

export async function assertInflightContract(env) {
  await readInflightIndex(env);
}

export async function release(env, id) {
  const inflight = await readInflightIndex(env);
  const open = inflight.open;
  const changed = open.some((item) => item.id === id);
  if (!changed) return;
  await writeState(env, INFLIGHT_INDEX_PATH,
                   { open: open.filter((item) => item.id !== id) },
                   `Release ${id}`, inflight.sha);
}

/**
 * Move a routed run that no shared BAIF slot has started to Namespace.
 *
 * The new execution is committed first, conditionally on the record read in
 * this pass, then dispatched under the lease that commit took, as a preflight
 * that passes is. Only then is the old run cancelled: a cancellation that fails
 * leaves a run whose attempt no longer matches the record, so it can settle
 * nothing, and a later pass never looks at it again. Answers whether the record
 * changed, so the caller holds its slot and moves on.
 */
async function fallBackFromSlots(env, item, record, phase, run, origin, trial) {
  if (origin.private || !fallbackPossible(record.value, run, trial)) return false;
  const jobs = await listRunJobs(env, run.id, { origin });
  if (!fallbackDue(record.value, run, jobs, trial)) return false;
  const next = fallbackProjection(record.value, phase, run, {
    attempt: crypto.randomUUID().replaceAll("-", ""), at: recordedAt(),
  });
  try {
    await writeState(env, statePath(item.id, "state.json"), next,
                     `Move ${item.id} from the shared BAIF slots to Namespace`, record.sha);
  } catch (error) {
    // Another pass changed the record first; it will be looked at again.
    if (error instanceof GitHubError && [409, 422].includes(error.status)) return true;
    throw error;
  }
  console.log("baif-shared", "fallback", item.id, run.id);
  try {
    await dispatchSubmissionVerification(env, next, phase.mode);
  } catch (error) {
    // The lease is durable: the ordinary outbox retries after DISPATCH_RETRY_MS.
    console.error(`${phase.mode}-dispatch`, item.id, error?.stack ?? String(error));
  }
  await cancelRun(env, run.id, { origin }).catch((error) => {
    console.error("baif-shared", "cancel", item.id, run.id, String(error?.stack ?? error));
  });
  return true;
}

/**
 * Free admission slots whose submissions have finished.
 *
 * Slots used to be released only when the submitter's page polled, so closing
 * the tab held one forever and enough abandoned submissions would wedge
 * intake. This runs on a schedule instead, so nothing depends on a browser
 * staying open. It may throw after committing safe partial progress: in
 * particular it releases unrelated terminal reservations, then fails the run
 * if a malformed reviewer queue kept a successful verification from settling.
 */
export async function reconcile(env) {
  const inflight = await readInflightIndex(env);
  const open = inflight.open;
  const still = [];
  let reviewerQueueUnavailable = false;
  const dispatchFailures = [];
  const escalationFailures = [];
  // Read once per pass, and only if some record is routed to the slots.
  let trial;
  for (const item of open) {
    const record = await readState(env, statePath(item.id, "state.json"));
    if (!record.value) continue;               // vanished: do not hold its slot
    if (record.value.status === "verification-reporting") {
      // Preserve capacity until the authenticated failure is available; this
      // keeps automatic escalation independent of an open browser tab.
      still.push(item);
      continue;
    }
    if (escalationDecision(record.value)) {
      try {
        await maybeEscalate(env, record.value);
      } catch (error) {
        console.error("resource-retry", item.id, error?.stack ?? String(error));
        escalationFailures.push(`${item.id}: ${error}`);
      }
      // A competing retry may have committed while our snapshot was stale.
      // Keep its reservation even if our own conditional commit lost.
      still.push(item);
      continue;
    }
    const phase = activeSubmissionPhase(record.value);
    if (!phase) continue;
    const pinned = record.value[phase.runField]?.id ?? null;
    let origin;
    try {
      origin = verificationOrigin(env, record.value);
    } catch (error) {
      if (!(error instanceof StateContractError)) throw error;
      reportStateContract(error);
      dispatchFailures.push(`${item.id}: ${error.message}`);
      still.push(item);
      continue;
    }
    const { run, complete } = await findVerificationRun(env, item.id, {
      origin,
      pinnedRunId: pinned,
      since: record.value.execution?.started_at ?? record.value.created_at,
      executionAttempt: record.value.execution?.attempt,
      mode: phase.mode,
    });

    // The same pinning that `refresh` in `src/index.js` documents, and for the
    // same reason: the submission id is in a public run name, so a second run
    // carrying it must not settle this record. Missing here before, and this is
    // the path that runs with nobody watching.
    if (pinned && run && run.id !== pinned) {
      still.push(item);
      continue;
    }

    // Pin a run that is not finished yet, and forget any miss recorded before it
    // was found. Waiting for a run to complete before writing it down meant
    // every pass searched by name again, and meant a miss recorded an hour ago
    // still counted against a run that has been answering ever since.
    //
    // Only for a run still going: a completed one is written by the settle
    // below, in the same commit as the status it produced, and writing it twice
    // here would leave the second write holding a sha the first one replaced.
    if (run && run.status !== "completed" && (!pinned || record.value[phase.missesField])) {
      const seen = { ...record.value, [phase.runField]: run };
      clearPhaseOutbox(seen, phase);
      await writeState(env, statePath(item.id, "state.json"), seen,
                       `Pin the ${phase.mode} run for ${item.id}`, record.sha);
      still.push(item);
      continue;
    }

    if (run && run.status !== "completed" && isRoutedToSlots(record.value)) {
      try {
        if (trial === undefined) trial = await readTrialConfig(env);
        if (await fallBackFromSlots(env, item, record, phase, run, origin, trial)) {
          still.push(item);
          continue;
        }
      } catch (error) {
        console.error("baif-shared", item.id, error?.stack ?? String(error));
        dispatchFailures.push(`${item.id}: shared BAIF fallback: ${error}`);
        still.push(item);
        continue;
      }
    }

    if (run?.status === "completed") {
      if (phase.mode === "preflight" && run.conclusion === "success") {
        const queuedAt = recordedAt();
        const verifying = {
          ...record.value,
          [phase.runField]: run,
          status: "verifying",
          dispatch_lease_at: queuedAt,
          dispatch_lease_count: 1,
          events: [
            ...record.value.events,
            { at: queuedAt, status: "verifying", note: "Preflight passed; verification queued" },
          ],
        };
        clearPhaseOutbox(verifying, phase);
        await writeState(
          env,
          statePath(item.id, "state.json"),
          verifying,
          `Queue full verification for ${item.id}`,
          record.sha,
        );
        try {
          await dispatchSubmissionVerification(env, verifying, "full");
        } catch (error) {
          console.error("verification-dispatch", item.id, error?.stack ?? String(error));
          dispatchFailures.push(`${item.id}: ${error}`);
        }
        still.push(item);
        continue;
      }
      const settled = phase.mode === "preflight"
        ? "preflight-reporting"
        : run.conclusion === "success" ? "awaiting-review" : "verification-reporting";
      // Before the record stops saying `verifying`, and not caught. A failure
      // here has to leave something that will be tried again, and the only
      // thing that gets retried is a submission still in flight. The reviewer's
      // weekly sweep would rebuild the whole index eventually, but a week is
      // not a repair for a submitter waiting on a review.
      if (["awaiting-review", "preflight-reporting", "verification-reporting"].includes(settled)) {
        if (reviewerQueueUnavailable) {
          still.push(item);
          continue;
        }
        try {
          await openSubmission(env, item.id);
        } catch (error) {
          if (!(error instanceof StateContractError)) throw error;
          reportStateContract(error);
          reviewerQueueUnavailable = true;
          still.push(item);
          continue;
        }
      }
      const done = {
        ...record.value,
        [phase.runField]: run,
        status: settled,
        events: [...record.value.events,
                 {
                   at: recordedAt(),
                   status: settled,
                   note: `${phase.mode === "preflight" ? "Preflight" : "Verification"} ${run.conclusion}`,
                 }],
      };
      clearPhaseOutbox(done, phase);
      await writeState(env, statePath(item.id, "state.json"), done,
                       `Reconcile ${item.id}`, record.sha);
      if (settled === "verification-reporting") still.push(item);
      if (["awaiting-review", "preflight-reporting", "verification-reporting"].includes(settled)) {
        // Idempotent and cheap. A submission that settles without an entry here
        // is one the reviewer's pass never looks at. The reviewer can rebuild
        // the derived queue on its maintenance path, but this server never
        // treats a missing id or malformed queue as an empty one.
        await dispatchReviewer(env).catch(() => false);
      }
      continue;
    }

    // An active record with no pinned run is its mode-specific durable outbox.
    // Search before dispatching: workflow_dispatch returns no run id, so a
    // crash after GitHub accepted it is indistinguishable from a crash before
    // the request unless the run is recovered by name. Only a complete search
    // may authorize a retry; a truncated search leaves the item pending.
    if (!run && complete && pinned) {
      await failUnrecoverableRun(
        env,
        item,
        record,
        phase,
        "The pinned verification run no longer exists",
      );
      continue;
    }
    if (!run && complete && !pinned) {
      const now = Date.now();
      const leaseAt = Date.parse(record.value[phase.leaseAtField] ?? record.value.created_at);
      const age = Number.isFinite(leaseAt) && leaseAt <= now ? now - leaseAt : Infinity;
      if (age >= DISPATCH_RETRY_MS) {
        const attempts = Number(record.value[phase.leaseCountField] ?? 0);
        if (!Number.isSafeInteger(attempts) || attempts < 0) {
          dispatchFailures.push(`${item.id}: ${phase.mode} dispatch attempt state is invalid`);
          still.push(item);
          continue;
        }
        if (attempts >= MAX_DISPATCH_ATTEMPTS) {
          await failUnrecoverableRun(
            env,
            item,
            record,
            phase,
            `Verification dispatch was not discoverable after ${attempts} attempts`,
          );
          continue;
        }
        const claimed = {
          ...record.value,
          [phase.leaseAtField]: recordedAt(),
          [phase.leaseCountField]: attempts + 1,
        };
        try {
          await writeState(
            env,
            statePath(item.id, "state.json"),
            claimed,
            `Claim ${phase.mode} dispatch for ${item.id}`,
            record.sha,
          );
        } catch (error) {
          // Another lifecycle pass claimed this exact outbox item. It will
          // dispatch, or its lease will expire and a later pass will retry.
          if (error instanceof GitHubError && [409, 422].includes(error.status)) {
            still.push(item);
            continue;
          }
          throw error;
        }
        try {
          await dispatchSubmissionVerification(env, claimed, phase.mode);
        } catch (error) {
          console.error(`${phase.mode}-dispatch`, item.id, error?.stack ?? String(error));
          dispatchFailures.push(`${item.id}: ${error}`);
        }
      }
    }
    still.push(item);
  }
  if (still.length !== open.length) {
    await writeState(env, INFLIGHT_INDEX_PATH, { open: still },
                     "Reconcile admissions", inflight.sha);
  }
  if (reviewerQueueUnavailable) {
    throw new StateContractError(
      `${OPEN_INDEX_PATH} is unavailable; successful verification was not queued`,
    );
  }
  if (dispatchFailures.length) {
    throw new Error(`verification dispatch retry failed: ${dispatchFailures.join("; ")}`);
  }
  if (escalationFailures.length) {
    throw new Error(`resource retry failed: ${escalationFailures.join("; ")}`);
  }
  return { released: open.length - still.length, open: still.length };
}

/**
 * How long an unconsumed intake record is kept.
 *
 * A quarter of an hour, because this is what decides how much of the ceiling on
 * concurrent intake one address can hold at once. Nothing authenticates a
 * submitter before the record is written, and the address throttle allows five
 * intakes a minute, so how long a record is kept multiplied by that rate is
 * roughly what one host occupies. An hour was several times the whole ceiling,
 * which made filling it a for-loop from one machine and left everybody else
 * refused until the flood stopped.
 *
 * This is traffic shaping and not a bound, and it is worth being exact about
 * why. Records are discarded on a schedule rather than the instant they lapse,
 * so the occupancy from one address swings between about a third of the ceiling
 * just after a sweep and about two thirds just before the next one. The
 * throttle is counted per data centre and settles rather than being exact, so
 * two data centres are two allowances. What this buys is that the simple
 * version of the attack no longer works and the expensive version has to be
 * distributed and sustained; `MAX_PENDING` remains the backstop behind it, and
 * a reservation nobody can take twice would be the only real guarantee.
 *
 * It is still far longer than the round trip it exists for. A browser sign-in
 * is a redirect to GitHub and back, and the agent path is two API calls, both
 * of them minutes at the outside.
 */
export const PENDING_TTL_MS = 15 * 60_000;

/**
 * Discard intake records nobody came back for.
 *
 * A pending record is written before the submitter is sent to GitHub. Most are
 * consumed seconds later; the ones from an abandoned sign-in are never
 * consumed at all, and without this they accumulate for the life of the
 * registry. They hold what somebody typed, so they are not kept indefinitely
 * for no reason.
 *
 * What stops a lapsed record being used is the route that reads it, which
 * treats anything past `PENDING_TTL_MS` as gone. This is what stops it taking
 * up room, and it runs on a schedule, so the two are not the same moment.
 */
export async function sweepPending(env, now = Date.now()) {
  let removed = 0;
  for (const item of await listState(env, "pending")) {
    if (item.type !== "file" || !item.name.endsWith(".json")) continue;
    const record = await readState(env, `pending/${item.name}`);
    const created = Date.parse(record.value?.created_at ?? "");
    if (Number.isFinite(created) && now - created < PENDING_TTL_MS) continue;
    if (await deleteState(env, `pending/${item.name}`, item.sha, "Discard an abandoned intake")) {
      removed += 1;
    }
  }
  return removed;
}

/**
 * Run independent maintenance tasks and surface every failed task.
 *
 * One failure must not prevent the other task from making safe progress. The
 * aggregate throw happens only after all attempts, so the platform records a
 * failed cron invocation without abandoning cleanup that still works.
 */
export async function scheduledMaintenance(env) {
  const failures = [];
  for (const [what, task] of [
    ["reconcile", reconcile], ["sweepPending", sweepPending], ["rateResets", reconcileRateResets],
  ]) {
    try {
      await task(env);
    } catch (error) {
      console.error("scheduled", what, String(error?.stack ?? error));
      failures.push(`${what}: ${error}`);
    }
  }
  if (failures.length) throw new Error(`the scheduled pass failed: ${failures.join("; ")}`);
}
