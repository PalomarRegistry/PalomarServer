import assert from "node:assert/strict";
import test from "node:test";
import {
  BAIF_SHARED_PROFILE, FALLBACK_PROFILE, TRIAL_CONFIG_PATH, fallbackDue, fallbackPossible,
  fallbackProjection, isRoutedToSlots, parseTrialConfig, routedExecution, shareBucket,
} from "../src/baif-shared.js";

const at = "2026-12-22T03:00:00Z";
const attempt = "a".repeat(32);
const config = { schema_version: 1, percent: 100, scope: "all", fallback_minutes: 10 };
const phase = { mode: "full", runField: "run", missesField: "run_misses",
  leaseAtField: "dispatch_lease_at", leaseCountField: "dispatch_lease_count" };

function admitted(change = {}) {
  return { id: "abcdefghijkl", status: "verifying", repository: "owner/project", commit: "c".repeat(40),
    owner: "owner", submitter: "someone", authorization: { relationship: "maintainer" },
    created_at: at, events: [], ...change };
}
async function routed(change = {}) {
  const record = admitted(change);
  return { ...record, execution: await routedExecution(record, config, { attempt, at }) };
}

test("the trial switch is closed, and anything but a valid share reads as off", () => {
  assert.deepEqual(parseTrialConfig(config), config);
  assert.equal(parseTrialConfig(null), null);
  assert.equal(parseTrialConfig({ ...config, percent: 0 }), null);
  for (const value of [[], "on", { ...config, percent: 101 }, { ...config, percent: "50" },
    { ...config, scope: "some" }, { ...config, fallback_minutes: 1 }, { ...config, fallback_minutes: 600 },
    { ...config, schema_version: 2 }, { ...config, extra: true }]) {
    assert.equal(parseTrialConfig(value), null, JSON.stringify(value));
  }
  assert.equal(TRIAL_CONFIG_PATH, "config/baif-shared-trial.json");
});

test("only ordinary public verifications are routed, by a stable share of their ids", async () => {
  const execution = await routedExecution(admitted(), config, { attempt, at });
  assert.deepEqual(execution, { attempt, profile: BAIF_SHARED_PROFILE, started_at: at,
    reason: execution.reason, routed: { schema_version: 1, percent: 100 } });
  for (const change of [{ visibility: "confidential" }, { confidential: { source_sha256: "d".repeat(64) } },
    { registry_correction: { id: "x" } }, { status: "changes-required" },
    { execution: { attempt, profile: FALLBACK_PROFILE } }]) {
    assert.equal(await routedExecution(admitted(change), config, { attempt, at }), null, JSON.stringify(change));
  }
  assert.equal(await routedExecution(admitted(), null, { attempt, at }), null);
  const testOnly = { ...config, scope: "test" };
  assert.equal(await routedExecution(admitted(), testOnly, { attempt, at }), null);
  assert.ok(await routedExecution(admitted({ test_submission: true }), testOnly, { attempt, at }));
  const bucket = await shareBucket("abcdefghijkl");
  assert.equal(bucket, await shareBucket("abcdefghijkl"));
  assert.equal(await routedExecution(admitted(), { ...config, percent: bucket }, { attempt, at }), null);
  assert.ok(await routedExecution(admitted(), { ...config, percent: bucket + 1 }, { attempt, at }));
  // Roughly the configured share over many ids.
  let hits = 0;
  for (let index = 0; index < 1000; index += 1) {
    if (await shareBucket(`id${index}`) < 25) hits += 1;
  }
  assert.ok(hits > 180 && hits < 320, `${hits}`);
});

test("a routed run falls back only while no runner holds verify, after the wait or at once when off", async () => {
  const record = await routed();
  const now = Date.parse(at) + 11 * 60_000;
  const run = { id: 7, status: "in_progress", started_at: at };
  const queued = [{ name: "profile", status: "completed", runner_name: "GitHub Actions 1", created_at: at },
    { name: "verify", status: "queued", runner_name: null, created_at: at }];
  assert.equal(isRoutedToSlots(record), true);
  assert.equal(fallbackDue(record, run, queued, config, now), true);
  assert.equal(fallbackDue(record, run, queued, config, Date.parse(at) + 9 * 60_000), false);
  assert.equal(fallbackPossible(record, run, config, Date.parse(at) + 9 * 60_000), false);
  assert.equal(fallbackDue(record, run, queued, null, Date.parse(at)), true);
  assert.equal(fallbackDue(record, run, [queued[0]], config, now), true);
  const held = [queued[0], { ...queued[1], status: "in_progress", runner_name: "palomar-baif-shared-1-x" }];
  assert.equal(fallbackDue(record, run, held, null, now), false);
  assert.equal(fallbackDue(record, { ...run, status: "completed" }, queued, null, now), false);
  const fellBack = fallbackProjection(record, phase, run, { attempt: "b".repeat(32), at });
  assert.equal(isRoutedToSlots(fellBack), false);
  assert.equal(fallbackDue(fellBack, run, queued, null, now), false);
  for (const execution of [{ ...record.execution, operator: { id: 1, login: "x" } },
    { ...record.execution, profile: FALLBACK_PROFILE }]) {
    assert.equal(fallbackDue({ ...record, execution }, run, queued, null, now), false);
  }
});

