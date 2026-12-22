import {
  digest,
  newAccessToken,
  newSubmissionId,
  newRecord,
  pepper,
  recordedAt,
  STATUSES,
  statePath,
  tokenDigest,
  withdrawnRecord,
} from "./submission.js";
import {
  GitHubError,
  StateUpdateOutcomeError,
  findVerificationRun,
  CHALLENGE_TAG_PREFIX,
  challengeGist,
  challengeTag,
  deleteState,
  dispatchRepairer,
  dispatchRegistrar,
  dispatchReviewer,
  listState,
  readState,
  repository as fetchRepository,
  repositoryTextFile,
  resolveCommit,
  writeState,
  transactState,
} from "./github.js";
import {
  intakeForm,
  registryCorrectionForm,
  statusPage,
  errorPage,
  submissionsPage,
} from "./html.js";
import {
  admissionDecision,
  duplicateSubmission,
  nextRateRecord,
  RateContractError,
  rateDecision,
  rateRecord,
} from "./admission-contract.js";
import {
  RATE_RESET_INDEX_PATH,
  ratePath,
  rateResetQueue,
  settleRateReset,
  reconcileRateResets,
} from "./rate-reset.js";
import { sourcePreflight } from "./source-preflight.js";
import { reviewQueue } from "./review-queue.js";
import { withInstallationTokens } from "./github-app.js";
import { maybeEscalate, publicFailure } from "./resource-escalation.js";
import { MAX_PREFLIGHT_REPAIR_BYTES, validateIntake } from "./intake-contract.js";
import {
  bearerToken,
  githubIdentityCookie,
  githubIdentityPrincipal,
  intakeCookie,
  intakeCredential,
  madeByThisSite,
  sessionCookie,
  sessionToken,
} from "./request-credentials.js";
import {
  INFLIGHT_INDEX_PATH,
  OPEN_INDEX_PATH,
  REPAIR_INDEX_PATH,
  inflightOpen,
  isCurrentReview,
  principalSubmissions,
  StateContractError,
  submitterReview,
  reviewerOpen,
  repairOpen,
} from "./state-contract.js";
import { normalizedQueuedRepairEdits } from "../public/repair-contract.js";
import {
  MAX_REGISTRY_CORRECTION_BYTES,
  normalizeRegistryCorrection,
  registryCorrectionDelta,
} from "../public/registry-correction.js";
import {
  BROWSER_PREFLIGHT_POLICY,
  canApplyFormalizationRepair,
  formalizationRepairDraft,
  validateFormalization,
  validateFormalizationRepair,
} from "../browser/preflight.js";
import arxivCategories from "../public/taxonomies/arxiv-categories.json" with { type: "json" };
import msc2020Codes from "../public/taxonomies/msc2020-codes.json" with { type: "json" };

const REPAIR_TAXONOMIES = Object.freeze({
  "classification.arxiv": new Map(
    arxivCategories.map((code) => [code.toUpperCase(), code]),
  ),
  "classification.msc2020": new Map(
    Object.keys(msc2020Codes).map((code) => [code.toUpperCase(), code]),
  ),
});
const REGISTRY_DATA = "https://data.palomar-registry.org";
import { readTrialConfig, routedExecution } from "./baif-shared.js";
import {
  activeSubmissionPhase,
  assertInflightContract,
  dispatchSubmissionVerification,
  openSubmission,
  PENDING_TTL_MS,
  release,
  scheduledMaintenance,
  verificationOrigin,
} from "./submission-lifecycle.js";
import {
  CONFIDENTIAL_REFUSAL,
  confidentialIntakeAllowed,
  confidentialIntakeOpen,
} from "./confidential-intake.js";
import {
  captureSource,
  certificatePair,
  certificateStatus,
  confidentialText,
  confidentialAgentProof,
  confidentialViewer,
  discardSource,
  dispatchCleanup,
  promoteHeld,
  publicSubmissionId,
  SourceRefusal,
  SourceUnavailable,
  submitPubliclyRefusal,
  withdrawConfidential,
} from "./confidential.js";
import { readLifecycle } from "./confidential-store.js";
import { CONFIDENTIAL_STATUS_SCRIPT } from "./confidential-ui.js";
import certificateKeys from "./certificate-keys.json" with { type: "json" };
import {
  beginDashboardLogin,
  completeDashboardLogin,
  dashboardPrincipal,
} from "./dashboard-auth.js";
import { isTechnicalMaintainer } from "./technical-maintainers.js";
import { dashboardHtml, withDashboardActions } from "./dashboard.js";
import { SECURITY_HEADERS } from "./response-security.js";
// One vocabulary for "this submission has stopped moving", shared with the
// status page, which asks a slightly different question of the same words.
import { CLOSED } from "../public/statuses.js";

function html(body, status = 200, extra = {}) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...SECURITY_HEADERS, ...extra },
  });
}

function json(value, status = 200, extra = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...SECURITY_HEADERS,
      ...extra,
    },
  });
}

