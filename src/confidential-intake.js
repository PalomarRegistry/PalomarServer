/**
 * Who may start a confidential submission (contract v3.1, C1).
 *
 * `CONFIDENTIAL_INTAKE` is the single switch: `off` admits nobody, `test`
 * admits Technical Maintainers, `invited` adds the GitHub user ids in the
 * Worker secret `CONFIDENTIAL_INVITES`. Anything else, including absence,
 * reads as `off`. Public intake is unaffected by every value.
 *
 * The invite list is a secret rather than a checked-in file because a public
 * list would hint at who has an article under confidential review. It is
 * comma-separated numeric GitHub user ids; anything malformed invites nobody.
 */
import { certificateKeyConfigured } from "./certificates.js";
import { confidentialStoreConfigured } from "./confidential-store.js";
import { isTechnicalMaintainer } from "./technical-maintainers.js";

const MODES = new Set(["off", "test", "invited"]);

/** The invited ids in `CONFIDENTIAL_INVITES`; empty unless every entry is a positive id. */
export function invitedIds(env) {
  const raw = String(env.CONFIDENTIAL_INVITES ?? "").trim();
  if (!raw) return new Set();
  const parts = raw.split(",").map((part) => part.trim());
  if (!parts.every((part) => /^[1-9][0-9]{0,15}$/.test(part))) return new Set();
  const ids = parts.map(Number);
  return ids.every(Number.isSafeInteger) ? new Set(ids) : new Set();
}

export function confidentialIntakeMode(env) {
  const mode = String(env.CONFIDENTIAL_INTAKE ?? "off");
  return MODES.has(mode) ? mode : "off";
}

/** Is this deployment configured to run confidential submissions privately? */
export function confidentialRunsConfigured(env) {
  return typeof env.CONFIDENTIAL_RUNS_REPO === "string" &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.CONFIDENTIAL_RUNS_REPO) &&
    typeof env.CONFIDENTIAL_VERIFY_WORKFLOW === "string" &&
    /^[A-Za-z0-9_.-]+\.ya?ml$/.test(env.CONFIDENTIAL_VERIFY_WORKFLOW);
}

/** Could anyone at all start a confidential submission on this deployment? */
export function confidentialIntakeOpen(env) {
  return confidentialIntakeMode(env) !== "off" && confidentialRunsConfigured(env) &&
    confidentialStoreConfigured(env) && certificateKeyConfigured(env);
}

/** May this numeric GitHub principal start a confidential submission now? */
export function confidentialIntakeAllowed(env, principal) {
  if (!confidentialIntakeOpen(env) || !Number.isSafeInteger(principal?.id)) return false;
  if (isTechnicalMaintainer(principal)) return true;
  return confidentialIntakeMode(env) === "invited" && invitedIds(env).has(principal.id);
}

// One refusal for every reason, so the answer says nothing about which one
// applied: switch, invitation, route or deployment.
export const CONFIDENTIAL_REFUSAL = {
  title: "Confidential submission is not available",
  detail: [
    "Confidential submission is open only to invited authors.",
  ],
};
