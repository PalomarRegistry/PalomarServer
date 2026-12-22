/**
 * The shared BAIF trial: route a capped share of routine verification to the
 * shared BAIF slots, and move a job no slot picked up back to Namespace.
 *
 * GitHub never fails a queued job over to another runner label: a job waiting
 * for `palomar-baif-shared-16x32-v1` waits for up to a day if the host is down
 * or its slots are busy. So the scheduled reconciliation checks every routed
 * run that is still going. If its `verify` job has had no runner for the
 * configured minutes, or the trial is off, the record gets a new execution on
 * the default Namespace profile, the new run is dispatched, and the old run is
 * cancelled. A job a slot has already started is left to finish.
 *
 * The switch is one State file, `config/baif-shared-trial.json`, which a
 * Technical Maintainer edits by an ordinary commit to PalomarSubmissionState.
 * No file, a malformed file or `percent: 0` means off: nothing new is routed,
 * and the next pass moves every routed job still waiting for a slot to
 * Namespace at once.
 */
import { readState } from "./github.js";
import { digest } from "./submission.js";

export const BAIF_SHARED_PROFILE = "palomar-baif-shared-16x32-v1";
export const FALLBACK_PROFILE = "palomar-namespace-16x32-v1";
export const TRIAL_CONFIG_PATH = "config/baif-shared-trial.json";
export const ROUTED_REASON = "Routine verification routed to the shared BAIF slots (trial)";
export const FALLBACK_REASON = "No shared BAIF slot started this run in time; moved to Namespace";
const SCOPES = new Set(["test", "all"]);
const PENDING_JOB_STATUSES = new Set(["queued", "waiting", "pending", "requested"]);

/**
 * `{ schema_version: 1, percent, scope, fallback_minutes }`, or null for off.
 *
 * `percent` (0 to 100) is the share of eligible admissions routed. `scope`
 * `test` routes only Technical Maintainers' test submissions, so the slots can
 * be tried before any submitter's run goes there; `all` routes any eligible
 * public submission. `fallback_minutes` (5 to 120) is how long a routed job may
 * wait for a slot; the ten-minute schedule rounds it up.
 */
export function parseTrialConfig(value) {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join() !== "fallback_minutes,percent,schema_version,scope" ||
      value.schema_version !== 1 || !SCOPES.has(value.scope) ||
      !Number.isSafeInteger(value.percent) || value.percent < 0 || value.percent > 100 ||
      !Number.isSafeInteger(value.fallback_minutes) ||
      value.fallback_minutes < 5 || value.fallback_minutes > 120) {
    console.error("baif-shared", `${TRIAL_CONFIG_PATH} is malformed; the trial is off`);
    return null;
  }
  return value.percent === 0 ? null : value;
}

/** The trial's configuration, or null. A State read failure also reads as off. */
export async function readTrialConfig(env) {
  try {
    return parseTrialConfig((await readState(env, TRIAL_CONFIG_PATH)).value);
  } catch (error) {
    console.error("baif-shared", String(error?.stack ?? error));
    return null;
  }
}

/** A stable bucket from 0 to 99 for a submission id. */
export async function shareBucket(id) {
  return Number.parseInt((await digest(`baif-shared:${id}`)).slice(0, 8), 16) % 100;
}

/**
 * The execution a new admission starts with under the trial, or null.
 *
 * Only an ordinary public verification is eligible: no confidential source
 * (the slots never hold one), no Registry correction, no early repair, and no
 * execution already chosen.
 */
export async function routedExecution(record, config, { attempt, at }) {
  if (!config || record.execution || record.registry_correction || record.confidential ||
      (record.visibility !== undefined && record.visibility !== "public") ||
      record.status !== "verifying" ||
      (config.scope === "test" && record.test_submission !== true)) return null;
  if (await shareBucket(record.id) >= config.percent) return null;
  if (!/^[0-9a-f]{32}$/.test(attempt)) throw new Error("invalid attempt identifier");
  return { attempt, profile: BAIF_SHARED_PROFILE, started_at: at, reason: ROUTED_REASON,
    routed: { schema_version: 1, percent: config.percent } };
}

/** Is this record's current execution one the trial routed to the slots? */
export function isRoutedToSlots(record) {
  const execution = record?.execution;
  return execution?.profile === BAIF_SHARED_PROFILE && execution.routed?.schema_version === 1 &&
    !("from_profile" in execution.routed) && !("operator" in execution) && !("automatic" in execution);
}

/**
 * Should this routed, still-going run move to Namespace?
 *
 * Decided from the run's jobs: once any runner holds `verify`, the slot has it.
 * Before the `verify` job exists the run is still resolving its profile on a
 * hosted runner, which counts as waiting too.
 */
export function fallbackDue(record, run, jobs, config, now = Date.now()) {
  if (!isRoutedToSlots(record) || !run || run.status === "completed") return false;
  const verify = (jobs ?? []).find(job => job?.name === "verify");
  if (verify && (verify.runner_name || !PENDING_JOB_STATUSES.has(verify.status))) return false;
  if (!config) return true;
  const since = Date.parse(verify?.created_at ?? run.started_at ?? record.execution.started_at);
  if (!Number.isFinite(since)) return true;
  return now - since >= config.fallback_minutes * 60_000;
}

/** Could the run be due yet? Saves the jobs request for a run that is too young. */
export function fallbackPossible(record, run, config, now = Date.now()) {
  if (!isRoutedToSlots(record) || !run || run.status === "completed") return false;
  if (!config) return true;
  const since = Date.parse(run.started_at ?? record.execution.started_at);
  return !Number.isFinite(since) || now - since >= config.fallback_minutes * 60_000;
}

/**
 * The record after a fallback: a fresh execution on the default Namespace
 * profile that names the routed attempt and run it replaces, with that phase's
 * run forgotten and its dispatch lease taken by the caller, which dispatches.
 * The routed attempt is not archived as a failed execution, because it did not
 * fail: the new execution records it instead.
 */
export function fallbackProjection(record, phase, run, { attempt, at }) {
  if (!isRoutedToSlots(record)) throw new Error("only a routed execution can fall back");
  if (!/^[0-9a-f]{32}$/.test(attempt) || attempt === record.execution.attempt) {
    throw new Error("invalid or reused fallback attempt");
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(at) || !Number.isSafeInteger(run?.id) || run.id < 1) {
    throw new Error("invalid fallback timestamp or run");
  }
  const next = structuredClone(record);
  next.execution = { attempt, profile: FALLBACK_PROFILE, started_at: at, reason: FALLBACK_REASON,
    routed: { schema_version: 1, from_profile: BAIF_SHARED_PROFILE,
      from_attempt: record.execution.attempt, run_id: run.id } };
  delete next[phase.runField];
  delete next[phase.missesField];
  next[phase.leaseAtField] = at;
  next[phase.leaseCountField] = 1;
  next.events = [...(next.events ?? []), { at, status: next.status,
    note: "Verification moved from the shared BAIF slots to Namespace" }];
  return next;
}