/** Append another Set-Cookie field without collapsing an existing one. */
function withCookie(response, cookie) {
  const headers = new Headers(response.headers);
  headers.append("set-cookie", cookie);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function operationalDashboard(env) {
  try {
    const stored = await readState(env, "reports/dashboard.json");
    if (stored.value === null) return { kind: "missing" };
    return { kind: "ready", value: withDashboardActions(stored.value) };
  } catch (error) {
    if (error instanceof GitHubError) {
      console.error("dashboard-provider", error.message);
      return { kind: "unavailable" };
    }
    console.error(JSON.stringify({
      event: "dashboard-contract",
      error: error instanceof Error ? error.message : String(error),
    }));
    return { kind: "invalid" };
  }
}

const MAX_VERIFY_ATTEMPTS = 10;

function formalizationPath(record) {
  const explicit = record.requested_paths?.formalization_metadata_path;
  if (explicit) return explicit;
  const project = record.requested_paths?.project_path;
  return project ? `${project}/formalization.yaml` : "formalization.yaml";
}

async function authoritativeEarlyRepair(env, pending, proof) {
  const requested = pending.preflight_repair;
  if (!requested) return null;
  let edits;
  const intent = requested.intent ?? null;
  try {
    if (requested.profile_version !== BROWSER_PREFLIGHT_POLICY.formalization_profile_version) {
      throw new TypeError("the metadata profile changed");
    }
    edits = normalizedQueuedRepairEdits(
      requested.edits,
      requested.profile_version,
      REPAIR_TAXONOMIES,
    );
  } catch {
    return { problem: "The saved preliminary metadata repair is malformed or obsolete." };
  }
  if (pending.authorization_relationship === "technical-test" || proof?.method === "technical-team-test") {
    return { problem: "A test submission cannot ask Palomar to open a repair pull request." };
  }
  const path = formalizationPath(pending);
  if (path.split("/").at(-1) !== "formalization.yaml") {
    return { problem: "The guided repair target must be named formalization.yaml." };
  }
  const text = await repositoryTextFile(
    env.GITHUB_TOKEN,
    pending.repository,
    pending.commit,
    path,
    BROWSER_PREFLIGHT_POLICY.limits.formalization_bytes,
  );
  if (text === null) {
    return { problem: `${path} no longer exists at the commit selected for repair.` };
  }
  const diagnostics = validateFormalization(text, BROWSER_PREFLIGHT_POLICY);
  if (intent === "description") {
    if (
      diagnostics.length || edits.length !== 1 ||
      edits[0].field !== "project.description"
    ) {
      return { problem: "The project description can be edited here only after preflight passes." };
    }
    if (validateFormalizationRepair(text, edits, BROWSER_PREFLIGHT_POLICY).length) {
      return { problem: "That text does not produce valid formalization.yaml metadata." };
    }
    const item = {
      code: "formalization.description_edit",
      stage: "formalization",
      owner: "submitter",
      summary: "The submitter chose to revise the public project description.",
      explanation: "The preflight description editor requested this change.",
      next_action: "Apply the submitter-authorized project.description edit.",
      retryable: false,
      repairable: true,
      field: "project.description",
      location: { path },
    };
    return {
      edits,
      failure: {
        schema_version: 1,
        mode: "preflight",
        profile_version: BROWSER_PREFLIGHT_POLICY.formalization_profile_version,
        diagnostics: [item],
        repair_draft: formalizationRepairDraft(text),
      },
    };
  }
  if (!diagnostics.length || diagnostics.some((item) =>
    item.code !== "formalization.invalid_field" || !item.field)) {
    return {
      problem: diagnostics.length
        ? "formalization.yaml cannot be repaired safely with the guided fields."
        : "formalization.yaml no longer has the problems this repair request described.",
    };
  }
  const required = [...new Set(diagnostics.map((item) => item.field))].sort();
  const supplied = edits.map((item) => item.field).sort();
  if (JSON.stringify(required) !== JSON.stringify(supplied)) {
    return { problem: "Complete every field currently required by formalization.yaml." };
  }
  if (!canApplyFormalizationRepair(text, required)) {
    return { problem: "formalization.yaml has a structure that must be corrected manually first." };
  }
  if (validateFormalizationRepair(text, edits, BROWSER_PREFLIGHT_POLICY).length) {
    return { problem: "Those values do not yet produce valid formalization.yaml metadata." };
  }
  const durableDiagnostics = [...new Map(
    diagnostics.map((item) => [item.field, item]),
  ).values()].map((item) => ({
    code: item.code,
    stage: "formalization",
    owner: "submitter",
    summary: item.summary,
    explanation: item.summary,
    next_action: "Complete the guided metadata form and let Palomar prepare a pull request.",
    retryable: false,
    repairable: true,
    field: item.field,
    location: { path },
  }));
  return {
    edits,
    failure: {
      schema_version: 1,
      mode: "preflight",
      profile_version: BROWSER_PREFLIGHT_POLICY.formalization_profile_version,
      diagnostics: durableDiagnostics,
      repair_draft: formalizationRepairDraft(text),
    },
  };
}

/** A redundant marker set: losing any one field must not make a test registrable. */
function isTechnicalTest(record) {
  return record?.test_submission === true ||
    record?.authorization?.relationship === "technical-test" ||
    record?.push_proof?.method === "technical-team-test";
}

function submitterRepair(repair) {
  if (!repair || typeof repair !== "object" || typeof repair.status !== "string") return null;
  return Object.fromEntries(Object.entries({
    revision: repair.revision,
    status: repair.status,
    requested_at: repair.requested_at,
    updated_at: repair.updated_at,
    pr_url: repair.pr_url,
    patch: repair.patch,
    explanation: repair.explanation,
  }).filter(([, value]) => value !== undefined));
}

// Without any one of these the server cannot do the thing it claims to do, and
// two of them fail silently rather than loudly if they are missing: TOKEN_PEPPER
// would have degraded every peppered digest to an unsalted one, and the OAuth
// pair would have sent submitters to GitHub to be refused there instead of here.
// Each entry lists alternatives, any one of which must be complete. A GitHub
// role is satisfied by its App's ID and key or by a static token; see
// `src/github-app.js`.
const REQUIRED_SECRETS = [
  [["TOKEN_PEPPER"]],
  [["STATE_APP_ID", "STATE_APP_PRIVATE_KEY"], ["GITHUB_TOKEN"]],
  [["SUBMISSION_APP_ID", "SUBMISSION_APP_PRIVATE_KEY"], ["SUBMISSION_TOKEN"]],
  [["OAUTH_CLIENT_ID"]],
  [["OAUTH_CLIENT_SECRET"]],
];

const SUBMIT_ORIGIN = "https://submit.palomar-registry.org";

function isConfidentialRoute(method, pathname) {
  return (method === "GET" && (pathname.startsWith("/api/cert/") || pathname === "/api/certificates" ||
    pathname === "/certificate-keys.json" || pathname === "/confidential-status.js")) ||
    (method === "POST" && pathname === "/api/submit-publicly");
}

const PAUSED_OPERATIONS = new Set([
  "POST /api/submit",
  "POST /api/verify",
  "POST /submit",
  "GET /submissions",
  "POST /submissions/open",
  "POST /submission-choice",
  "GET /oauth/callback",
  "POST /withdraw",
  "POST /register",
  "POST /api/repair",
  "POST /api/submit-publicly",
  // Holding a confidential submission writes its lifecycle and certificates.
  "GET /api/certificates",
  // Refreshing a status can update the record, release capacity and dispatch
  // a reviewer, despite its GET method.
  "GET /api/submission",
]);

function obsoleteReview() {
  return json({ error: "the review uses an obsolete or invalid contract and must be rerun" }, 409);
}

/**
 * Reduce a private provider diagnostic to the one operational condition a
 * submitter can usefully report. The raw review error never crosses this
 * boundary: it may contain command lines, provider details, or other private
 * operational context.
 */
function reviewServiceIssue(record) {
  if (!["awaiting-review", "review-failed"].includes(record.status) ||
      typeof record.review_error !== "string") return null;
  return /\b(?:no credits remaining|credit balance exhausted|credit_balance_exhausted)\b/i
      .test(record.review_error)
    ? "api-credits-exhausted"
    : null;
}

/** Ours to fix, not the submitter's, and never phrased as though it were. */
function intakeUnavailable(env, machine) {
  return machine
    ? json({ error: "submission intake is temporarily unavailable" }, 503)
    : html(
        errorPage(env, "Submission intake is temporarily unavailable", [
          "This is ours to fix, not yours. Please try again in a moment.",
        ]),
        503,
      );
}

/**
 * A pending record past its allowance is read as though the sweep had taken it.
 *
 * The sweep is a schedule, not a deadline. It runs every ten minutes, so a
 * record that ran out of time is still on disk for up to another ten; and a
 * scheduled pass that fails leaves it there for longer than that. Neither is a
 * reason for a secret to keep working, and a quarter of an hour that means
 * fifteen to twenty-five minutes depending on where the cron happens to be is
 * not the thing the intake form and the agent guide say it is. The read is the
 * only place that can hold the promise, so it holds it here and the sweep goes
 * back to being what it always was: how the record stops taking up room.
 *
 * A record with no readable `created_at` is expired, matching the sweep, which
 * discards one rather than keeping it for ever on an unparseable date.
 *
 * `created_at` is rewritten when an OAuth sign-in is verified and the record is
 * kept for the submission choice, so the choice gets its own fresh quarter of
 * an hour measured from the moment GitHub answered rather than from whatever
 * was left of the sign-in. That is deliberate, and reading the same field is
 * what respects it.
 */
function pendingExpired(record, now = Date.now()) {
  const created = Date.parse(record?.created_at ?? "");
  return !Number.isFinite(created) || now - created >= PENDING_TTL_MS;
}

/**
 * Full, which is a condition of Palomar's rather than a fault in what was sent.
 *
 * Worded unlike the refusals either side of it on purpose. A throttled address,
 * a body that would not parse, and a repository that could not be read are all
 * things the sender can act on and all things that say nothing about the state
 * of the registry; this one is neither, and an operator holding a screenshot or
 * reading a log has to be able to tell it from the others before deciding
 * whether anything at this end needs attention. The log line carries the count
 * that caused it, so how close to the ceiling it was is in the record too.
 */
const INTAKE_AT_CAPACITY =
  "Palomar cannot start another submission just now. Nothing was recorded; " +
  "please try again in a few minutes.";

// The object rather than a string, so the platform's log search indexes
// `event` and `pending` as fields and an operator can ask how close to the
// ceiling it was without reading the line.
function reportIntakeAtCapacity(pending) {
  console.warn({ event: "intake-at-capacity", pending });
}

const CONSUMED_PROOF_RESTART =
  "This proof was consumed. Start a new submission and create a new proof.";

function consumedProofResponse(body, status) {
  return json({
    ...body,
    proof_consumed: true,
    restart: CONSUMED_PROOF_RESTART,
  }, status);
}

function spentSignInProblems(problems = []) {
  return [
    ...problems,
    "That GitHub sign-in was spent. Start a new submission from the submission form.",
  ];
}

function isDurableContractError(error) {
  return error instanceof StateContractError || error instanceof RateContractError ||
    (error instanceof GitHubError && [409, 503].includes(error.status));
}

function reportDurableContract(error) {
  console.error(error instanceof RateContractError ? "rate-contract" : "state-contract", error.message);
}

function atRatePath(path, operation) {
  try {
    return operation();
  } catch (error) {
    if (!(error instanceof RateContractError)) throw error;
    throw new RateContractError(`${path}: ${error.message}`);
  }
}

// Pending intake that may exist at once, across everybody. This limits ordinary
// growth rather than bounding it: the count is read and the record is written
// separately, so intakes arriving together can overshoot it. What it is really
// for is the cliff behind it. `listState` refuses to enumerate a directory at
// the contents API's thousand-name limit, so a `pending/` allowed to reach that
// takes `sweepPending` down with it, and a flood the sweep cannot clear stops
// being something the next quarter of an hour undoes.
//
// It is the backstop and not the first line, and it is not a number anyone
// should be relying on to be reached rarely by itself. What keeps one address
// away from it is `PENDING_TTL_MS`: a record nobody comes back for stops being
// usable a quarter of an hour after it is written and is discarded on the next
// sweep, so a single throttled address holds a fraction of this at a time
// rather than several times over. A fraction that moves with the sweep, and per
// data centre, so this stays where it is.
const MAX_PENDING = 200;

/**
 * The cheapest possible refusal, before an intake has cost anything.
 *
 * `rateLimit` runs inside `admitSubmission`, which is after the proof. That is
 * the right place to slow a submitter who keeps starting and never finishing,
 * and the wrong place to stop somebody who never intended to prove anything:
 * by the time an intake reaches the proof it has already spent a read on the
 * repository, a read on the commit, and a commit to the state repository, all
 * on tokens the whole pipeline shares. GitHub's secondary limit is a few
 * hundred content writes an hour, so a short loop against an unauthenticated
 * endpoint could stop Palomar recording anything at all.
 *
 * So this runs first and touches nothing: no state, no network, no token.
 *
 * Keyed on the connecting address, which is free to rotate, and counted per
 * data centre rather than globally. Neither of those makes it an authorisation
 * boundary and nothing here treats it as one, and neither makes exhaustion
 * impossible: enough addresses still get through, each still spending the read
 * that the ceiling above costs. What it does is make the rate from any one
 * address small enough that a flood takes effort rather than a for-loop.
 */
async function intakeThrottle(env, request, { machine = false } = {}) {
  // `wrangler.jsonc` declares this, so its absence is configuration drift and
  // not a dependency having a bad moment. Refusing is the point: the moment the
  // cheapest protection has gone missing is the wrong moment to start doing
  // without it, and a limiter that quietly is not there reads exactly like one
  // that is.
  if (!env.INTAKE_LIMITER) {
    console.error("configuration", "missing: INTAKE_LIMITER");
    return intakeUnavailable(env, machine);
  }
  const key = request.headers.get("cf-connecting-ip") ?? "unknown";
  const { success } = await env.INTAKE_LIMITER.limit({ key });
  if (success) return null;
  return machine
    ? json({ error: "too many submissions were started from this address; slow down" }, 429)
    : html(
        errorPage(env, "Too many submissions were started from here", [
          "Please wait a minute and try again.",
        ]),
        429,
      );
}

async function registryCorrectionBaseline(correction) {
  const identifier = correction.based_on.id;
  const versionsResponse = await fetch(`${REGISTRY_DATA}/versions/${identifier}.json`, {
    headers: { accept: "application/json" },
  });
  if (!versionsResponse.ok) {
    throw new TypeError(
      versionsResponse.status === 404
        ? "The correction target has no active version"
        : "The correction target is temporarily unavailable",
    );
  }
  const versions = await versionsResponse.json();
  if (
    versions?.id !== identifier ||
    ![2, 3].includes(versions?.schema_version) ||
    !Array.isArray(versions.entries) ||
    !versions.entries.length
  ) throw new TypeError("The correction target has a malformed version history");
  const current = versions.entries.reduce((latest, item) =>
    Number(item?.version) > Number(latest?.version) ? item : latest
  );
  if (current?.version !== correction.based_on.version) {
    throw new TypeError(
      `The correction is stale; version ${String(current?.version)} is now current`,
    );
  }
  const expectedPath = `entries/${identifier}-v${current.version}.json`;
  if (current.path !== expectedPath) {
    throw new TypeError("The correction target has an inconsistent entry path");
  }
  const entryResponse = await fetch(`${REGISTRY_DATA}/${expectedPath}`, {
    headers: { accept: "application/json" },
  });
  if (!entryResponse.ok) throw new TypeError("The correction target entry is unavailable");
  const encoded = await entryResponse.text();
  let entry;
  try {
    entry = JSON.parse(encoded);
  } catch {
    throw new TypeError("The correction target entry is malformed");
  }
  if (entry?.id !== identifier || entry?.version !== current.version) {
    throw new TypeError("The correction target entry has an inconsistent identity");
  }
  const normalized = registryCorrectionDelta(correction, entry);
  for (const code of normalized.metadata.classification.arxiv) {
    if (!REPAIR_TAXONOMIES["classification.arxiv"].has(code.toUpperCase())) {
      throw new TypeError(`The correction contains an unrecognized arXiv code: ${code}`);
    }
  }
  for (const code of normalized.metadata.classification.msc2020) {
    if (!REPAIR_TAXONOMIES["classification.msc2020"].has(code.toUpperCase())) {
      throw new TypeError(`The correction contains an unrecognized MSC 2020 code: ${code}`);
    }
  }
  return {
    entry,
    correction: {
      ...normalized,
      baseline: {
        id: identifier,
        version: current.version,
        path: expectedPath,
        sha256: await digest(encoded),
      },
    },
  };
}

/**
 * Intake, before any credential is involved.
 *
 * Everything checkable without the submitter's identity is checked here, so a
 * malformed submission never reaches the OAuth round trip.
 */
async function beginSubmission(request, env, { machine = false } = {}) {
  // A browser sends a form; an agent sends JSON. Both are read through one
  // `get`, so every check below sees the same values whichever arrived.
  //
  // Neither read is allowed to throw. `formData()` throws on a body it cannot
  // parse, and a JSON body posted to /submit did exactly that: the throw
  // reached the handler's catch, and whoever sent it was told on a 500 that
  // Palomar had had a bad moment and to try again shortly. Both halves of that
  // were false. Nothing was wrong at this end, and trying again sends the same
  // body and fails the same way, so the one thing the sender needed to know
  // was the one thing the page did not say. 400 says it, and says it in JSON
  // even though this endpoint's other answers are pages: a browser form post
  // always carries something `formData()` reads, so whoever gets here is a
  // program, and a program can act on `error`.
  let form;
  try {
    if (machine) {
      const decoded = await request.json().catch(() => ({}));
      const fields = decoded && typeof decoded === "object" && !Array.isArray(decoded)
        ? { ...decoded }
        : {};
      // The browser necessarily sends this nested contract through one hidden
      // form field. Let an API client send the natural JSON object instead of
      // making it JSON-encode a value inside an already JSON-encoded request.
      if (
        fields.registry_correction &&
        typeof fields.registry_correction === "object" &&
        !Array.isArray(fields.registry_correction)
      ) fields.registry_correction = JSON.stringify(fields.registry_correction);
      form = new Map(Object.entries(fields));
    } else {
      form = await request.formData();
    }
  } catch {
    return json({
      error: machine
        ? "that request body could not be read as a JSON object"
        : "that request body could not be read as a form",
    }, 400);
  }
  const { values, problems, submission } = validateIntake(form);
  const automaticRecovery = !machine && Boolean(await githubIdentityPrincipal(request, env));
  const requestedCorrection = String(form.get("authorization_relationship") ?? "") ===
    "palomar-maintainer";
  // Do not use the hidden relationship value as permission to render the
  // privileged editor. The same short-lived session that protects its GET
  // route must accompany every POST and every validation-error redisplay.
  if (requestedCorrection && !machine && !(await dashboardPrincipal(request, env))) {
    return html(errorPage(env, "This correction is not authorized", [
      "Open the Technical Maintainer dashboard and sign in before starting a Registry correction.",
    ]), 403);
  }
  // A browser gets its form back with everything still in it; an agent gets
  // the same problems as a list it can act on.
  const rejected = (...problems) =>
    machine
      ? json({ error: "that submission was refused", problems }, 400)
      : html(
          requestedCorrection
            ? registryCorrectionForm(env, values, problems)
            : intakeForm(env, values, problems, { automaticRecovery }),
          400,
        );

  // While confidential intake is closed the only visibility is public, and
  // the refusal says no more than that.
  const visibilityValue = String(form.get("visibility") ?? "").trim();
  if (!confidentialIntakeOpen(env) && visibilityValue && visibilityValue !== "public") {
    return rejected("Visibility must be public.");
  }
  if (problems.length) return rejected(...problems);

  let preflightRepair = null;
  const rawPreflightRepair = machine ? "" : String(form.get("preflight_repair") ?? "");
  if (rawPreflightRepair) {
    if (new TextEncoder().encode(rawPreflightRepair).length > MAX_PREFLIGHT_REPAIR_BYTES) {
      return rejected("The preliminary metadata repair is too large.");
    }
    try {
      const parsed = JSON.parse(rawPreflightRepair);
      if (
        !parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        parsed.profile_version !== BROWSER_PREFLIGHT_POLICY.formalization_profile_version ||
        Object.keys(parsed).some((key) => !["profile_version", "intent", "edits"].includes(key)) ||
        (parsed.intent !== undefined && parsed.intent !== "description")
      ) throw new TypeError("the preliminary metadata repair has an unsupported format");
      preflightRepair = {
        profile_version: parsed.profile_version,
        ...(parsed.intent ? { intent: parsed.intent } : {}),
        edits: normalizedQueuedRepairEdits(
          parsed.edits,
          parsed.profile_version,
          REPAIR_TAXONOMIES,
        ),
      };
    } catch (error) {
      return rejected(error instanceof Error
        ? `The preliminary metadata repair could not be accepted: ${error.message}.`
        : "The preliminary metadata repair could not be accepted.");
    }
  }

  let registryCorrection = null;
  let correctionBaseline = null;
  const rawRegistryCorrection = String(form.get("registry_correction") ?? "");
  if (requestedCorrection) {
    if (!rawRegistryCorrection || new TextEncoder().encode(rawRegistryCorrection).length > MAX_REGISTRY_CORRECTION_BYTES) {
      return rejected("The registry correction is missing or too large.");
    }
    try {
      const normalized = normalizeRegistryCorrection(JSON.parse(rawRegistryCorrection));
      const resolved = await registryCorrectionBaseline(normalized);
      registryCorrection = resolved.correction;
      correctionBaseline = resolved.entry;
    } catch (error) {
      return rejected(
        error instanceof Error
          ? `The registry correction could not be accepted: ${error.message}.`
          : "The registry correction could not be accepted.",
      );
    }
  } else if (rawRegistryCorrection) {
    return rejected("Registry correction metadata requires the maintainer correction mode.");
  }

  const {
    repository: repositoryName,
    commit,
    existing_id: existingId,
    context,
    requested_paths: requestedPaths,
    authorization_relationship: relationship,
    authorization_evidence: evidence,
  } = submission;
  const technicalTest = relationship === "technical-test";
  const confidential = submission.visibility === "confidential";

  // Who is asking is not known until sign-in (browser) or the gist (agent),
  // so before it the only check is the switch.
  if (confidential && !confidentialIntakeOpen(env)) {
    return rejected(...CONFIDENTIAL_REFUSAL.detail);
  }

  if (relationship === "palomar-maintainer" && !registryCorrection) {
    return rejected("The registry correction is missing.");
  }

  if (preflightRepair && technicalTest) {
    return rejected("A test submission cannot ask Palomar to open a repair pull request.");
  }
  if (preflightRepair && registryCorrection) {
    return rejected("A registry correction cannot also request an upstream metadata repair.");
  }

  if (machine && technicalTest) {
    return rejected(
      "That authorization relationship is available only through browser sign-in.",
    );
  }

  // Ahead of the two reads below and ahead of the write, so an intake refused
  // here costs one call rather than three. For one that is allowed it adds a
  // call, which is the price of the cliff `MAX_PENDING` is guarding; the write
  // it goes on to protect is the expensive one, because content writes are what
  // GitHub's secondary limit counts.
  let pendingCount;
  try {
    pendingCount = (await listState(env, "pending")).length;
  } catch (error) {
    // Not the same thing as full, and saying it was would be a refusal the
    // submitter cannot act on: a read that failed says nothing at all about how
    // many submissions are in progress. The real reason goes to the log.
    console.error("pending", String(error?.stack ?? error));
    return intakeUnavailable(env, machine);
  }
  if (pendingCount >= MAX_PENDING) {
    reportIntakeAtCapacity(pendingCount);
    // Not `rejected`: that answers 400 and says the submission was refused,
    // and neither is true here. The browser still gets its form back with
    // everything in it, because there is nothing to correct and nothing anyone
    // should have to retype to try again.
    return machine
      ? json({ error: "submission intake is at capacity", detail: INTAKE_AT_CAPACITY }, 503,
             { "retry-after": "300" })
      : html(intakeForm(env, values, [INTAKE_AT_CAPACITY], { automaticRecovery }), 503,
             { "retry-after": "300" });
  }

  // A confidential intake reads nothing about the repository until the
  // author has signed in: the repository may be private, and before sign-in
  // the caller is anyone.
  const repo = confidential ? null : await fetchRepository(env.GITHUB_TOKEN, repositoryName);
  if (!confidential && !repo) {
    return rejected(`${repositoryName} could not be read. Palomar accepts public repositories only.`);
  }
  if (repo?.private) {
    return rejected(
      "Palomar records point at source anyone can inspect, so submissions must be public.",
    );
  }
  if (!confidential && !(await resolveCommit(env.SUBMISSION_TOKEN, repositoryName, commit))) {
    return rejected(`${commit} was not found in ${repositoryName}.`);
  }
  if (registryCorrection) {
    const expected = {
      repository: correctionBaseline?.source?.repository,
      commit: correctionBaseline?.source?.commit,
      project_path: correctionBaseline?.source?.project_path ?? null,
      comparator_config_path: correctionBaseline?.formalization?.comparator_config_path,
      formalization_metadata_path: correctionBaseline?.formalization?.formalization_metadata_path,
    };
    const actual = {
      repository: repositoryName,
      commit,
      project_path: requestedPaths.project_path,
      comparator_config_path: requestedPaths.comparator_config_path,
      formalization_metadata_path: requestedPaths.formalization_metadata_path,
    };
    if (JSON.stringify(actual) !== JSON.stringify(expected) || existingId !== correctionBaseline.id) {
      return rejected(
        "A registry correction must retain the current entry's repository, commit, project, metadata, and Comparator paths.",
      );
    }
  }

  // A confidential intake answers nothing about the source before the proof:
  // until identity and repository authorization are complete, the caller is
  // anyone, and a preflight diagnostic is an oracle on the source's contents.
  // The full verifier checks every file anyway.
  const sourceCheck = registryCorrection || confidential ? null
    : await sourcePreflight(env.GITHUB_TOKEN, repositoryName, commit);
  if (sourceCheck?.status === "fail") {
    return machine
      ? json({ error: "that submission was refused",
          problems: sourceCheck.diagnostics.map((item) => item.summary),
          source_preflight: sourceCheck }, 400)
      : rejected(...sourceCheck.diagnostics.map((item) => item.summary));
  }

  // A pending intake, so the callback can recover exactly what was asked for
  // without trusting anything the browser carries back except an opaque nonce.
  // Two independent secrets, and they must stay independent. `nonce` locates
  // the pending record and never leaves Palomar; `challenge` is written into a
  // tag name and a gist by the agent path, so it is public by construction.
  // Deriving one from the other would mean anyone who read the public tag
  // could compute the private lookup key and take the access token with it —
  // which reads the review, consents to registration, and withdraws.
  const nonce = newAccessToken();
  const challenge = newAccessToken();
  // A third secret, and only the browser path needs it. `state` travels in a
  // URL, and a URL can be handed to somebody else: anything the callback can
  // recover from `state` alone, it can recover in a browser that never saw the
  // form. So an attacker who begins an intake and passes on the authorize link
  // gets a submission attributed to whoever follows it, with their slot, their
  // interval, and the attacker's wording in the record. The pending intake is
  // therefore *found* by `state` and *unlocked* by a cookie, and the second
  // half never leaves the browser that started it.
  //
  // The agent path needs none of this: `pending_secret` is returned in a
  // response body and never travels in a URL at all.
  const binding = machine ? null : newAccessToken();
  const pending = {
    schema_version: 2,
    ...(binding ? { binding_sha256: await digest(binding) } : {}),
    method: machine
      ? registryCorrection ? "maintainer-gist" : "tag-and-gist"
      : "oauth",
    challenge,
    repository_id: repo?.id ?? null,
    attempts: 0,
    repository: repositoryName,
    commit,
    existing_id: existingId || null,
    context,
    requested_paths: requestedPaths,
    authorization_relationship: relationship,
    authorization_evidence: evidence,
    ...(preflightRepair ? { preflight_repair: preflightRepair } : {}),
    ...(registryCorrection ? { registry_correction: registryCorrection } : {}),
    ...(confidential
      ? { visibility: "confidential" }
      : {}),
    created_at: recordedAt(),
  };
  try {
    await writeState(
      env,
      `pending/${await digest(nonce)}.json`,
      pending,
      // State history is read by more people than the submission is, so a
      // confidential intake's commit names nothing about its source.
      confidential ? "Begin submission" : `Begin submission for ${repositoryName}`,
    );
  } catch {
    // Nothing the submitter did wrong, and nothing they should have to retype.
    return rejected(
      "Palomar could not record that submission just now. Nothing was lost; try again.",
    );
  }

  if (machine) {
    const instructions = registryCorrection
      ? [
          `Create a secret gist carrying this challenge. Its GitHub-set owner must be`,
          `an active Palomar Technical Maintainer:`,
          `  echo '{"public":false,"files":{"palomar.txt":{"content":"${challenge}"}}}' \\`,
          `    | gh api -X POST gists --input -`,
          `Then POST /api/verify with {"pending_secret": "...", "gist_id": "..."},`,
          `and delete the gist once it answers. No repository tag is required:`,
          `Technical Maintainer membership, not source-repository write access, authorizes`,
          `a Registry correction.`,
        ]
      : [
          `Create a tag at the commit you are submitting. Creating a ref needs the`,
          `same write access an ordinary browser submission checks for, which is why it is here:`,
          `  gh api -X POST repos/${repositoryName}/git/refs \\`,
          `    -f ref=refs/tags/${CHALLENGE_TAG_PREFIX}${challenge} -f sha=${commit}`,
          `Then a secret gist carrying the same challenge, which is what tells`,
          `Palomar who you are, since a ref records no author:`,
          `  echo '{"public":false,"files":{"palomar.txt":{"content":"${challenge}"}}}' \\`,
          `    | gh api -X POST gists --input -`,
          `Then POST /api/verify with {"pending_secret": "...", "gist_id": "..."},`,
          `and delete both once it answers.`,
        ];
    return json({
      pending_secret: nonce,
      challenge,
      repository: repositoryName,
      commit,
      instructions: instructions.join("\n"),
      ...(sourceCheck ? { source_preflight: sourceCheck } : {}),
    });
  }

  const authorize = new URL("https://github.com/login/oauth/authorize");
  authorize.searchParams.set("client_id", env.OAUTH_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", `${new URL(request.url).origin}/oauth/callback`);
  // Public identity and public repository information need no OAuth scope.
  // Technical Maintainer authority comes from the reviewed local allowlist,
  // never from organization visibility delegated by each submitter.
  authorize.searchParams.set("state", nonce);
  // `Response.redirect` answers with immutable headers, so the redirect is
  // built by hand in order to carry the cookie.
  return new Response(null, {
    status: 303,
    headers: {
      location: authorize.toString(),
      "set-cookie": await intakeCookie(nonce, binding),
      ...SECURITY_HEADERS,
    },
  });
}

/** Begin a GitHub sign-in that recovers current submissions without starting one. */
async function beginRecovery(request, env) {
  let pendingCount;
  try {
    pendingCount = (await listState(env, "pending")).length;
  } catch (error) {
    console.error("pending", String(error?.stack ?? error));
    return intakeUnavailable(env, false);
  }
  if (pendingCount >= MAX_PENDING) {
    reportIntakeAtCapacity(pendingCount);
    // The same condition and the same words as on the intake path, so that two
    // reports of it are recognisably one thing. 429 said the caller had asked
    // too often, which was never what this was.
    return html(errorPage(env, "Submission intake is at capacity", [
      INTAKE_AT_CAPACITY,
    ]), 503, { "retry-after": "300" });
  }

  const nonce = newAccessToken();
  const binding = newAccessToken();
  const pending = {
    schema_version: 2,
    binding_sha256: await digest(binding),
    method: "oauth-recovery",
    created_at: recordedAt(),
  };
  try {
    await writeState(
      env,
      `pending/${await digest(nonce)}.json`,
      pending,
      "Begin submission recovery",
    );
  } catch {
    return html(errorPage(env, "Submission recovery could not begin", [
      "Nothing was changed. Please try again.",
    ]), 503);
  }

  const authorize = new URL("https://github.com/login/oauth/authorize");
  authorize.searchParams.set("client_id", env.OAUTH_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", `${new URL(request.url).origin}/oauth/callback`);
  authorize.searchParams.set("state", nonce);
  return new Response(null, {
    status: 303,
    headers: {
      location: authorize.toString(),
      "set-cookie": await intakeCookie(nonce, binding),
      ...SECURITY_HEADERS,
    },
  });
}

// Like the rate index, this locator uses a peppered digest rather than a login.
async function principalPath(env, principalId) {
  return `index/principals/${await digest(`${pepper(env)}:${principalId}`)}.json`;
}

function principalOwns(record, principal) {
  return Number.isSafeInteger(principal?.id) &&
    record?.push_proof?.principal?.id === principal.id;
}

async function openSubmissionsForPrincipal(env, principal) {
  try {
    const principalIndexPath = await principalPath(env, principal.id);
    const principalIndex = await readState(env, principalIndexPath);
    if (principalIndex.sha === null) {
      return { principalIndexPath, principalIndex, queue: null, considered: [], entries: [] };
    }
    const indexed = principalSubmissions(principalIndex.value, principalIndexPath);
    const queue = await readState(env, OPEN_INDEX_PATH);
    const ids = reviewerOpen(queue.value);
    const current = ids.filter((id) => indexed.includes(id));
    const entries = await Promise.all(current.map(async (id) => ({
      id,
      path: statePath(id, "state.json"),
      entry: await readState(env, statePath(id, "state.json")),
    })));
    for (const item of entries) {
      if (!item.entry.value) {
        throw new StateContractError(`${OPEN_INDEX_PATH} names missing submission ${item.id}`);
      }
    }
    for (const item of entries) {
      if (!principalOwns(item.entry.value, principal)) {
        throw new StateContractError(
          `${principalIndexPath} names a submission owned by another GitHub principal`,
        );
      }
    }
    // The reviewer queue is repaired asynchronously, so a terminal submission
    // can briefly remain indexed. The record itself is authoritative about
    // whether there is still anything for the submitter to recover.
    return {
      principalIndexPath,
      principalIndex,
      queue,
      considered: current,
      entries: entries.filter((item) => !CLOSED.has(item.entry.value.status)),
    };
  } catch (error) {
    if (error instanceof StateContractError) throw error;
    if (error instanceof SyntaxError) {
      throw new StateContractError(`${OPEN_INDEX_PATH} or one of its submissions is not valid JSON`);
    }
    throw error;
  }
}

/**
 * Rotate the authenticated recovery capability for each current submission.
 *
 * The original link remains valid. Exactly one additional recovery link is
 * retained per record, so repeatedly signing in neither invalidates a bookmark
 * nor grows the token index without bound.
 */
async function issueRecoveryLinks(
  env,
  {
    pendingPath,
    pendingSha,
    principal,
    verification = null,
    consumePending = false,
    onlyIfAny = false,
  },
) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const discovered = await openSubmissionsForPrincipal(env, principal);
    if (onlyIfAny && discovered.entries.length === 0) {
      return { submissions: [] };
    }
    const issued = await Promise.all(discovered.entries.map(async (item) => {
      const token = newAccessToken();
      const tokenSha256 = await tokenDigest(env, token);
      const original = item.entry.value.token_sha256;
      const oldRecovery = item.entry.value.recovery_token_sha256 ?? null;
      if (!/^[0-9a-f]{64}$/.test(original)) {
        throw new StateContractError(`${item.path}.token_sha256 must be a SHA-256 digest`);
      }
      if (oldRecovery !== null && !/^[0-9a-f]{64}$/.test(oldRecovery)) {
        throw new StateContractError(
          `${item.path}.recovery_token_sha256 must be a SHA-256 digest`,
        );
      }
      if (oldRecovery === original) {
        throw new StateContractError(
          `${item.path}.recovery_token_sha256 must differ from token_sha256`,
        );
      }
      return {
        ...item,
        token,
        tokenSha256,
        tokenPath: `index/tokens/${tokenSha256}.json`,
        originalTokenPath: `index/tokens/${original}.json`,
        oldRecovery,
        oldTokenPath: oldRecovery ? `index/tokens/${oldRecovery}.json` : null,
      };
    }));
    const paths = [...new Set([
      pendingPath,
      ...(discovered.queue ? [OPEN_INDEX_PATH, discovered.principalIndexPath] : []),
      ...issued.flatMap((item) => [
        item.path,
        item.tokenPath,
        item.originalTokenPath,
        ...(item.oldTokenPath ? [item.oldTokenPath] : []),
      ]),
    ])];
    const result = await transactState(env, paths, (files) => {
      if (
        files[pendingPath]?.sha !== pendingSha ||
        (discovered.queue && (
          files[OPEN_INDEX_PATH]?.sha !== discovered.queue.sha ||
          files[discovered.principalIndexPath]?.sha !== discovered.principalIndex.sha
        ))
      ) {
        return { changes: [], message: "", result: { retry: true } };
      }
      const currentIds = discovered.queue
        ? reviewerOpen(files[OPEN_INDEX_PATH]?.value)
        : [];
      for (const item of issued) {
        const current = files[item.path];
        if (current?.sha !== item.entry.sha || !currentIds.includes(item.id)) {
          return { changes: [], message: "", result: { retry: true } };
        }
        if (!principalOwns(current.value, principal)) {
          throw new StateContractError(
            `${item.path} no longer belongs to the authenticated GitHub principal`,
          );
        }
        if (files[item.tokenPath]?.sha !== null) {
          throw new StateContractError("a generated recovery token already exists");
        }
        if (files[item.originalTokenPath]?.value?.id !== item.id) {
          throw new StateContractError(`${item.path} has no matching original token pointer`);
        }
        if (item.oldTokenPath && files[item.oldTokenPath]?.value?.id !== item.id) {
          throw new StateContractError(`${item.path} has no matching recovery token pointer`);
        }
      }

      const held = files[pendingPath].value;
      const pendingChange = consumePending
        ? { path: pendingPath, delete: true }
        : {
            path: pendingPath,
            value: {
              ...held,
              oauth_verification: verification,
              created_at: recordedAt(),
            },
          };
      const changes = [pendingChange];
      for (const item of issued) {
        changes.push({
          path: item.path,
          value: {
            ...files[item.path].value,
            recovery_token_sha256: item.tokenSha256,
            recovery_token_bound_at: recordedAt(),
          },
        });
        if (item.oldTokenPath) changes.push({ path: item.oldTokenPath, delete: true });
        changes.push({ path: item.tokenPath, value: { id: item.id } });
      }
      return {
        changes,
        message: consumePending
          ? `Recover ${issued.length} submission link(s)`
          : `Prepare submission choice with ${issued.length} current link(s)`,
        result: {
          retry: false,
          submissions: issued.map((item) => ({
            id: item.id,
            repository: item.entry.value.repository,
            commit: item.entry.value.commit,
            status: item.entry.value.status,
            statusLabel: STATUSES[item.entry.value.status] ?? item.entry.value.status,
            replaceable: !CLOSED.has(item.entry.value.status),
            duplicate: !consumePending && duplicateSubmission(item.entry.value, held),
            token: item.token,
          })),
        },
      };
    });
    if (!result.retry) return result;
  }
  throw new StateContractError("the open-submission list kept changing during recovery");
}

function submissionSummary(item) {
  const record = item.entry.value;
  return {
    id: item.id,
    repository: record.repository,
    commit: record.commit,
    status: record.status,
    status_label: STATUSES[record.status] ?? record.status,
  };
}

/** List current work without minting or rotating any submission capability. */
async function automaticSubmissions(request, env) {
  if (!madeByThisSite(request)) {
    return json({ error: "that request did not come from this site" }, 403);
  }
  const principal = await githubIdentityPrincipal(request, env);
  if (!principal) return json({ error: "authentication required" }, 401);
  try {
    const discovered = await openSubmissionsForPrincipal(env, principal);
    return json({ submissions: discovered.entries.map(submissionSummary) });
  } catch (error) {
    if (isDurableContractError(error)) reportDurableContract(error);
    else console.error("automatic-recovery", error?.stack ?? String(error));
    return json({ error: "submissions are temporarily unavailable" }, 503);
  }
}

/**
 * Mint a recovery capability for one explicitly opened automatic result.
 *
 * Merely viewing the form remains read-only. This rotates the one recovery
 * capability only after the authenticated browser chooses a submission, while
 * preserving the original capability exactly as the full OAuth recovery does.
 */
async function issueRecoveryLink(env, principal, id) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const discovered = await openSubmissionsForPrincipal(env, principal);
    const item = discovered.entries.find((entry) => entry.id === id);
    if (!item) return null;

    const token = newAccessToken();
    const tokenSha256 = await tokenDigest(env, token);
    const original = item.entry.value.token_sha256;
    const oldRecovery = item.entry.value.recovery_token_sha256 ?? null;
    if (!/^[0-9a-f]{64}$/.test(original)) {
      throw new StateContractError(`${item.path}.token_sha256 must be a SHA-256 digest`);
    }
    if (oldRecovery !== null && !/^[0-9a-f]{64}$/.test(oldRecovery)) {
      throw new StateContractError(
        `${item.path}.recovery_token_sha256 must be a SHA-256 digest`,
      );
    }
    if (oldRecovery === original) {
      throw new StateContractError(
        `${item.path}.recovery_token_sha256 must differ from token_sha256`,
      );
    }
    const tokenPath = `index/tokens/${tokenSha256}.json`;
    const originalTokenPath = `index/tokens/${original}.json`;
    const oldTokenPath = oldRecovery ? `index/tokens/${oldRecovery}.json` : null;
    const paths = [
      OPEN_INDEX_PATH,
      discovered.principalIndexPath,
      item.path,
      tokenPath,
      originalTokenPath,
      ...(oldTokenPath ? [oldTokenPath] : []),
    ];
    const result = await transactState(env, paths, (files) => {
      if (
        files[OPEN_INDEX_PATH]?.sha !== discovered.queue?.sha ||
        files[discovered.principalIndexPath]?.sha !== discovered.principalIndex.sha ||
        files[item.path]?.sha !== item.entry.sha
      ) {
        return { changes: [], message: "", result: { retry: true } };
      }
      const currentIds = reviewerOpen(files[OPEN_INDEX_PATH]?.value);
      const principalIds = principalSubmissions(
        files[discovered.principalIndexPath]?.value,
        discovered.principalIndexPath,
      );
      const current = files[item.path]?.value;
      if (!currentIds.includes(id) || !principalIds.includes(id) ||
          !principalOwns(current, principal)) {
        return { changes: [], message: "", result: { retry: true } };
      }
      if (files[tokenPath]?.sha !== null) {
        throw new StateContractError("a generated recovery token already exists");
      }
      if (files[originalTokenPath]?.value?.id !== id) {
        throw new StateContractError(`${item.path} has no matching original token pointer`);
      }
      if (oldTokenPath && files[oldTokenPath]?.value?.id !== id) {
        throw new StateContractError(`${item.path} has no matching recovery token pointer`);
      }
      return {
        changes: [
          {
            path: item.path,
            value: {
              ...current,
              recovery_token_sha256: tokenSha256,
              recovery_token_bound_at: recordedAt(),
            },
          },
          ...(oldTokenPath ? [{ path: oldTokenPath, delete: true }] : []),
          { path: tokenPath, value: { id } },
        ],
        message: `Recover submission link for ${id}`,
        result: { retry: false, token },
      };
    });
    if (!result.retry) return result.token;
  }
  throw new StateContractError("the selected submission kept changing during recovery");
}

