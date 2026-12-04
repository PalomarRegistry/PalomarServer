// The classification bounds reach the browser twice: bundled into
// public/preflight.js with the rest of the policy, and unbundled for the
// repair form, which the status page loads without the bundle. Generating the
// second copy keeps it from becoming a constant someone has to remember to
// change alongside the policy.
import { writeFile } from "node:fs/promises";

import policy from "../browser/preflight-policy.json" with { type: "json" };

const cardinality = Object.entries(policy.formalization.classification_cardinality);
const entries = (index) => cardinality
  .map(([name, bounds]) => `  ["classification.${name}", ${bounds[index]}],`)
  .join("\n");

const module = `// Generated from browser/preflight-policy.json by
// tools/build-classification-limits.js. Run \`npm run build:preflight\`.
export const CLASSIFICATION_MINIMUM = new Map([
${entries(0)}
]);
export const CLASSIFICATION_MAXIMUM = new Map([
${entries(1)}
]);
`;

await writeFile(new URL("../public/classification-limits.js", import.meta.url), module);