test("a fallback names the routed attempt and run, forgets the run and takes the dispatch lease", async () => {
  const record = { ...(await routed()), run: { id: 7, status: "in_progress" }, run_misses: 1 };
  const next = fallbackProjection(record, phase, { id: 7 }, { attempt: "b".repeat(32), at });
  assert.deepEqual(next.execution, { attempt: "b".repeat(32), profile: FALLBACK_PROFILE, started_at: at,
    reason: next.execution.reason,
    routed: { schema_version: 1, from_profile: BAIF_SHARED_PROFILE, from_attempt: attempt, run_id: 7 } });
  assert.equal(next.run, undefined);
  assert.equal(next.run_misses, undefined);
  assert.equal(next.dispatch_lease_at, at);
  assert.equal(next.dispatch_lease_count, 1);
  assert.equal(next.status, "verifying");
  assert.equal(next.execution_history, undefined);
  assert.throws(() => fallbackProjection(record, phase, { id: 7 }, { attempt, at }));
  assert.throws(() => fallbackProjection(next, phase, { id: 7 }, { attempt: "c".repeat(32), at }));
});

test("scheduled reconciliation moves a waiting routed run to Namespace, dispatches, then cancels", async (t) => {
  const { reconcile } = await import("../src/submission-lifecycle.js");
  const record = { ...(await routed()), run: { id: 7, status: "queued", started_at: at }, created_at: at };
  const path = `submissions/${record.id}/state.json`;
  const files = { "index/inflight.json": { open: [{ id: record.id, owner: "owner", submitter: "someone", at }] },
    [path]: record };
  const calls = [];
  const dispatched = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const target = new URL(url).pathname;
    const method = init.method ?? "GET";
    calls.push(`${method} ${target}`);
    if (target.endsWith(`/contents/${TRIAL_CONFIG_PATH}`)) return new Response("", { status: 404 });
    if (target.includes("/contents/")) {
      const name = decodeURI(target.split("/contents/")[1]);
      if (method === "PUT") {
        files[name] = JSON.parse(Buffer.from(JSON.parse(init.body).content, "base64").toString());
        return Response.json({ content: { sha: "new" } });
      }
      return Response.json({ content: Buffer.from(JSON.stringify(files[name])).toString("base64"), sha: "old" });
    }
    if (target.endsWith("/actions/runs/7")) {
      return Response.json({ id: 7, name: `Verify submission ${record.id} [${attempt}]`, status: "queued",
        conclusion: null, html_url: "https://example.invalid/7", run_started_at: at });
    }
    if (target.endsWith("/actions/runs/7/jobs")) {
      return Response.json({ jobs: [{ name: "verify", status: "queued", runner_name: null, created_at: at }] });
    }
    if (target.endsWith("/dispatches")) {
      dispatched.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
    if (target.endsWith("/actions/runs/7/cancel")) return new Response(null, { status: 202 });
    throw new Error(`unexpected ${method} ${target}`);
  });
  const env = { GITHUB_TOKEN: "state", SUBMISSION_TOKEN: "submission", STATE_REPO: "org/state",
    SUBMISSION_REPO: "org/submission", VERIFY_WORKFLOW: "submission.yml" };
  assert.deepEqual(await reconcile(env), { released: 0, open: 1 });
  assert.equal(files[path].execution.profile, FALLBACK_PROFILE);
  assert.equal(files[path].execution.routed.run_id, 7);
  const dispatch = calls.findIndex(call => call.endsWith("/dispatches"));
  const cancel = calls.findIndex(call => call.endsWith("/runs/7/cancel"));
  const write = calls.findIndex(call => call.startsWith("PUT") && call.endsWith(path));
  assert.ok(write >= 0 && write < dispatch && dispatch < cancel, calls.join("\n"));
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].inputs.execution_profile, FALLBACK_PROFILE);
  assert.equal(dispatched[0].inputs.execution_attempt, files[path].execution.attempt);
});