async function openAutomaticSubmission(request, env) {
  if (!madeByThisSite(request)) {
    return html(errorPage(env, "That request did not come from this site", [
      "Return to Palomar's submission form before opening the submission.",
    ]), 403);
  }
  const principal = await githubIdentityPrincipal(request, env);
  if (!principal) {
    return new Response(null, {
      status: 303,
      headers: { ...SECURITY_HEADERS, location: "/submissions" },
    });
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    return html(errorPage(env, "That submission could not be opened", []), 400);
  }
  const id = String(form.get("submission_id") ?? "");
  if (!/^[0-9a-z]{12}$/.test(id)) {
    return html(errorPage(env, "That submission could not be opened", []), 400);
  }
  try {
    const token = await issueRecoveryLink(env, principal, id);
    if (!token) {
      return html(errorPage(env, "That submission is no longer in progress", [
        "Return to the submission form to refresh the list.",
      ]), 404);
    }
    return new Response(null, {
      status: 303,
      headers: {
        ...SECURITY_HEADERS,
        location: `${new URL(request.url).origin}/s#${token}`,
      },
    });
  } catch (error) {
    if (error instanceof StateUpdateOutcomeError) {
      console.error("automatic-recovery-open", error.message);
      return html(errorPage(env, "That submission link could not be confirmed", [
        "The original submission link remains valid. Return to the submission form and try opening it again.",
      ]), 503);
    }
    if (!isDurableContractError(error)) throw error;
    reportDurableContract(error);
    return html(errorPage(env, "That submission is temporarily unavailable", [
      "The original submission link remains valid. Please try again in a moment.",
    ]), 503);
  }
}

