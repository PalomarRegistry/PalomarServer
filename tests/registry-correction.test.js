import assert from "node:assert/strict";
import test from "node:test";

import {
  correctableMetadata,
  normalizeRegistryCorrection,
  registryCorrectionDelta,
} from "../public/registry-correction.js";

const baseline = {
  id: "PALOMAR-2026-08-31-000001",
  version: 2,
  title: "Old title",
  abstract: "A result.",
  authors: [{ name: "Ada" }],
  classification: { arxiv: ["math.LO"], msc2020: ["03B35"] },
  provenance: {
    responsible_maintainers: [{ name: "Ada", github: "ada" }],
    mathematical_sources: [{
      title: "A source",
      authors: [{ name: "Emmy" }],
      contributors: [{ name: "Grace", role: "editor" }],
      relationship: "formalizes",
    }],
    related_formalizations: [],
  },
};

function correction(metadata = correctableMetadata(baseline)) {
  return {
    schema_version: 1,
    based_on: { id: baseline.id, version: baseline.version },
    explanation: "Correct a transcription error in the public title.",
    metadata,
  };
}

test("a registry correction derives its changed fields from the exact baseline", () => {
  const metadata = correctableMetadata(baseline);
  metadata.title = "Correct title";
  const result = registryCorrectionDelta(correction(metadata), baseline);
  assert.deepEqual(result.changed_fields, ["title"]);
  assert.deepEqual(result.edits, [{ field: "title", value: "Correct title" }]);
  assert.equal(result.kind, "palomar-maintainer");
});

test("a registry correction may retain an empty mathematical-source list", () => {
  const metadata = correctableMetadata(baseline);
  metadata.provenance.mathematical_sources = [];
  const normalized = normalizeRegistryCorrection(correction(metadata));
  assert.deepEqual(normalized.metadata.provenance.mathematical_sources, []);
});

test("a correction preserves non-author source credits without widening its delta", () => {
  const metadata = correctableMetadata(baseline);
  metadata.authors = [{ name: "Ada Lovelace" }];
  const result = registryCorrectionDelta(correction(metadata), baseline);
  assert.deepEqual(result.changed_fields, ["authors"]);
  assert.deepEqual(
    result.metadata.provenance.mathematical_sources[0].contributors,
    [{ name: "Grace", role: "editor" }],
  );
});

test("source contributor credits require an exact name and role", () => {
  for (const contributors of [
    [{ name: "Grace" }],
    [{ name: "Grace", role: "" }],
    [{ name: "Grace", role: "editor", extra: "no" }],
  ]) {
    const value = correction();
    value.metadata.provenance.mathematical_sources[0].contributors = contributors;
    assert.throws(() => normalizeRegistryCorrection(value), /contributors/);
  }
});

test("a no-op or stale correction fails closed", () => {
  assert.throws(() => registryCorrectionDelta(correction(), baseline), /does not change/);
  const stale = correction();
  stale.metadata.title = "Correct title";
  stale.based_on.version = 1;
  assert.throws(() => registryCorrectionDelta(stale, baseline), /identity disagrees/);
});

test("the correction contract rejects fields outside the public metadata allowlist", () => {
  const value = correction();
  value.metadata.repository = "other/repository";
  assert.throws(() => normalizeRegistryCorrection(value), /unsupported fields/);
});

test("a correction accepts every classification count a registered entry can carry", () => {
  const classified = {
    ...baseline,
    classification: { arxiv: ["cs.CC", "math.CO", "cs.LO"], msc2020: [] },
  };
  const metadata = correctableMetadata(classified);
  assert.deepEqual(metadata.classification, classified.classification);
  metadata.title = "Correct title";
  const result = registryCorrectionDelta(correction(metadata), classified);
  assert.deepEqual(result.changed_fields, ["title"]);
  assert.deepEqual(result.metadata.classification.arxiv, ["cs.CC", "math.CO", "cs.LO"]);
});

test("a correction still bounds its classification counts", () => {
  for (const [arxiv, msc2020] of [
    [[], ["03B35"]],
    [Array.from({ length: 9 }, (_, index) => `cs.X${index}`), ["03B35"]],
    [["math.LO"], Array.from({ length: 9 }, (_, index) => `03B${10 + index}`)],
  ]) {
    const value = correction();
    value.metadata.classification = { arxiv, msc2020 };
    assert.throws(() => normalizeRegistryCorrection(value), /must contain between/);
  }
});
