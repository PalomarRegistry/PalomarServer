/**
 * The status page's confidential section (contract v3.1, C6 to C8).
 *
 * Kept out of `public/` so that nothing a submitter can fetch mentions
 * confidential review while intake is closed: the section is added to the
 * status page, and the script is served at `/confidential-status.js`, only
 * while `confidentialIntakeOpen(env)`. The script reads the same
 * `/api/submission` answer as `status.js`, which announces each one with a
 * `palomar-status` event.
 */

export const CONFIDENTIAL_STATUS_SECTION = `
    <section id="confidential-section" hidden>
      <h2>Confidential submission</h2>
      <p id="confidential-state"></p>
      <div class="decision">
        <button type="button" id="download-certificates" hidden>Download the certificates</button>
        <button type="button" id="submit-publicly" class="secondary" hidden>Submit publicly</button>
        <button type="button" id="confidential-withdraw" class="secondary">Withdraw and delete</button>
      </div>
      <p class="hint">
        The full certificate names this repository and commit, for the journal.
        The anonymous one carries only the Challenge, the toolchain and the
        verdict, for a double-blind referee. Both say where to check that they
        are still valid. To make this result public, make the repository public,
        keep the Palomar Source App installed, and press &ldquo;Submit
        publicly&rdquo;: that starts an ordinary public submission of the same
        commit, verified and reviewed again. Once that public entry is
        registered, withdraw this confidential submission. Withdrawing deletes
        the source and certificates Palomar holds and makes both certificates
        read as withdrawn; review text stays in Palomar&rsquo;s private State
        history.
      </p>
      <p class="hint">
        For help with a confidential submission, post no details in public: say
        in the <a href="https://leanprover.zulipchat.com/#narrow/channel/621638-Palomar">#Palomar
        channel on the Lean Zulip</a> that you need help with one, and a
        maintainer will follow up by Zulip direct message.
      </p>
      <p class="hint" id="confidential-status" role="status"></p>
    </section>
    <script type="module" src="/confidential-status.js"></script>`;

export const CONFIDENTIAL_STATUS_SCRIPT = String.raw`import { submissionRequest } from "/submission-request.js";

const token = location.hash.replace(/^#/, "");
const section = document.getElementById("confidential-section");
const stateText = document.getElementById("confidential-state");
const statusText = document.getElementById("confidential-status");
const certificatesButton = document.getElementById("download-certificates");
const submitPubliclyButton = document.getElementById("submit-publicly");
const withdrawButton = document.getElementById("confidential-withdraw");
const STATES = {
  reviewing: "Being verified and reviewed privately. Certificates are made once the review passes.",
  held: "Held: verified and passed review. Nothing about it is public.",
  withdrawn: "Withdrawn. Palomar is deleting what it holds, and both certificates read as withdrawn.",
};

document.addEventListener("palomar-status", (event) => {
  const data = event.detail ?? {};
  if (data.visibility !== "confidential") {
    section.hidden = true;
    return;
  }
  const state = data.confidential?.state ?? "withdrawn";
  section.hidden = false;
  stateText.textContent = STATES[state] ?? STATES.withdrawn;
  // Error text the reviewer kept out of State, shown only to this token holder.
  for (const message of Object.values(data.confidential_errors ?? {})) {
    stateText.append(document.createElement("br"), String(message));
  }
  certificatesButton.hidden = state !== "held";
  submitPubliclyButton.hidden = state !== "held";
  withdrawButton.hidden = state === "withdrawn";
  // A confidential submission is never registered; its decisions are here.
  const decisions = document.getElementById("decision-section");
  if (decisions) decisions.hidden = true;
});

function download(name, value) {
  const anchor = document.createElement("a");
  anchor.href = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + "\n"], { type: "application/json" }));
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 10000);
}

async function act(path, method, confirmation) {
  if (confirmation && !window.confirm(confirmation)) return null;
  statusText.textContent = "Working…";
  const response = await submissionRequest(token, path, method === "POST" ? { method } : {});
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    statusText.textContent = "That did not work: " + (body.error ?? response.status);
    return null;
  }
  statusText.textContent = "";
  return body;
}

certificatesButton.addEventListener("click", async () => {
  const pair = await act("/api/certificates", "GET");
  if (!pair) return;
  const id = JSON.parse(pair.full.payload).palomar_id;
  download("palomar-certificate-" + id + "-full.json", pair.full);
  download("palomar-certificate-" + id + "-anonymous.json", pair.anonymous);
});

submitPubliclyButton.addEventListener("click", async () => {
  const result = await act(
    "/api/submit-publicly", "POST",
    "This starts an ordinary public submission of the same commit: it is verified and " +
      "reviewed again in public, and can then be registered. Continue?",
  );
  if (!result) return;
  statusText.replaceChildren("The public submission has started. ");
  if (typeof result.status_url === "string" && result.status_url.startsWith("https://")) {
    const anchor = document.createElement("a");
    anchor.href = result.status_url;
    anchor.textContent = "Open its status page (bookmark it)";
    statusText.append(anchor);
  }
});

withdrawButton.addEventListener("click", async () => {
  const result = await act(
    "/withdraw", "POST",
    "Withdrawing deletes the source and certificates Palomar holds for this submission, " +
      "and both certificates will read as withdrawn. It cannot be undone. Withdraw?",
  );
  if (result) location.reload();
});
`;