/**
 * Everything after the proof, shared so the two intakes cannot drift apart.
 *
 * Ordinary browser and agent intakes prove write access by different means; a
 * marked browser test proves checked-in Technical Maintainer authority instead.
 * What follows records that distinction but otherwise shares the same
 * admission, indexes, and dispatch. Two copies would be two definitions of
 * what a submission is.
 */
async function admitSubmission(
  env,
  {
    pendingPath,
    pendingSha,
    pending,
    owner,
    submitter,
    proof,
    replaceId = null,
    preserveOnRefusal = false,
    // Only "submit publicly" names the id: it derives one from the
    // confidential id, so a second press finds the first one's submission.
    fixedId = null,
  },
) {
  // Checked again at admission, against the proof's numeric principal: the
  // switch may have been turned off, or the invitation withdrawn, since the
  // intake began, and admission is what dispatches work.
  if (pending.visibility === "confidential" && !confidentialIntakeAllowed(env, proof?.principal)) {
    return { refused: true, retryable: false, status: 403, ...CONFIDENTIAL_REFUSAL };
  }
  const earlyRepair = await authoritativeEarlyRepair(env, pending, proof);
  if (earlyRepair?.problem) {
    return {
      refused: true,
      retryable: false,
      status: 409,
      title: "That metadata repair could not be prepared",
      detail: [earlyRepair.problem, "Return to the submission form and check the current file."],
    };
  }
  const testSubmission = pending.authorization_relationship === "technical-test";
  // An identical submission that is still in progress, or already reviewed,
  // is not admitted again: it would pay for the same verification and review
  // twice. Only the principal's own open work is read, which is what can be
  // linked back to. The transaction below rechecks that no open submission of
  // this principal appeared after this read.
  const duplicateCheck = proof?.principal?.id && !fixedId
    ? await openSubmissionsForPrincipal(env, proof.principal)
    : null;
  const duplicateOf = duplicateCheck?.entries.find((item) =>
    duplicateSubmission(item.entry.value, pending)) ?? null;
  // New proofs carry the explicit marker. Accept the existing dedicated proof
  // method too, so a choice page minted by the previous deployment does not
  // suddenly acquire a throttle after this Worker is deployed.
  const technicalMaintainer = proof?.technical_maintainer === true ||
    ["technical-team-test", "technical-team-correction"].includes(proof?.method);
  // Registration clears an ordinary submitter's exponential backoff. Active
  // Technical Maintainers are operationally exempt regardless of whether this
  // is a marked test or an ordinary submission.
  const rate = proof?.principal?.id && !technicalMaintainer
    ? await ratePath(env, proof.principal.id)
    : null;
  if (rate) {
    try {
      const current = await readState(env, rate);
      const decision = rateDecision(current.value);
      if (decision.refused || decision.interval > 60) {
        await reconcileRateResets(env, { principalId: proof.principal.id });
      }
    } catch (error) {
      // The admission transaction still validates and enforces the current
      // rate file. An auxiliary catch-up failure grants no admission itself.
      console.error("admission-rate-reset", String(error?.stack ?? error));
    }
  }
  const id = fixedId ?? newSubmissionId();
  const token = newAccessToken();
  const createdAtMs = Date.now();
  // C2: a confidential submission's source is read once, now, before
  // anything is admitted, so nothing runs on a tree the pilot refuses.
  let sourceSha256 = null;
  if (pending.visibility === "confidential") {
    try {
      sourceSha256 = await captureSource(env, {
        id, repository: pending.repository, commit: pending.commit,
        repositoryId: proof?.repository_id ?? null,
      });
    } catch (error) {
      if (error instanceof SourceRefusal) {
        return {
          refused: true, retryable: false, status: 422,
          title: "That commit cannot be submitted confidentially",
          detail: [error.message],
        };
      }
      if (error instanceof SourceUnavailable) {
        console.error("confidential-source", id, error.message);
        await discardSource(env, id).catch(() => {});
        return {
          refused: true, retryable: true, status: 503,
          title: "Palomar could not read that repository just now",
          detail: ["Start the submission again in a moment."],
        };
      }
      throw error;
    }
  }
  const createdAt = new Date(createdAtMs).toISOString().replace(/\.\d+Z$/, "Z");
  const tokenSha256 = await tokenDigest(env, token);
  const principalIndexPath = proof?.principal?.id
    ? await principalPath(env, proof.principal.id)
    : null;
  const recordPath = statePath(id, "state.json");
  const repairPath = earlyRepair ? statePath(id, "repair.json") : null;
  const tokenPath = `index/tokens/${tokenSha256}.json`;
  const replacedRecordPath = replaceId ? statePath(replaceId, "state.json") : null;
  const paths = [
    pendingPath,
    INFLIGHT_INDEX_PATH,
    OPEN_INDEX_PATH,
    recordPath,
    tokenPath,
    ...(earlyRepair ? [repairPath, REPAIR_INDEX_PATH] : []),
    ...(principalIndexPath ? [principalIndexPath] : []),
    ...(replacedRecordPath ? [replacedRecordPath] : []),
    ...(rate ? [rate, RATE_RESET_INDEX_PATH] : []),
  ];
  const baseRecord = {
    ...newRecord({
      id,
      repositoryName: pending.repository,
      commit: pending.commit,
      owner,
      submitter,
      existingId: pending.existing_id,
      context: pending.context,
      requestedPaths: pending.requested_paths ?? {},
      testSubmission,
      authorization: {
        relationship: pending.authorization_relationship,
        ...(pending.authorization_evidence
          ? { evidence: pending.authorization_evidence }
          : {}),
      },
      registryCorrection: pending.registry_correction ?? null,
      confidential: sourceSha256 ? { sourceSha256 } : null,
    }),
    push_proof: proof,
    created_at: createdAt,
    token_sha256: tokenSha256,
  };
  const failureDigest = earlyRepair
    ? await digest(JSON.stringify(earlyRepair.failure))
    : null;
  const repairRevision = earlyRepair
    ? (await digest(JSON.stringify({ id, failureDigest, edits: earlyRepair.edits }))).slice(0, 16)
    : null;
  const repair = earlyRepair ? {
    schema_version: BROWSER_PREFLIGHT_POLICY.formalization_profile_version,
    submission_id: id,
    revision: repairRevision,
    status: "queued",
    requested_at: createdAt,
    source: {
      repository: pending.repository,
      commit: pending.commit,
      formalization_path: formalizationPath(pending),
    },
    failure_digest: failureDigest,
    edits: earlyRepair.edits,
  } : null;
  // The shared BAIF trial (src/baif-shared.js) may choose where an ordinary
  // public verification runs. Read before the transaction: the switch is
  // advisory, and the reconciliation pass moves a routed job back to Namespace
  // if the trial is turned off before a slot takes it.
  const routed = earlyRepair || sourceSha256 || pending.registry_correction ? null
    : await routedExecution({ ...baseRecord, status: "verifying" }, await readTrialConfig(env), {
      attempt: crypto.randomUUID().replaceAll("-", ""), at: createdAt,
    });
  const record = earlyRepair ? {
    ...baseRecord,
    status: "changes-required",
    failure: earlyRepair.failure,
    repair: { revision: repairRevision, status: "queued" },
    events: [{ at: createdAt, status: "changes-required",
      note: "Preliminary metadata repair queued before full verification",
    }],
  } : {
    ...baseRecord,
    // A durable outbox lease. This request owns the first dispatch; if it dies
    // before or after the ambiguous workflow_dispatch response, reconciliation
    // searches for the run and only claims another attempt after the lease.
    dispatch_lease_at: createdAt,
    dispatch_lease_count: 1,
    ...(routed ? { execution: routed } : {}),
    events: [{ at: createdAt, status: "verifying",
      note: "Preparation and mechanical verification queued",
    }],
  };
  let result;
  try {
    result = await transactState(env, paths, (files) => {
      const held = files[pendingPath];
      if (held?.sha === null) {
        return {
          changes: [],
          message: "",
          result: {
            refused: true,
            status: 409,
            title: "That submission was already claimed",
            detail: ["Another request consumed this proof. Start a new submission."],
          },
        };
      }
      if (held?.sha !== pendingSha) {
        return {
          changes: [],
          message: "",
          result: {
            refused: true,
            retryable: true,
            status: 409,
            title: "That submission is being verified",
            detail: ["Another request reserved this proof. Try again."],
          },
        };
      }
      const inflight = inflightOpen(files[INFLIGHT_INDEX_PATH]?.value);
      const reviewer = files[OPEN_INDEX_PATH];
      const reviewerIds = reviewerOpen(reviewer?.value);
      if (duplicateOf) {
        return {
          changes: preserveOnRefusal ? [] : [{ path: pendingPath, delete: true }],
          message: preserveOnRefusal ? "" : "Consume a duplicate submission proof",
          result: {
            refused: true,
            retryable: false,
            status: 409,
            title: "This has already been submitted",
            detail: [
              `Your submission ${duplicateOf.id} has the same repository, commit and configuration. ` +
                `Its current status: ${STATUSES[duplicateOf.entry.value.status] ?? duplicateOf.entry.value.status}.`,
              duplicateOf.entry.value.status === "review-failed"
                ? "Palomar's operators rerun a failed review on the existing submission, so it does not need to be submitted again."
                : "Follow that submission instead of starting another one.",
              "To change anything, submit a new commit or a different configuration.",
            ],
            duplicate: { id: duplicateOf.id },
          },
        };
      }
      if (duplicateCheck && principalIndexPath) {
        const current = files[principalIndexPath];
        const principalIds = current.sha === null
          ? []
          : principalSubmissions(current.value, principalIndexPath);
        const unchecked = principalIds.filter((existing) =>
          reviewerIds.includes(existing) && !duplicateCheck.considered.includes(existing));
        if (unchecked.length) {
          return {
            changes: [],
            message: "",
            result: {
              refused: true,
              retryable: true,
              status: 409,
              title: "Another of your submissions was just started",
              detail: ["Try again in a moment."],
            },
          };
        }
      }
      let replaced = null;
      let availableInflight = inflight;
      if (replaceId) {
        const old = files[replacedRecordPath]?.value;
        const oldPrincipal = old?.push_proof?.principal;
        if (!reviewerIds.includes(replaceId) || !old) {
          return {
            changes: [],
            message: "",
            result: {
              refused: true,
              retryable: true,
              status: 409,
              title: "That earlier submission is no longer in progress",
              detail: ["Refresh the list before deciding what to replace."],
            },
          };
        }
        if (oldPrincipal?.id !== proof?.principal?.id) {
          throw new StateContractError("a replacement did not belong to its authenticated submitter");
        }
        if (String(old.repository).toLowerCase() !== String(pending.repository).toLowerCase()) {
          return {
            changes: [],
            message: "",
            result: {
              refused: true,
              retryable: true,
              status: 409,
              title: "That is not an earlier submission of this repository",
              detail: ["Choose the matching submission, or continue with the new one separately."],
            },
          };
        }
        if (CLOSED.has(old.status)) {
          return {
            changes: [],
            message: "",
            result: {
              refused: true,
              retryable: true,
              status: 409,
              title: "That earlier submission can no longer be abandoned",
              detail: [`It is already ${old.status}.`],
            },
          };
        }
        availableInflight = inflight.filter((item) => item.id !== replaceId);
        // A replacement closes the earlier record for good, so it scrubs it
        // exactly as the submitter's own withdrawal does.
        replaced = withdrawnRecord(old, {
          at: record.created_at,
          note: `Replaced by submission ${id}`,
        });
      }
      let limit = { refused: false, interval: null, starts: null };
      if (rate) {
        const current = files[rate];
        const value = current.sha === null
          ? null
          : atRatePath(rate, () => rateRecord(current.value).value);
        limit = rateDecision(value, createdAtMs);
      }
      // Membership is proved by OAuth before this point. Neither the ordinary
      // submitter backoff above nor its owner/submitter concurrency caps applies
      // to an active Technical Maintainer's account.
      const admission = limit.refused || technicalMaintainer
        ? limit
        : admissionDecision(availableInflight, { owner, submitter });
      if (admission.refused) {
        return {
          changes: preserveOnRefusal ? [] : [{ path: pendingPath, delete: true }],
          message: preserveOnRefusal ? "" : "Consume refused submission proof",
          result: { ...admission, retryable: preserveOnRefusal || admission.retryable },
        };
      }
      if (fixedId && files[recordPath]?.sha !== null) {
        return {
          changes: [], message: "", result: { refused: false, existing: true, id },
        };
      }
      if (
        files[recordPath]?.sha !== null || files[tokenPath]?.sha !== null ||
        (repairPath && files[repairPath]?.sha !== null)
      ) {
        throw new StateContractError("a generated submission identity already exists");
      }
      const nextInflight = earlyRepair
        ? availableInflight
        : [...availableInflight, { id, owner, submitter, at: record.created_at }];
      inflightOpen({ open: nextInflight });
      const nextReviewer = reviewerIds.includes(id)
        ? reviewer.value
        : { ...reviewer.value, open: [...reviewerIds, id] };
      reviewerOpen(nextReviewer);
      const repairQueue = earlyRepair ? files[REPAIR_INDEX_PATH] : null;
      const repairs = earlyRepair ? repairOpen(repairQueue?.value) : null;
      const changes = [
        { path: pendingPath, delete: true },
        ...(replaced ? [{ path: replacedRecordPath, value: replaced }] : []),
        { path: recordPath, value: record },
        { path: INFLIGHT_INDEX_PATH, value: { open: nextInflight } },
        { path: OPEN_INDEX_PATH, value: nextReviewer },
        { path: tokenPath, value: { id } },
        ...(earlyRepair ? [
          { path: repairPath, value: repair },
          { path: REPAIR_INDEX_PATH, value: { ...repairQueue.value, open: [...repairs, id] } },
        ] : []),
      ];
      if (principalIndexPath) {
        const current = files[principalIndexPath];
        const submissionIds = current.sha === null
          ? []
          : principalSubmissions(current.value, principalIndexPath);
        changes.push({
          path: principalIndexPath,
          value: { schema_version: 1, submissions: [...submissionIds, id] },
        });
      }
      if (rate) {
        const resets = rateResetQueue(files[RATE_RESET_INDEX_PATH].value);
        changes.push({
          path: RATE_RESET_INDEX_PATH,
          value: { schema_version: 1, open: [...resets, id] },
        });
        changes.push({
          path: rate,
          value: nextRateRecord({
            starts: limit.starts,
            interval: limit.interval,
            startedAt: record.created_at,
            at: createdAtMs,
          }),
        });
      }
      return {
        changes,
        message: replaced
          ? `Replace submission ${replaceId} with ${id}`
          : `Admit submission ${id}`,
        result: { refused: false, id, token, record },
      };
    });
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new StateContractError(error.message);
    }
    throw error;
  }
  if (result.refused) {
    if (sourceSha256) await discardSource(env, id).catch(() => {});
    return result;
  }
  if (result.existing) return result;
  if (earlyRepair) {
    await dispatchRepairer(env).catch(() => false);
    return { refused: false, id, token };
  }
  // `verifying` with no pinned run is the durable dispatch outbox. A failed or
  // ambiguous request does not undo admission: the scheduled lifecycle first
  // searches for a run, then safely retries one that still has none.
  await dispatchSubmissionVerification(env, result.record, "full").catch((error) => {
    console.error("verification-dispatch", error?.stack ?? String(error));
  });
  return { refused: false, id, token };
}

