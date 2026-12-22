# Retry an admitted verification

Use an authenticated, allowlisted Technical Maintainer `gh` account. Preview:

```sh
node tools/retry-verification.mjs --id SUBMISSION_ID --reason 'Provider failure investigated'
```

Add `--apply` to atomically archive the failed attempt, reserve normal concurrency
slots, and queue a fresh attempt. The existing server dispatcher starts it on its
next maintenance pass. The command does not alter source, paths, authorization,
consent, or admission backoff. It refuses withdrawn and active submissions.
The new execution receives a fresh rendering-attempt budget, while any existing
review retry deadline remains in force.
Any pending render request from the previous execution is discarded; the new
mechanical report must establish its own render inputs before a render is queued.
The admission timestamp comes from the authenticated GitHub response, avoiding
operator clock skew in run discovery. The attempt ID returned by an applied command is the durable audit identifier;
a preview generates a provisional ID and does not reserve work.

The default is the qualified `palomar-namespace-16x32-v1` profile, matching the
Submission workflow's current default. Use `--profile palomar-standard-v1` only
when the smaller GitHub-hosted worker is appropriate for this workload. The
retired `PALOMAR_NAMESPACE_ENABLED` variable is not consulted by this command.

A CAS conflict commits no retry. Rerun the preview against current State. An
unknown GitHub ref-update outcome must be investigated by reading the current
execution attempt before trying again; do not directly dispatch a workflow.
The command leaves the actual dispatch to the durable server outbox.

Deploy State schema readers and the promoted Reviewer runtime before deploying
the server or using this command. The verifier workflow must support the new
execution inputs and attempt-suffixed run name before an operator queues work.

# The shared BAIF trial

`src/baif-shared.js` routes a share of ordinary public admissions to
`palomar-baif-shared-16x32-v1` (PalomarSubmission `ops/baif-runner/shared`) and
moves any routed run whose `verify` job no slot has started back to
`palomar-namespace-16x32-v1`. The switch is the State file
`config/baif-shared-trial.json` in PalomarSubmissionState:

```json
{ "schema_version": 1, "percent": 25, "scope": "test", "fallback_minutes": 10 }
```

`percent` (0 to 100) is the share routed, chosen by a stable digest of the
submission id. `scope` is `test` (Technical Maintainers' test submissions only)
or `all`. `fallback_minutes` (5 to 120) is how long a routed job may wait for a
slot; the ten-minute schedule rounds it up.

Turn it off by committing `"percent": 0`, or by deleting the file. A missing or
malformed file also reads as off. Nothing new is routed from the next
admission, and the next maintenance pass (at most ten minutes) moves every
routed job still waiting for a slot to Namespace. A job a slot already runs is
left to finish. To stop those too, run `/opt/palomar-runner/shared/ctl stop`
on the host: their runs then end as lost runners, which the Reviewer reports
as provider failures, and `tools/retry-verification.mjs` reruns each on
Namespace.

A fallback writes a new execution that names the routed attempt and run
(`execution.routed.from_attempt`, `run_id`), dispatches it, and then cancels
the old run. It uses only the Verification Dispatcher's existing Actions
permission. Deploy the State validator and Reviewer that accept the profile and
the `routed` execution before the server, and before creating the file.