/**
 * The agent path's proof.
 *
 * An ordinary submission still needs both halves: a ref proves `contents:
 * write`, while a gist names an account. A Registry correction is different by
 * policy: source-repository write access is irrelevant because its immutable
 * baseline cannot move. There the secret gist is the whole proof, and its
 * GitHub-set numeric owner must be in the checked-in Technical Maintainer
 * allowlist. Both routes record the authorization they actually established.
 */
async function verifySubmission(request, env) {
  const body = await request.json().catch(() => ({}));
  const secret = String(body.pending_secret ?? "");
  if (!/^[0-9a-f]{64}$/.test(secret)) return json({ error: "no pending_secret" }, 400);

  const pendingPath = `pending/${await digest(secret)}.json`;
  const pending = await readState(env, pendingPath);
  // One answer for a record that is gone and one that has run out of time: the
  // caller is in the same position either way, holding a secret that will never
  // work again, and the fix for both is to begin at `/api/submit`.
  if (!pending.value || pendingExpired(pending.value)) {
    return json({ error: "that submission has already been verified" }, 404);
  }
  if (!["tag-and-gist", "maintainer-gist"].includes(pending.value.method)) {
    return json({ error: "that intake is a browser sign-in, not an agent submission" }, 409);
  }
  if (pending.value.authorization_relationship === "technical-test") {
    return json({ error: "that authorization requires browser sign-in" }, 409);
  }
  const registryCorrection = pending.value.method === "maintainer-gist";
  if (
    registryCorrection !== Boolean(pending.value.registry_correction) ||
    registryCorrection !==
      (pending.value.authorization_relationship === "palomar-maintainer")
  ) {
    return json({ error: "that agent intake has inconsistent correction authority" }, 409);
  }

  // The attempt is spent before anything is spent on it, and claimed under the
  // sha it was read at. Counting afterwards bounded nothing: twenty calls
  // arriving together all read `attempts: 0`, all made their GitHub calls, and
  // nineteen then lost the write race, so one attempt was recorded for twenty
  // rounds of Palomar's token being pointed at a repository the caller named.
  //
  // What this buys is accounting that holds under concurrency, not exclusive
  // ownership. Every reservation that succeeds allows exactly one proof check
  // and records exactly one attempt, so ten is the most that can ever be spent.
  // Callers racing on the same sha cannot both have it and the losers are told
  // to try again, but one arriving after a reservation has landed can take the
  // next attempt while the first check is still running. That is fine: the
  // bound is on how many checks happen, not on how many happen at once.
  const attempts = Number(pending.value.attempts ?? 0) + 1;
  if (attempts > MAX_VERIFY_ATTEMPTS) {
    await deleteState(env, pendingPath, pending.sha, "Discard an intake that could not be proved");
    return json({ error: "too many attempts; start again" }, 429);
  }
  const reserved = { ...pending.value, attempts };
  try {
    await writeState(env, pendingPath, reserved, "Take a verification attempt", pending.sha);
  } catch {
    return json({ error: "that submission is being verified; try again" }, 409);
  }
  const remaining = MAX_VERIFY_ATTEMPTS - attempts;

  const { repository, commit, challenge } = pending.value;

  // Before the proof, not after. The repository must be the one the challenge
  // was issued for, and GitHub follows renames and transfers silently, so
  // checking afterwards meant Palomar's token had already made calls against
  // whatever now answers to that name for a submission it was always going to
  // refuse.
  const confidential = pending.value.visibility === "confidential";
  let repo = null;
  let tag;
  let gist;
  if (confidential) {
    // Identity first: nothing is asked about a repository that may be private
    // until the gist names an account that may submit confidentially, and
    // every other account gets the one uniform refusal.
    gist = await challengeGist(env, body.gist_id, challenge, {
      issuedAt: pending.value.created_at,
    });
    if (gist.ok && !confidentialIntakeAllowed(env, gist.principal)) {
      return json({ error: CONFIDENTIAL_REFUSAL.title, detail: CONFIDENTIAL_REFUSAL.detail }, 403);
    }
    if (gist.ok) {
      let found;
      try {
        found = await confidentialAgentProof(env, {
          repository, commit, challenge, principal: gist.principal,
        });
      } catch (error) {
        if (!(error instanceof SourceUnavailable)) throw error;
        console.error("confidential-viewer", error.message);
        return json({
          error: "Palomar could not read that repository just now",
          proof_consumed: false,
          attempts_remaining: remaining,
        }, 503);
      }
      repo = found.repo;
      tag = repo ? found.tag : {
        ok: false,
        reason: "the repository could not be read; a private repository needs the Palomar Source App installed",
      };
    } else {
      tag = { ok: false, reason: "not checked: the gist was refused" };
    }
  } else {
    repo = await fetchRepository(env.GITHUB_TOKEN, repository);
    if (pending.value.repository_id && repo?.id !== pending.value.repository_id) {
      return json({
        error: "that repository is not the one this submission began for",
        attempts_remaining: remaining,
      }, 409);
    }
    tag = registryCorrection
      ? { ok: true }
      : await challengeTag(env.SUBMISSION_TOKEN, repository, challenge, commit);
    gist = tag.ok
      ? await challengeGist(env, body.gist_id, challenge, {
          issuedAt: pending.value.created_at,
        })
      : { ok: false };
  }
  if (registryCorrection && gist.ok && !isTechnicalMaintainer(gist.principal)) {
    gist = {
      ok: false,
      reason: "the gist owner is not an active Palomar Technical Maintainer",
    };
  }
  if (!tag.ok || !gist.ok) {
    return json({
      error: "that proof was refused",
      ...(registryCorrection ? {} : { tag: tag.ok ? "accepted" : tag.reason }),
      gist: gist.ok ? "accepted" : (gist.reason ?? "not checked: the tag was refused"),
      attempts_remaining: remaining,
    }, 403);
  }

  // The reservation above replaced the blob, so admission binds itself to the
  // exact held version. Its deletion is part of the same commit as every
  // accepted admission write (or the sole change for a policy refusal).
  const held = await readState(env, pendingPath);
  if (!held.value) {
    return json({ error: "that submission could not be claimed; try again" }, 409);
  }

  let admitted;
  try {
    admitted = await admitSubmission(env, {
      pendingPath,
      pendingSha: held.sha,
      pending: pending.value,
      owner: repo?.owner?.login ?? null,
      submitter: gist.principal.login,
      proof: {
        schema_version: 1,
        method: registryCorrection ? "technical-team-correction" : "tag-and-gist",
        binding: registryCorrection
          ? "active-technical-team-membership"
          : "separately-attested",
        verified_at: recordedAt(),
        repository_id: confidential ? repo.id : pending.value.repository_id,
        commit,
        challenge_sha256: await digest(challenge),
        principal: gist.principal,
        ...(registryCorrection ? { technical_maintainer: true } : {}),
      },
    });
  } catch (error) {
    if (error instanceof StateUpdateOutcomeError) {
      console.error("agent-admission", error.message);
      return json({
        error: "submission intake outcome is unknown",
        proof_consumed: "unknown",
        retry: "Do not retry automatically; ask in the #Palomar channel on the Lean Zulip (https://leanprover.zulipchat.com/#narrow/channel/621638-Palomar) for an operator to inspect State.",
        attempts_remaining: remaining,
      }, 503);
    }
    if (isDurableContractError(error)) {
      reportDurableContract(error);
      return json({
        error: "submission intake is temporarily unavailable",
        proof_consumed: false,
        retry: "Keep the proof artifacts and retry this request.",
        attempts_remaining: remaining,
      }, 503);
    }
    console.error("agent-admission", error?.stack ?? String(error));
    return json({
      error: "submission intake could not be completed",
      proof_consumed: false,
      retry: "Keep the proof artifacts and retry this request.",
      attempts_remaining: remaining,
    }, 500);
  }
  if (admitted.refused) {
    if (admitted.retryable) {
      return json({
        error: admitted.title,
        detail: admitted.detail,
        proof_consumed: false,
      }, admitted.status);
    }
    return consumedProofResponse(
      {
        error: admitted.title,
        detail: admitted.detail,
        ...(admitted.duplicate
          ? {
              existing_submission_id: admitted.duplicate.id,
              // The agent proof names an account but is not the browser
              // sign-in that recovery trusts, so no new capability is minted
              // here. The original access token still works.
              existing_submission: "Use the access_token returned when it was submitted, " +
                `or recover a link by signing in with GitHub at ${new URL(request.url).origin}/submissions`,
            }
          : {}),
      },
      admitted.status,
    );
  }
  return json({
    submission_id: admitted.id,
    access_token: admitted.token,
    proof_consumed: true,
    status_url: `${new URL(request.url).origin}/s#${admitted.token}`,
    next: [
      registryCorrection ? `Delete the proof gist now:` : `Delete both proof artifacts now:`,
      ...(
        registryCorrection
          ? []
          : [`  gh api -X DELETE repos/${repository}/git/refs/tags/${CHALLENGE_TAG_PREFIX}${challenge}`]
      ),
      `  gh api -X DELETE gists/${body.gist_id}`,
      `Then send Authorization: Bearer <access_token> on the status and`,
      `decision requests. Do not exchange it for a cookie: that path is`,
      `for the browser, and it refuses a caller that is not one.`,
    ].join("\n"),
  });
}

/** Answer one structurally unusable browser binding without touching State. */
async function refusedIntakeCredential(env, nonce) {
  return html(
    errorPage(env, "That sign-in did not begin here", [
      "Palomar completes a sign-in only in the browser that started it.",
      "If this was you, start again from the submission form.",
    ]),
    400,
    { "set-cookie": await intakeCookie(nonce, null, { clear: true }) },
  );
}

/**
 * Prove ordinary repository write access or an explicit technical-team test.
 *
 * The token is used once, here, and never stored. Ordinary push access is not
 * the same as authorship; the test exception claims neither, and its distinct
 * relationship and proof make it permanently non-registerable.
 */
async function completeSubmission(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const nonce = url.searchParams.get("state");
  if (!code || !nonce) return html(errorPage(env, "That sign-in did not complete", []), 400);

  const nonceDigest = await digest(nonce);
  const credential = intakeCredential(request, nonceDigest);
  // A malformed or ambiguous protected name can only come from a raw client,
  // proxy corruption, or a broken cookie implementation. It has no authority
  // to consume the pending proof, so stop before even reading durable State.
  // The pending record remains available for a legitimate callback or sweep.
  if (credential.kind === "invalid" || credential.kind === "ambiguous") {
    return refusedIntakeCredential(env, nonce);
  }
  const pendingPath = `pending/${nonceDigest}.json`;
  const pending = await readState(env, pendingPath);
  if (!pending.value || pendingExpired(pending.value)) {
    // Told apart here, because the two are different things to be told. One
    // sign-in was finished already and the other was left open too long, and
    // somebody who spent a quarter of an hour authenticating deserves to know
    // that is what happened rather than to wonder who used their link.
    //
    // The cookie goes either way. It outlives the record on purpose, and with
    // the record gone it opens nothing; leaving it set means a browser carries
    // a credential for an intake that no longer exists.
    return html(
      pending.value
        ? errorPage(env, "That sign-in took too long", [
            "A submission has fifteen minutes to finish signing in, and this one is past that.",
            "Nothing was recorded. Start again from the submission form.",
          ])
        : errorPage(env, "That sign-in has already been used", [
            "Start again from the submission form.",
          ]),
      400,
      { "set-cookie": await intakeCookie(nonce, null, { clear: true }) },
    );
  }

  // The cookie half of the intake, checked before the code is exchanged. It
  // can be absent because the browser finishing this sign-in is not the one
  // that began it, which is the attack, and it can be absent because the
  // browser was told to keep no cookies or because its hour ran out, which is
  // not. Both get the same answer: there is no way to tell them apart from
  // here, and guessing at which it was would only make the message worse.
  //
  // Its hour is deliberately longer than the record's quarter of an hour, and
  // has to be: a verified sign-in that is kept for the submission choice starts
  // a fresh quarter of an hour of its own, so the same cookie is still wanted
  // half an hour after it was set. The read above is what expires an intake;
  // the cookie only has to outlast it.
  const presented = credential.kind === "valid" ? credential.value : null;
  const expected = pending.value.binding_sha256;
  if (!expected || !presented || (await digest(presented)) !== expected) {
    // Consuming it stops the same link being offered to the next person, and
    // stops a leaked callback URL being replayed by whoever composed the flow.
    // Not fatal if it fails, unlike the consumption on the success path: this
    // request is refused either way and the sweep collects the record within
    // the quarter hour. Logged rather than ignored, so a delete that keeps
    // failing is visible before it becomes a pile.
    if (!(await deleteState(env, pendingPath, pending.sha,
                            "Discard an intake finished elsewhere"))) {
      console.error("pending", `could not discard ${pendingPath}`);
    }
    return refusedIntakeCredential(env, nonce);
  }

  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: env.OAUTH_CLIENT_ID,
      client_secret: env.OAUTH_CLIENT_SECRET,
      code,
    }),
  });
  const granted = await tokenResponse.json();
  if (!granted?.access_token) {
    return html(errorPage(env, "GitHub declined that sign-in", []), 400);
  }

  const user = await (
    await fetch("https://api.github.com/user", {
      headers: {
        authorization: `Bearer ${granted.access_token}`,
        accept: "application/vnd.github+json",
        "user-agent": "palomar-server",
      },
    })
  ).json();

  const submitter = user?.login;
  const principal = { login: submitter, id: user?.id };
  if (!submitter || !Number.isSafeInteger(user?.id)) {
    // Every quota keys on this. Without it the old code bucketed submissions
    // under the empty string, where they throttled each other.
    return html(
      errorPage(env, "GitHub did not say who you are", spentSignInProblems([
        "Palomar could not read your GitHub login, and admits nothing it cannot attribute.",
      ])),
      502,
      { "set-cookie": await intakeCookie(nonce, null, { clear: true }) },
    );
  }
  const identityCookie = await githubIdentityCookie(env, principal);
  const identified = (response) => withCookie(response, identityCookie);

  if (pending.value.method === "oauth-recovery") {
    try {
      const recovered = await issueRecoveryLinks(env, {
        pendingPath,
        pendingSha: pending.sha,
        principal,
        consumePending: true,
      });
      return identified(html(
        submissionsPage(env, { submissions: recovered.submissions }),
        200,
        { "set-cookie": await intakeCookie(nonce, null, { clear: true }) },
      ));
    } catch (error) {
      if (error instanceof StateUpdateOutcomeError) {
        console.error("submission-recovery", error.message);
      } else if (isDurableContractError(error)) {
        reportDurableContract(error);
      } else {
        console.error("submission-recovery", error?.stack ?? String(error));
      }
      return identified(html(
        errorPage(env, "Submission recovery is temporarily unavailable", [
          "No original link was invalidated. Please try recovery again in a moment.",
        ]),
        503,
        { "set-cookie": await intakeCookie(nonce, null, { clear: true }) },
      ));
    }
  }

  if (pending.value.oauth_verification) {
    return identified(html(errorPage(env, "That sign-in is already waiting for your choice", [
      "Return to the choice page, or start again from the submission form.",
    ]), 409));
  }

  const confidential = pending.value.visibility === "confidential";
  // Who may make a confidential submission is decided before the Source App
  // is asked anything about the repository.
  if (confidential && !confidentialIntakeAllowed(env, principal)) {
    if (!(await deleteState(env, pendingPath, pending.sha, "Discard a refused confidential intake"))) {
      console.error("pending", `could not discard ${pendingPath}`);
    }
    return identified(html(
      errorPage(env, CONFIDENTIAL_REFUSAL.title, spentSignInProblems(CONFIDENTIAL_REFUSAL.detail)),
      403,
      { "set-cookie": await intakeCookie(nonce, null, { clear: true }) },
    ));
  }
  let viewer;
  try {
    viewer = confidential
      ? await confidentialViewer(env, pending.value.repository, principal, granted.access_token)
      : await fetchRepository(granted.access_token, pending.value.repository);
  } catch (error) {
    if (!(error instanceof SourceUnavailable)) throw error;
    console.error("confidential-viewer", error.message);
    return identified(html(errorPage(env, "Palomar could not read that repository just now", [
      "Nothing was consumed. Try again in a moment.",
    ]), 503));
  }

  const requestedTechnicalTest =
    pending.value.authorization_relationship === "technical-test";
  const requestedRegistryCorrection =
    pending.value.authorization_relationship === "palomar-maintainer";
  if (requestedTechnicalTest && (
    !viewer ||
    viewer.private === true ||
    (pending.value.repository_id != null && viewer.id !== pending.value.repository_id)
  )) {
    if (!(await deleteState(env, pendingPath, pending.sha,
                            "Discard a technical test whose repository changed"))) {
      console.error("pending", `could not discard ${pendingPath}`);
    }
    return identified(html(
      errorPage(env, "That repository is not the one this test began for", spentSignInProblems([
        `${pending.value.repository} could not be read as the same public repository.`,
      ])),
      409,
      { "set-cookie": await intakeCookie(nonce, null, { clear: true }) },
    ));
  }
  if (!viewer) {
    return identified(html(errorPage(env, "That repository can no longer be read", [
      `${pending.value.repository} may have been deleted, transferred, or made private.`,
      "Start again after confirming that the public repository is available.",
    ]), 403));
  }
  const technicalMaintainer = isTechnicalMaintainer(principal);
  if (requestedTechnicalTest && !technicalMaintainer) {
    if (!(await deleteState(env, pendingPath, pending.sha,
                            "Discard a test requested by a nonmember"))) {
      console.error("pending", `could not discard ${pendingPath}`);
    }
    return identified(html(
      errorPage(env, "This submission is not authorized", spentSignInProblems([
        "Choose one of the authorization relationships offered on the submission form.",
      ])),
      403,
      { "set-cookie": await intakeCookie(nonce, null, { clear: true }) },
    ));
  }
  if (requestedRegistryCorrection && !technicalMaintainer) {
    if (!(await deleteState(env, pendingPath, pending.sha,
                            "Discard a correction requested by a nonmember"))) {
      console.error("pending", `could not discard ${pendingPath}`);
    }
    return identified(html(
      errorPage(env, "This correction is not authorized", spentSignInProblems([
        "Registry corrections are limited to Palomar Technical Maintainers.",
      ])),
      403,
      { "set-cookie": await intakeCookie(nonce, null, { clear: true }) },
    ));
  }

  const technicalTest = requestedTechnicalTest || (
    !requestedRegistryCorrection &&
    !viewer?.permissions?.push &&
    technicalMaintainer &&
    viewer.private !== true &&
    (pending.value.repository_id == null || viewer.id === pending.value.repository_id)
  );
  if (!viewer?.permissions?.push && !technicalTest && !requestedRegistryCorrection) {
    // Deliberately before the pending record is consumed. Consuming first
    // meant a refused submitter lost everything they had typed, undoing the
    // care `beginSubmission` takes to hand it back to them.
    return identified(html(errorPage(env, "You cannot push to that repository", [
      `Palomar asks submitters to prove write access to ${pending.value.repository}.`,
      "If you are submitting someone else's formalization, ask a maintainer to submit it.",
    ]), 403));
  }

  // Anyone with ordinary push access, and each allowlisted Technical
  // Maintainer test, can reach this point. `admitSubmission` exempts every
  // allowlisted Technical Maintainer account from the per-principal backoff and
  // owner/submitter caps. The unauthenticated edge throttle remains in front of
  // this flow because identity is not known until OAuth completes.
  const owner = viewer.owner?.login ?? null;
  const admittedPending = technicalTest && !requestedTechnicalTest
    ? {
        ...pending.value,
        authorization_relationship: "technical-test",
        authorization_evidence: null,
      }
    : pending.value;
  const proof = {
    schema_version: 1,
    method: requestedRegistryCorrection
      ? "technical-team-correction"
      : technicalTest ? "technical-team-test" : "oauth",
    // Keep the durable vocabulary consumed by the reviewer. Technical
    // Maintainer authority itself is the checked-in numeric-id set.
    binding: (technicalTest || requestedRegistryCorrection)
      ? "active-technical-team-membership" : "same-account",
    verified_at: recordedAt(),
    repository_id: viewer.id ?? null,
    commit: pending.value.commit,
    principal,
    ...(technicalMaintainer ? { technical_maintainer: true } : {}),
  };
  const verification = { owner, submitter, proof };
  let admitted;
  try {
    const current = await issueRecoveryLinks(env, {
      pendingPath,
      pendingSha: pending.sha,
      principal,
      verification,
      onlyIfAny: true,
    });
    if (current.submissions.length) {
      return identified(html(submissionsPage(env, {
        submissions: current.submissions,
        pending: pending.value,
        nonce,
      })));
    }
    admitted = await admitSubmission(env, {
      pendingPath,
      pendingSha: pending.sha,
      pending: admittedPending,
      owner,
      submitter,
      proof,
    });
  } catch (error) {
    if (error instanceof StateUpdateOutcomeError) {
      console.error("browser-admission", error.message);
      return identified(html(
        errorPage(env, "Submission intake outcome is unknown", [
          "Do not start another submission yet; ask in the #Palomar channel on the Lean Zulip (https://leanprover.zulipchat.com/#narrow/channel/621638-Palomar) for an operator to inspect State.",
        ]),
        503,
        { "set-cookie": await intakeCookie(nonce, null, { clear: true }) },
      ));
    }
    const contractFailure = isDurableContractError(error);
    if (contractFailure) reportDurableContract(error);
    else console.error("browser-admission", error?.stack ?? String(error));
    return identified(html(
      errorPage(
        env,
        contractFailure
          ? "Submission intake is temporarily unavailable"
          : "Submission intake could not be completed",
        spentSignInProblems(["This is ours to fix, not yours."]),
      ),
      contractFailure ? 503 : 500,
      { "set-cookie": await intakeCookie(nonce, null, { clear: true }) },
    ));
  }
  if (admitted.refused) {
    return identified(html(
      errorPage(env, admitted.title, spentSignInProblems(admitted.detail)),
      admitted.status,
      { "set-cookie": await intakeCookie(nonce, null, { clear: true }) },
    ));
  }
  const { token } = admitted;
  return identified(new Response(null, {
    status: 303,
    headers: {
      location: `${new URL(request.url).origin}/s#${token}`,
      // Spent. Leaving it would put a live secret in the browser for fifteen
      // minutes against a record that no longer exists.
      "set-cookie": await intakeCookie(nonce, null, { clear: true }),
      ...SECURITY_HEADERS,
    },
  }));
}

/** Finish a new intake after the authenticated submitter has seen current work. */
async function completeSubmissionChoice(request, env) {
  if (!madeByThisSite(request)) {
    return html(errorPage(env, "That choice did not come from this site", [
      "Return to Palomar's submission form and authenticate again.",
    ]), 403);
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    return html(errorPage(env, "That submission choice could not be read", []), 400);
  }
  const nonce = String(form.get("state") ?? "");
  const replaceId = String(form.get("replace_id") ?? "") || null;
  if (!/^[0-9a-f]{64}$/.test(nonce) || (replaceId && !/^[0-9a-z]{12}$/.test(replaceId))) {
    return html(errorPage(env, "That submission choice is malformed", []), 400);
  }

  const nonceDigest = await digest(nonce);
  const credential = intakeCredential(request, nonceDigest);
  const pendingPath = `pending/${nonceDigest}.json`;
  const pending = await readState(env, pendingPath);
  const presented = credential.kind === "valid" ? credential.value : null;
  const expected = pending.value?.binding_sha256;
  if (
    !pending.value ||
    // The choice has its own quarter of an hour, counted from the moment the
    // sign-in was verified rather than from when the submission began. Past
    // that this page says what it already said: expired, authenticate again.
    pendingExpired(pending.value) ||
    pending.value.method !== "oauth" ||
    !expected ||
    !presented ||
    (await digest(presented)) !== expected
  ) {
    return html(errorPage(env, "That submission choice expired or opened elsewhere", [
      "Authenticate again to get fresh links and make the choice in this browser.",
    ]), 400, { "set-cookie": await intakeCookie(nonce, null, { clear: true }) });
  }
  const verification = pending.value.oauth_verification;
  const proof = verification?.proof;
  const principal = proof?.principal;
  if (
    typeof verification?.submitter !== "string" ||
    !Number.isSafeInteger(principal?.id) ||
    principal.login !== verification.submitter
  ) {
    return html(errorPage(env, "That submission choice is no longer usable", [
      "Authenticate again before choosing whether to continue or replace earlier work.",
    ]), 409);
  }

  const admittedPending = proof.method === "technical-team-test"
    ? {
        ...pending.value,
        authorization_relationship: "technical-test",
        authorization_evidence: null,
      }
    : pending.value;
  let admitted;
  try {
    admitted = await admitSubmission(env, {
      pendingPath,
      pendingSha: pending.sha,
      pending: admittedPending,
      owner: verification.owner ?? null,
      submitter: verification.submitter,
      proof,
      replaceId,
      preserveOnRefusal: true,
    });
  } catch (error) {
    if (error instanceof StateUpdateOutcomeError) {
      console.error("submission-choice", error.message);
      return html(errorPage(env, "Submission intake outcome is unknown", [
        "Do not make another choice yet; ask in the #Palomar channel on the Lean Zulip (https://leanprover.zulipchat.com/#narrow/channel/621638-Palomar) for an operator to inspect State.",
      ]), 503);
    }
    const contractFailure = isDurableContractError(error);
    if (contractFailure) reportDurableContract(error);
    else console.error("submission-choice", error?.stack ?? String(error));
    return html(errorPage(env, "Submission intake is temporarily unavailable", [
      "The earlier submission was not abandoned. Please try again in a moment.",
    ]), contractFailure ? 503 : 500);
  }

  if (admitted.refused) {
    return html(errorPage(env, admitted.title, [
      ...admitted.detail,
      "The earlier submission and its recovery link were not changed. Go back to review it or try this choice again later.",
    ]), admitted.status);
  }

  return new Response(null, {
    status: 303,
    headers: {
      location: `${new URL(request.url).origin}/s#${admitted.token}`,
      "set-cookie": await intakeCookie(nonce, null, { clear: true }),
      ...SECURITY_HEADERS,
    },
  });
}

/**
 * Who is asking, and whether they were allowed to ask this way.
 *
 * Returns the submission entry, or a Response to send instead. Current status
 * pages and agents present a non-ambient bearer token. Legacy clients may
 * still carry a session cookie; mutating endpoints pass `mutating` so those
 * ambient credentials are accepted only from this origin. Reading a review
 * cross-origin is already stopped by the browser refusing to hand over the
 * response.
 */
async function caller(env, request, { mutating = false } = {}) {
  const presented = bearerToken(request);
  if (presented) {
    const entry = await loadByToken(env, presented);
    return entry ?? json({ error: "not found" }, 404);
  }
  if (mutating && !madeByThisSite(request)) {
    return json({
      error: "that request did not come from this site",
      detail:
        "A browser must make this call from Palomar's own pages. A client that " +
        "is not a browser should present the access token as " +
        "`Authorization: Bearer <token>` instead of exchanging it for a cookie.",
    }, 403);
  }
  const entry = await loadByToken(env, sessionToken(request));
  return entry ?? json({ error: "not found" }, 404);
}

async function loadByToken(env, token) {
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const pointer = await readState(env, `index/tokens/${await tokenDigest(env, token)}.json`);
  if (!pointer.value?.id) return null;
  const record = await readState(env, statePath(pointer.value.id, "state.json"));
  return record.value ? { record: record.value, sha: record.sha } : null;
}

/**
 * How long an automated review has been taking lately, in seconds, from
 * starting to finishing. The wait before one starts is `reviewQueue`.
 *
 * Recorded by the reviewer as each review finishes. Absent until one has, so
 * the page says nothing about duration rather than inventing a figure.
 */
async function typicalReviewSeconds(env) {
  const timing = await readState(env, "index/review-timing.json");
  const seconds = timing.value?.seconds;
  if (!Array.isArray(seconds) || !seconds.length) return null;
  const sorted = [...seconds].filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return Math.round(sorted[Math.floor(sorted.length / 2)]);
}

/**
 * C8 withdraw for a confidential submission: tombstone first, then C5
 * `withdrawn`, then the usual scrubbed State withdrawal, then the cleanup
 * job. Every step is idempotent, so pressing again after a failure finishes
 * the job. The tombstone alone already makes both certificates read
 * `withdrawn`, and State's daily cleanup run finds any tombstone still pending.
 * Unlike a public withdrawal it is allowed in every status, because it is how
 * the author has Palomar delete what it holds.
 */
async function withdrawConfidentialSubmission(env, entry) {
  const record = entry.record;
  try {
    await withdrawConfidential(env, record.id);
  } catch (error) {
    console.error("confidential-withdraw", record.id, String(error?.message ?? error));
    return json({ error: "the withdrawal could not be completed just now; press withdraw again" }, 503);
  }
  if (record.status !== "withdrawn") {
    if (record.status === "verifying") {
      try {
        await assertInflightContract(env);
      } catch (error) {
        if (!(error instanceof StateContractError)) throw error;
        reportDurableContract(error);
        return json({ error: "submission decisions are temporarily unavailable" }, 503);
      }
    }
    const next = withdrawnRecord(record, { at: recordedAt(), note: "Withdrawn by the submitter" });
    await writeState(env, statePath(next.id, "state.json"), next, `Withdraw ${next.id}`, entry.sha);
    if (record.status === "verifying") await release(env, next.id);
  }
  await dispatchCleanup(env, record.id).catch(() => false);
  return json({ ok: true });
}

/**
 * C7: make an ordinary public submission of a held confidential one.
 *
 * Checked at click time: the confidential record is held, the repository is
 * now public and the same repository, the commit is on its default branch,
 * and the author who proved write access at intake still has it now. The
 * public submission's id is derived from the confidential id, so a second
 * press returns the same submission. Nothing here writes the lifecycle.
 */
async function submitPublicly(env, entry, url) {
  const record = entry.record;
  if (record.visibility !== "confidential") {
    return json({ error: "only a confidential submission can be submitted publicly" }, 409);
  }
  const principal = record.push_proof?.principal;
  if (!Number.isSafeInteger(principal?.id) || typeof principal.login !== "string") {
    return json({ error: "this submission no longer records who made it" }, 409);
  }
  const lifecycle = (await readLifecycle(env, record.id))?.value ?? null;
  let refusal;
  try {
    refusal = await submitPubliclyRefusal(env, lifecycle, principal);
  } catch (error) {
    if (!(error instanceof SourceUnavailable)) throw error;
    console.error("submit-publicly", record.id, error.message);
    return json({ error: "Palomar could not check the repository just now; try again" }, 503);
  }
  if (refusal) return json({ error: refusal }, 409);

  const publicId = await publicSubmissionId(env, record.id);
  const origin = new URL(url).origin;
  const answer = (token) => json({ id: publicId, status_url: token ? `${origin}/s#${token}` : null });
  if ((await readState(env, statePath(publicId, "state.json"))).value) {
    return answer(await issueRecoveryLink(env, principal, publicId));
  }
  // An ordinary pending intake, consumed at once by the ordinary admission.
  // It is never handed to a browser, so it carries no binding.
  const pendingPath = `pending/${await digest(newAccessToken())}.json`;
  await writeState(env, pendingPath, {
    schema_version: 2,
    method: "oauth",
    challenge: newAccessToken(),
    repository_id: lifecycle.repository_id,
    attempts: 0,
    repository: lifecycle.repository,
    commit: lifecycle.commit,
    existing_id: null,
    context: null,
    requested_paths: record.requested_paths ?? {},
    authorization_relationship: record.authorization?.relationship ?? "maintainer",
    authorization_evidence: record.authorization?.evidence ?? null,
    created_at: recordedAt(),
  }, "Begin submission");
  const pending = await readState(env, pendingPath);
  const admitted = await admitSubmission(env, {
    pendingPath,
    pendingSha: pending.sha,
    pending: pending.value,
    owner: lifecycle.repository.split("/")[0],
    submitter: principal.login,
    proof: { ...record.push_proof, verified_at: recordedAt() },
    fixedId: publicId,
  });
  if (admitted.refused) {
    return json({ error: admitted.title, detail: admitted.detail }, admitted.status ?? 409);
  }
  if (admitted.existing) {
    await deleteState(env, pendingPath, pending.sha, "Discard a duplicate public submission").catch(() => false);
    return answer(await issueRecoveryLink(env, principal, publicId));
  }
  return answer(admitted.token);
}

/**
 * The run as the token holder may see it.
 *
 * A public run is returned exactly as recorded. A private run's URL names the
 * private caller repository and opens only for its members, so it is withheld
 * and the run is marked private.
 */
function submitterRun(run, confidential) {
  if (!run) return null;
  if (!confidential) return run;
  return {
    id: run.id ?? null,
    status: run.status ?? null,
    conclusion: run.conclusion ?? null,
    started_at: run.started_at ?? null,
    visibility: "private",
  };
}

/** Refresh a verifying submission from the run it dispatched. */
async function refresh(env, entry) {
  const record = entry.record;
  const escalated = await maybeEscalate(env, record);
  if (escalated) return escalated;
  // Polling is a fast path; the durable admission queue also applies these
  // resets on the maintenance schedule when no browser remains open.
  if (["registered", "changes-required"].includes(record.status)
      && !record.rate_reset_at && record.push_proof?.principal?.id) {
    try {
      return (await settleRateReset(env, record.id)).record;
    } catch (error) {
      // A reset is auxiliary to displaying an already settled result. Keep the
      // receipt unset on failure so the schedule or a later poll retries it.
      console.error("rate-reset", String(error?.stack ?? error));
      return record;
    }
  }
  const phase = activeSubmissionPhase(record);
  if (!phase) return record;
  const { run } = await findVerificationRun(env, record.id, {
    origin: verificationOrigin(env, record),
    pinnedRunId: record[phase.runField]?.id ?? null,
    since: record.execution?.started_at ?? record.created_at,
    executionAttempt: record.execution?.attempt,
    mode: phase.mode,
  });
  if (!run) return record;
  // The run is pinned the first time it is seen. A second run carrying the
  // same public submission id must not be able to take its place.
  if (record[phase.runField]?.id && record[phase.runField].id !== run.id) return record;

  // Finding it retires the outbox lease: this run is now the one durable thing
  // every later refresh asks for, so no path may dispatch another by name.
  const next = { ...record, [phase.runField]: run };
  delete next[phase.missesField];
  delete next[phase.leaseAtField];
  delete next[phase.leaseCountField];
  if (run.status === "completed") {
    if (phase.mode === "preflight" && run.conclusion === "success") {
      const queuedAt = recordedAt();
      next.status = "verifying";
      next.dispatch_lease_at = queuedAt;
      next.dispatch_lease_count = 1;
      next.events = [
        ...record.events,
        { at: queuedAt, status: "verifying", note: "Preflight passed; verification queued" },
      ];
      await writeState(
        env,
        statePath(record.id, "state.json"),
        next,
        `Queue full verification for ${record.id}`,
        entry.sha,
      );
      await dispatchSubmissionVerification(env, next, "full").catch((error) => {
        console.error("verification-dispatch", error?.stack ?? String(error));
      });
      return next;
    }
    next.status = phase.mode === "preflight"
      ? "preflight-reporting"
      : run.conclusion === "success" ? "awaiting-review" : "verification-reporting";
    next.events = [
      ...record.events,
      {
        at: recordedAt(),
        status: next.status,
        note: `${phase.mode === "preflight" ? "Preflight" : "Verification"} ${run.conclusion}`,
      },
    ];
  }
  if (!activeSubmissionPhase(next) && next.status !== "verification-reporting" && activeSubmissionPhase(record)) {
    // Validate the capacity contract before another index can be changed. The
    // release itself deliberately re-reads after queueing, so it does not carry
    // this older optimistic SHA across the intervening work.
    await assertInflightContract(env);
  }
  const handoffToReviewer = [
    "awaiting-review", "preflight-reporting", "verification-reporting",
  ].includes(next.status);
  if (handoffToReviewer) {
    // Before the record says `awaiting-review`, and not caught. A submission
    // that settles without an entry in the reviewer's queue is one nothing
    // looks at until the weekly rebuild, and a failure swallowed here leaves a
    // record that will not be repaired sooner than that, because it no longer
    // looks like it needs anything. Failing leaves it `verifying`, which the
    // next pass retries.
    await openSubmission(env, record.id);
  }
  if (JSON.stringify(next) !== JSON.stringify(record)) {
    await writeState(
      env,
      statePath(record.id, "state.json"),
      next,
      `Update ${record.id}: ${next.status}`,
      entry.sha,
    );
  }
  if (handoffToReviewer) {
    // Dispatch only after the reporting/reviewing state is durable. A runner
    // can start immediately; waking it while the record still says
    // `preflighting` or `verifying` makes that successful wake-up a no-op.
    // The schedule remains the backstop for a rejected dispatch.
    await dispatchReviewer(env).catch(() => false);
  }
  if (!activeSubmissionPhase(next) && next.status !== "verification-reporting" && activeSubmissionPhase(record)) {
    // Commit the terminal state before releasing capacity. If the fresh
    // compare-and-swap release then fails, scheduled reconciliation sees the
    // non-verifying record and drops the stale reservation. Releasing first
    // could instead leave a verifying record outside the only set reconciliation
    // walks.
    await release(env, record.id);
  }
  return next;
}

export default {
  /**
   * A cron handler has no submitter waiting on it and no response anyone reads,
   * so delegate to maintenance that attempts every task and throws after any
   * failure. The platform can then record a failure instead of silently letting
   * admission slots or abandoned intake accumulate.
   */
  async scheduled(event, env) {
    if (env.PALOMAR_WRITES_PAUSED === "true") {
      console.log("maintenance", "scheduled writes paused");
      return;
    }
    await scheduledMaintenance(await withInstallationTokens(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      const missing = REQUIRED_SECRETS
        .filter((options) => !options.some((names) => names.every((name) => env[name])))
        .map((options) => options.map((names) => names.join(" and ")).join(" or "));

      // Answered ahead of the refusal below, because a health endpoint that
      // stops answering when the configuration is wrong cannot report the one
      // thing worth reporting. Whether the service is up, and nothing else:
      // naming what is missing here would tell anybody who asked which secrets
      // this deployment has and which it has lost, and the log already says it
      // where an operator can read it and a stranger cannot. GET and HEAD, like
      // every other route here.
      if ((request.method === "GET" || request.method === "HEAD") &&
          url.pathname === "/healthz") {
        // The limiter counts here too. Intake refuses without it, so a
        // deployment that has lost it is not serving its main purpose, and a
        // health endpoint that answered `ok` would be the last place that knew.
        const ok = missing.length === 0 && Boolean(env.INTAKE_LIMITER);
        return json({ ok }, ok ? 200 : 503);
      }

      // A missing secret is not a per-request failure to be reported five ways;
      // it is a deployment that should not be serving. Refusing everything is
      // also what makes the pepper's absence impossible to miss, which is the
      // whole reason it stopped defaulting to the empty string.
      if (missing.length) {
        console.error("configuration", `missing: ${missing.join(", ")}`);
        return html(
          errorPage(env, "Palomar is not configured", [
            "This deployment is missing something it needs and is not accepting",
            "submissions. This is ours to fix, not yours.",
          ]),
          503,
        );
      }

      env = await withInstallationTokens(env);

      // While confidential intake is closed, its routes and files answer as
      // unknown routes do, so nothing about the mode is discoverable.
      if (isConfidentialRoute(request.method, url.pathname) && !confidentialIntakeOpen(env)) {
        return html(errorPage(env, "No such page", []), 404);
      }

      // Account moves need a short, observable interval in which state cannot
      // change while the final copy and index rekey are made. Keep status and
      // dashboard reads available, but refuse every route that can mutate the
      // private state repository or dispatch work. This is a plain deployment
      // variable so entering and leaving maintenance never exposes a secret.
      const pausedOperation = PAUSED_OPERATIONS.has(`${request.method} ${url.pathname}`);
      if (env.PALOMAR_WRITES_PAUSED === "true" && pausedOperation) {
        console.log("maintenance", `${request.method} ${url.pathname} refused`);
        if (url.pathname.startsWith("/api/")) {
          return json({
            error: "Palomar is briefly read-only for scheduled maintenance",
            detail: "Keep this page open and try again after the maintenance window.",
          }, 503);
        }
        return html(errorPage(env, "Palomar is briefly read-only", [
          "No submission data was changed. Try again after the maintenance window.",
        ]), 503);
      }

      if (request.method === "GET" && url.pathname === "/") {
        const identity = await githubIdentityPrincipal(request, env);
        // The visibility choice is shown only on the invitation link
        // (`/?visibility=confidential`), so the public form never mentions it.
        const invitation = url.searchParams.get("visibility") === "confidential"
          ? { visibility: "confidential" } : {};
        return html(intakeForm(env, invitation, [], { automaticRecovery: Boolean(identity) }));
      }
      if (request.method === "GET" && url.pathname === "/dashboard/login") {
        return (
          (await intakeThrottle(env, request)) ??
          (await beginDashboardLogin(request, env))
        );
      }
      if (request.method === "GET" && url.pathname === "/dashboard") {
        const principal = await dashboardPrincipal(request, env);
        if (!principal) {
          return new Response(null, {
            status: 303,
            headers: { ...SECURITY_HEADERS, location: "/dashboard/login" },
          });
        }
        const report = await operationalDashboard(env);
        if (report.kind === "missing") {
          return html(errorPage(env, "The operational report is not ready", []), 503);
        }
        if (report.kind === "invalid") {
          return html(errorPage(env, "The operational report needs repair", []), 503);
        }
        if (report.kind === "unavailable") {
          return html(errorPage(env, "The operational report is temporarily unavailable", []), 503);
        }
        return html(dashboardHtml(report.value, principal));
      }
      if (request.method === "GET" && url.pathname === "/dashboard/corrections/new") {
        const principal = await dashboardPrincipal(request, env);
        if (!principal) {
          return new Response(null, {
            status: 303,
            headers: { ...SECURITY_HEADERS, location: "/dashboard/login" },
          });
        }
        return html(registryCorrectionForm(env));
      }
      if (request.method === "GET" && url.pathname === "/api/dashboard") {
        if (!madeByThisSite(request)) {
          return json({ error: "that request did not come from this site" }, 403);
        }
        const principal = await dashboardPrincipal(request, env);
        if (!principal) return json({ error: "authentication required" }, 401);
        const report = await operationalDashboard(env);
        if (report.kind === "missing") return json({ error: "operational report is not ready" }, 503);
        if (report.kind === "invalid") return json({ error: "operational report needs repair" }, 503);
        if (report.kind === "unavailable") {
          return json({ error: "operational report is temporarily unavailable" }, 503);
        }
        return json(report.value);
      }
      if (request.method === "POST" && url.pathname === "/api/submit") {
        return (
          (await intakeThrottle(env, request, { machine: true })) ??
          (await beginSubmission(request, env, { machine: true }))
        );
      }
      if (request.method === "POST" && url.pathname === "/api/verify") {
        return (
          (await intakeThrottle(env, request, { machine: true })) ??
          (await verifySubmission(request, env))
        );
      }
      if (request.method === "POST" && url.pathname === "/api/submissions") {
        return automaticSubmissions(request, env);
      }
      if (request.method === "POST" && url.pathname === "/submit") {
        // Guarded as well as bound. The cookie stops a sign-in being finished
        // elsewhere, but not an intake being *started* in somebody's browser by
        // a page they were visiting: that browser would then hold the right
        // cookie for a submission the attacker composed. Agents use
        // `/api/submit`, and llms.txt tells them not to drive this one.
        if (!madeByThisSite(request)) {
          return html(
            errorPage(env, "That submission did not come from this site", [
              "Start again from Palomar's own submission form.",
            ]),
            403,
          );
        }
        return (
          (await intakeThrottle(env, request)) ?? (await beginSubmission(request, env))
        );
      }
      if (request.method === "GET" && url.pathname === "/submissions") {
        if (!madeByThisSite(request)) {
          return html(errorPage(env, "Submission recovery did not begin here", [
            "Open Palomar directly and choose ‘Find my submissions in progress’.",
          ]), 403);
        }
        return (
          (await intakeThrottle(env, request)) ?? (await beginRecovery(request, env))
        );
      }
      if (request.method === "POST" && url.pathname === "/submissions/open") {
        return (
          (await intakeThrottle(env, request)) ??
          (await openAutomaticSubmission(request, env))
        );
      }
      if (request.method === "POST" && url.pathname === "/submission-choice") {
        return completeSubmissionChoice(request, env);
      }
      if (request.method === "GET" && url.pathname === "/oauth/callback") {
        if ((url.searchParams.get("state") ?? "").startsWith("dashboard_")) {
          return (
            (await intakeThrottle(env, request)) ??
            (await completeDashboardLogin(request, env))
          );
        }
        return (
          (await intakeThrottle(env, request)) ??
          (await completeSubmission(request, env))
        );
      }
      if (request.method === "GET" && url.pathname === "/s") {
        // The token is in the fragment, which browsers never send. The page
        // presents its own token on every private request, so another status
        // tab cannot replace the credential it uses.
        return html(statusPage(env));
      }
      if (request.method === "POST" && url.pathname === "/session") {
        // The same fault as /submit, and the same answer. A JSON body makes
        // `formData()` throw, and the throw used to be answered with the 500
        // page that blames Palomar and invites a retry that cannot work. This
        // legacy endpoint accepts a form; a body it cannot read came from
        // something that guessed,
        // and 400 with a reason is what stops it guessing again.
        //
        // This is also what hands out the ambient credential, so a cross-site
        // post to it fixes a session in somebody's browser. A client that is
        // not a browser has no reason to be here: it can present the token as
        // a header on each call and never hold a cookie at all.
        if (!madeByThisSite(request)) {
          return json({
            error: "that request did not come from this site",
            detail:
              "Present the access token as `Authorization: Bearer <token>` " +
              "rather than exchanging it for a cookie.",
          }, 403);
        }
        let token;
        try {
          token = (await request.formData()).get("token");
        } catch {
          return json({ error: "post token=<access token> as a form, not as JSON" }, 400);
        }
        const entry = await loadByToken(env, String(token ?? ""));
        if (!entry) return json({ error: "not found" }, 404);
        return json({ ok: true }, 200, sessionCookie(String(token)));
      }
      if (request.method === "POST" && url.pathname === "/withdraw") {
        const entry = await caller(env, request, { mutating: true });
        if (entry instanceof Response) return entry;
        if (entry.record.visibility === "confidential") {
          return withdrawConfidentialSubmission(env, entry);
        }
        if (CLOSED.has(entry.record.status)) {
          return json({ error: `already ${entry.record.status}` }, 409);
        }
        // Verifying records are the ones expected to hold admission capacity.
        // A later state can temporarily retain a stale slot after a failed
        // release, but scheduled reconciliation owns that repair; withdrawal
        // must remain available despite unrelated capacity-index damage.
        if (entry.record.status === "verifying") {
          try {
            await assertInflightContract(env);
          } catch (error) {
            if (!(error instanceof StateContractError)) throw error;
            reportDurableContract(error);
            return json({ error: "submission decisions are temporarily unavailable" }, 503);
          }
        }
        // The decision and the scrub are the same write. Two writes would
        // leave a window in which a crash kept everything the submitter asked
        // to be rid of, in a record nothing will ever visit again.
        const next = withdrawnRecord(entry.record, {
          at: recordedAt(),
          note: "Withdrawn by the submitter",
        });
        await writeState(env, statePath(next.id, "state.json"), next,
                         `Withdraw ${next.id}`, entry.sha);
        if (entry.record.status === "verifying") await release(env, next.id);
        return json({ ok: true });
      }
      if (request.method === "GET" && url.pathname === "/certificate-keys.json") {
        return json(certificateKeys);
      }
      if (request.method === "GET" && url.pathname === "/confidential-status.js") {
        return new Response(CONFIDENTIAL_STATUS_SCRIPT, {
          headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" },
        });
      }
      if (request.method === "GET" && url.pathname.startsWith("/api/cert/")) {
        // Public, and never cached: `withdrawn` must be seen at once.
        const status = await certificateStatus(env, url.pathname.slice("/api/cert/".length));
        return json({ status });
      }
      if (request.method === "GET" && url.pathname === "/api/certificates") {
        const entry = await caller(env, request, { mutating: true });
        if (entry instanceof Response) return entry;
        if (entry.record.visibility !== "confidential") {
          return json({ error: "only a confidential submission has certificates" }, 409);
        }
        await promoteHeld(env, entry.record.id, SUBMIT_ORIGIN, { record: entry.record });
        const pair = await certificatePair(env, entry.record.id);
        if (!pair) return json({ error: "certificates are made once the submission is held" }, 409);
        return json(pair);
      }
      if (request.method === "POST" && url.pathname === "/api/submit-publicly") {
        const entry = await caller(env, request, { mutating: true });
        if (entry instanceof Response) return entry;
        return submitPublicly(env, entry, url);
      }
      if (request.method === "GET" && url.pathname === "/api/review") {
        // The submitter sees the outcome and useful prose, but not the internal
        // three-way outcome, scores, check records, or finding severities.
        const entry = await caller(env, request);
        if (entry instanceof Response) return entry;
        const review = await readState(env, statePath(entry.record.id, "review.json"));
        if (!review.value) return json({ error: "no review yet" }, 404);
        if (!isCurrentReview(review.value, entry.record.id)) return obsoleteReview();
        // The digest goes out with the bytes it names, so consent can be given
        // for a review somebody actually read rather than for whatever was
        // current at the instant they clicked.
        //
        // A review whose digest the record does not carry yet is not ready to
        // be handed over. The reviewer writes the review and the digest in
        // separate steps, so there is a window where one exists without the
        // other, and answering with a null digest would leave the page holding
        // a review it can never register: it stops asking once it has been
        // shown one. Answering `no review yet` keeps it asking, which is what
        // the window needs.
        const reviewed = entry.record.review_sha256;
        if (!reviewed) return json({ error: "no review yet" }, 404);
        return json({ ...submitterReview(review.value), review_sha256: reviewed });
      }
      if (request.method === "POST" && url.pathname === "/register") {
        const entry = await caller(env, request, { mutating: true });
        if (entry instanceof Response) return entry;
        if (CLOSED.has(entry.record.status)) {
          return json({ error: `already ${entry.record.status}` }, 409);
        }
        if (entry.record.status === "registration-paused") {
          return json({ error: "registration is paused for operator attention" }, 409);
        }
        // A confidential submission is never registered: it is held, and it
        // becomes public only as a new public submission of the same commit.
        if (entry.record.visibility === "confidential") {
          return json({ error: "a confidential submission is held, not registered" }, 409);
        }
        if (isTechnicalTest(entry.record)) {
          return json({
            error: "registration would be allowed if this were not a test submission",
          }, 409);
        }
        // Consent is only meaningful once the submitter can see what they
        // would be registering.
        if (entry.record.status !== "review-ready") {
          return json({ error: "there is no review to register yet" }, 409);
        }
        const review = await readState(env, statePath(entry.record.id, "review.json"));
        if (!isCurrentReview(review.value, entry.record.id)) return obsoleteReview();
        if (review.value.outcome !== "neutral") {
          return json({ error: "a review that identified blocking problems cannot be registered" }, 409);
        }
        // Consent is to the review the submitter has in front of them. The
        // reviewer refuses to register anything whose digest differs, so a
        // revised review requires fresh consent rather than inheriting this.
        const reviewed = entry.record.review_sha256;
        if (!reviewed) return json({ error: "there is no review to register yet" }, 409);

        // Consent is to bytes, not to a moment. The digest went out with the
        // review the submitter has in front of them and comes back with the
        // click, and if the reviewer replaced the review in between the two do
        // not match. Without this, a redelivery landing between reading and
        // clicking recorded consent for a review nobody had read, and the
        // review's comments go into a registered record: somebody could make
        // criticism of their own work public without ever having seen it.
        //
        // The reviewer already refuses to register anything whose digest
        // differs from the one consented to. That check and this one are the
        // same identity seen from both ends: this one is what makes the digest
        // it compares against mean what it says.
        const asked = String((await request.json().catch(() => ({})))?.review_sha256 ?? "");
        if (!asked) {
          // Says what to do rather than what went wrong. Nothing has been
          // replaced here; the caller simply did not say which review it meant.
          return json({
            error: "say which review this registers: post the review_sha256 " +
              "that GET /api/review returned",
          }, 409);
        }
        if (asked !== reviewed) {
          return json({
            error: "that review has been replaced; read the new one before registering",
          }, 409);
        }
        if (entry.record.registration_consent === true) return json({ ok: true });
        const next = {
          ...entry.record,
          registration_consent: true,
          registration_consent_review_sha256: reviewed,
          registration_consent_at: recordedAt(),
          events: [...entry.record.events,
                   { at: recordedAt(), status: entry.record.status,
                     note: "The submitter asked for this result to be registered" }],
        };
        await writeState(env, statePath(next.id, "state.json"), next,
                         `Registration consent for ${next.id}`, entry.sha);
        // The submitter has just decided; do not make them wait on a cron.
        await dispatchRegistrar(env).catch(() => false);
        return json({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/api/repair") {
        const entry = await caller(env, request, { mutating: true });
        if (entry instanceof Response) return entry;
        if (isTechnicalTest(entry.record)) {
          return json({ error: "a test submission does not open repair pull requests" }, 409);
        }
        // A repair is a pull request on the repository, which is public.
        if (entry.record.visibility === "confidential") {
          return json({ error: "a confidential submission does not open repair pull requests" }, 409);
        }
        const body = await request.json().catch(() => null);
        const profileVersion = [1, 2, 3].includes(body?.profile_version)
          ? body.profile_version : 1;
        let edits;
        try {
          edits = normalizedQueuedRepairEdits(body?.edits, profileVersion, REPAIR_TAXONOMIES);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
        const failureDigest = typeof body?.failure_digest === "string"
          ? body.failure_digest : "";
        if (!/^[0-9a-f]{64}$/.test(failureDigest)) {
          return json({ error: "failure_digest must identify the current failure report" }, 400);
        }
        if (!entry.record.failure || await digest(JSON.stringify(entry.record.failure)) !== failureDigest) {
          return json({ error: "the failure report changed; reload before requesting a repair" }, 409);
        }
        const id = entry.record.id;
        const recordPath = statePath(id, "state.json");
        const repairPath = statePath(id, "repair.json");
        const requestedAt = recordedAt();
        const revision = (await digest(JSON.stringify({ id, failureDigest, edits }))).slice(0, 16);
        let result;
        try {
          result = await transactState(
            env,
            [recordPath, repairPath, REPAIR_INDEX_PATH],
            (files) => {
            const current = files[recordPath]?.value;
            if (!current || current.status !== "changes-required") {
              return { changes: [], message: "", result: { error: "this submission no longer accepts a repair request", status: 409 } };
            }
            // WebCrypto is asynchronous, so the digest was checked immediately
            // before this transaction and the record's immutable terminal
            // status/failure object is rechecked below by exact serialization.
            if (JSON.stringify(current.failure) !== JSON.stringify(entry.record.failure)) {
              return { changes: [], message: "", result: { error: "the failure report changed; reload before requesting a repair", status: 409 } };
            }
            if (current.failure?.profile_version !== profileVersion) {
              return { changes: [], message: "", result: { error: "this failure uses a metadata profile Palomar cannot repair automatically", status: 409 } };
            }
            const diagnostics = current.failure?.diagnostics ?? [];
            const allowed = new Set(
              diagnostics
                .filter((item) => item?.repairable === true)
                .map((item) => item.field),
            );
            if (edits.some((edit) => !allowed.has(edit.field))) {
              return { changes: [], message: "", result: { error: "one of these fields is not repairable for the current failure", status: 409 } };
            }
            const completeGuidedFailure = diagnostics.length > 0 && diagnostics.every((item) =>
              item?.owner === "submitter" && item?.repairable === true && allowed.has(item.field));
            if (profileVersion >= 2 && (
              !completeGuidedFailure || edits.length !== allowed.size
            )) {
              return { changes: [], message: "", result: { error: "complete every field in the guided metadata repair", status: 409 } };
            }
            if (files[repairPath]?.sha !== null || current.repair) {
              return { changes: [], message: "", result: { error: "a repair request already exists for this submission", status: 409 } };
            }
            const queueEntry = files[REPAIR_INDEX_PATH];
            const open = repairOpen(queueEntry?.value);
            const repair = {
              schema_version: profileVersion,
              submission_id: id,
              revision,
              status: "queued",
              requested_at: requestedAt,
              source: {
                repository: current.repository,
                commit: current.commit,
                formalization_path: formalizationPath(current),
              },
              failure_digest: failureDigest,
              edits,
            };
            const next = {
              ...current,
              repair: { revision, status: "queued" },
              events: [...current.events, {
                at: requestedAt,
                status: current.status,
                note: "The submitter asked Palomar to prepare a formalization.yaml pull request",
              }],
            };
            return {
              changes: [
                { path: recordPath, value: next },
                { path: repairPath, value: repair },
                { path: REPAIR_INDEX_PATH, value: { ...queueEntry.value, open: [...open, id] } },
              ],
              message: `Queue metadata repair for ${id}`,
              result: { ok: true, revision },
            };
            },
          );
        } catch (error) {
          if (!isDurableContractError(error)) throw error;
          reportDurableContract(error);
          return json({
            error: "metadata repair is temporarily unavailable; your values were not queued, so keep them and try again",
          }, 503);
        }
        if (result.error) return json({ error: result.error }, result.status);
        await dispatchRepairer(env).catch(() => false);
        return json(result, 202);
      }
      if (request.method === "GET" && url.pathname === "/api/submission") {
        // A GET, but `refresh` writes records, releases capacity, spends the
        // shared GitHub budget and dispatches reviewer work, so it is guarded
        // like the rest. A same-site sibling could cause it with the session
        // cookie attached even though it could never read the answer, and not
        // depending on the render CSP for that is the point of this change.
        const entry = await caller(env, request, { mutating: true });
        if (entry instanceof Response) return entry;
        let record;
        try {
          record = await refresh(env, entry);
        } catch (error) {
          if (!isDurableContractError(error)) throw error;
          reportDurableContract(error);
          return json({ error: "submission status is temporarily unavailable" }, 503);
        }
        const confidential = record.visibility === "confidential";
        // The author's own polling is what normally holds a passed review.
        let lifecycle = null;
        // The reviewer keeps a confidential record's failure prose and error
        // strings in R2, not State; only this token holder sees them.
        let text = { failure: null, errors: null };
        if (confidential) {
          text = await confidentialText(env, record).catch((error) => {
            console.error("confidential-text", record.id, String(error?.message ?? error));
            return text;
          });
          try {
            lifecycle = await promoteHeld(env, record.id, SUBMIT_ORIGIN, { record });
          } catch (error) {
            console.error("confidential-hold", record.id, String(error?.message ?? error));
            lifecycle = (await readLifecycle(env, record.id))?.value ?? null;
          }
        }
        const failureDigest = record.failure
          ? await digest(JSON.stringify(record.failure))
          : null;
        const repairEntry = record.repair
          ? await readState(env, statePath(record.id, "repair.json"))
          : null;
        return json({
          id: record.id,
          status: record.status,
          repository: record.repository,
          commit: record.commit,
          // Shown so a submitter can see what was actually asked for. The
          // layout fields are partly filled in by a script reading the
          // repository, and something filled in for you is worth confirming.
          requested_paths: Object.fromEntries(
            Object.entries(record.requested_paths ?? {}).filter(([, value]) => value),
          ),
          created_at: record.created_at,
          ...(confidential
            ? {
                visibility: "confidential",
                // Missing reads as withdrawn, as everywhere else.
                confidential: {
                  state: lifecycle?.state ?? "withdrawn",
                  held_at: lifecycle?.held_at ?? null,
                },
              }
            : {}),
          preflight_run: submitterRun(record.preflight_run, confidential),
          run: submitterRun(record.run, confidential),
          failure: publicFailure(text.failure ? { ...record, failure: text.failure } : record),
          renderability_error: typeof record.renderability_error === "string"
            ? record.renderability_error.slice(0, 500)
            : typeof text.errors?.renderability_error === "string"
              ? text.errors.renderability_error.slice(0, 500)
              : null,
          ...(text.errors
            ? {
                confidential_errors: Object.fromEntries(
                  ["review_error", "registration_error", "renderability_error", "registration_failure_detail"]
                    .filter((name) => typeof text.errors[name] === "string")
                    .map((name) => [name, text.errors[name].slice(0, 2000)]),
                ),
              }
            : {}),
          failure_digest: failureDigest,
          repair: record.repair
            ? submitterRepair(repairEntry?.value) ?? {
                revision: record.repair.revision,
                status: "failed",
                explanation: (
                  "Palomar could not retrieve the repair request. Update formalization.yaml " +
                  "manually, or ask in the #Palomar channel on the Lean Zulip (https://leanprover.zulipchat.com/#narrow/channel/621638-Palomar) for an " +
                  "operator to inspect this submission."
                ),
              }
            : null,
          review_started_at: record.review_started_at ?? null,
          review_service_issue: reviewServiceIssue(record),
          // How long one review runs once it has started, not the wait for it.
          typical_review_seconds: await typicalReviewSeconds(env),
          // While this submission waits for review: how many are waiting, how
          // many are ahead of it, and how long recent ones waited to start.
          review_queue: await reviewQueue(env, record),
          registration_consent: record.registration_consent === true,
          mathlib_cache_available:
            typeof record.mathlib_cache_available === "boolean"
              ? record.mathlib_cache_available
              : null,
          test_submission: isTechnicalTest(record),
          registry_correction: Boolean(record.registry_correction),
          // This lets a page that becomes visible again notice that the review
          // it rendered has been replaced before offering consent for it.
          review_sha256:
            record.status === "review-ready" ? record.review_sha256 ?? null : null,
          // A registered page may label only the exact review whose bytes the
          // submitter consented to as part of the public record. A later State
          // rewrite must fail closed in presentation rather than inheriting
          // that statement.
          registration_consent_review_sha256:
            record.status === "registered"
              ? record.registration_consent_review_sha256 ?? null
              : null,
          registered_url: record.registered_url ?? null,
          events: record.events,
        });
      }
      return html(errorPage(env, "No such page", []), 404);
    } catch (error) {
      // Never show a submitter the provider's vocabulary. They cannot act on
      // "GitHub 409", and it reads as their fault when it is ours.
      console.error("unhandled", url.pathname, String(error?.stack ?? error));
      return html(
        errorPage(env, "Palomar could not complete that just now", [
          "Try again in a moment. If you were making a decision, check its current status first.",
        ]),
        500,
      );
    }
  },
};
