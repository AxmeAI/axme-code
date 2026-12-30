import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  getFullContextSections,
  getFullContext,
  getCloseContext,
  buildDecisionsCatalogString,
  buildMemoriesCatalogString,
} from "../src/tools/context.js";

const TEST_ROOT = "/tmp/axme-context-test";
const PROJECT = join(TEST_ROOT, "project");
const WORKSPACE = TEST_ROOT;
const UNINIT_PATH = "/tmp/axme-context-uninit-test";

function setupTestProject() {
  rmSync(TEST_ROOT, { recursive: true, force: true });
  const axme = join(PROJECT, ".axme-code");
  mkdirSync(join(axme, "oracle"), { recursive: true });
  mkdirSync(join(axme, "decisions"), { recursive: true });
  mkdirSync(join(axme, "memory", "feedback"), { recursive: true });
  mkdirSync(join(axme, "memory", "patterns"), { recursive: true });
  mkdirSync(join(axme, "safety"), { recursive: true });
  mkdirSync(join(axme, "sessions"), { recursive: true });

  writeFileSync(join(axme, "oracle", "stack.md"), "# Stack\nNode.js 20, TypeScript");
  writeFileSync(join(axme, "oracle", "structure.md"), "# Structure\nsrc/ test/");
  writeFileSync(join(axme, "oracle", "patterns.md"), "# Patterns\nESM modules");
  writeFileSync(join(axme, "oracle", "glossary.md"), "# Glossary\nMCP = Model Context Protocol");
  writeFileSync(join(axme, "config.yaml"), "model: claude-sonnet-4-6\npresets:\n  - essential-safety\n");
  writeFileSync(join(axme, "safety", "rules.yaml"), `git:\n  protectedBranches: [main]\n  allowDirectPushToMain: false\n  allowForcePush: false\nbash:\n  deniedPrefixes:\n    - "rm -rf /"\n  allowedPrefixes: []\nfilesystem:\n  deniedPaths: []\n  readOnlyPaths: []\n`);
  writeFileSync(join(axme, "decisions", "index.md"), "# Decisions\n");
  writeFileSync(join(axme, "decisions", "D-001-test-decision.md"), `---\nid: D-001\nslug: test-decision\ntitle: Test decision\nenforce: required\nstatus: active\ndate: "2026-04-01"\nsource: manual\n---\nTest decision body.\n`);
}

beforeEach(() => {
  setupTestProject();
  rmSync(UNINIT_PATH, { recursive: true, force: true });
  mkdirSync(UNINIT_PATH, { recursive: true });
});

afterEach(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true });
  rmSync(UNINIT_PATH, { recursive: true, force: true });
});

describe("getFullContextSections", () => {
  it("returns non-empty array", () => {
    const sections = getFullContextSections(PROJECT);
    assert.ok(Array.isArray(sections));
    assert.ok(sections.length > 0);
  });

  it("first section contains AXME Storage Root", () => {
    const sections = getFullContextSections(PROJECT);
    assert.ok(sections[0].includes("AXME Storage Root"));
  });

  it("includes Load Full Knowledge Base instruction", () => {
    const sections = getFullContextSections(PROJECT);
    const joined = sections.join("\n");
    assert.ok(joined.includes("Load Full Knowledge Base"));
  });

  it("includes safety rules in output", () => {
    const sections = getFullContextSections(PROJECT);
    const joined = sections.join("\n");
    assert.ok(joined.includes("Safety Rules") || joined.includes("Protected branches"));
  });
});

describe("getFullContext", () => {
  it("returns joined string", () => {
    const ctx = getFullContext(PROJECT);
    assert.ok(typeof ctx === "string");
    assert.ok(ctx.length > 0);
    assert.ok(ctx.includes("AXME Storage Root"));
  });
});

describe("getCloseContext", () => {
  it("returns string with Existing sections", () => {
    const ctx = getCloseContext(PROJECT);
    assert.ok(typeof ctx === "string");
    assert.ok(ctx.includes("Existing"));
  });
});

describe("uninitialized project", () => {
  it("returns message with not initialized", () => {
    const sections = getFullContextSections(UNINIT_PATH);
    const joined = sections.join("\n");
    assert.ok(joined.toLowerCase().includes("not initialized"));
  });
});

describe("search-mode catalog rendering", () => {
  function setupSearchMode() {
    setupTestProject();
    const axme = join(PROJECT, ".axme-code");
    // Switch project to search mode + add a memory so both tools have data.
    writeFileSync(join(axme, "config.yaml"),
      "model: claude-sonnet-4-6\npresets:\n  - essential-safety\ncontext:\n  mode: search\n");
    writeFileSync(join(axme, "memory", "feedback", "test-memo.md"),
      `---\nslug: test-memo\ntype: feedback\ntitle: Test memo\nsource: manual\ndate: "2026-04-01"\nkeywords: [test]\n---\n\n# Test memo\n\nA short description that should appear in the catalog row.\n\n## Details\n\nLong body that must NOT appear in the catalog string.\n`);
  }

  it("buildDecisionsCatalogString renders id + title + short description, no body", () => {
    setupSearchMode();
    const out = buildDecisionsCatalogString(PROJECT);
    assert.ok(out.includes("Decisions Catalog (search mode)"));
    assert.ok(out.includes("D-001"));
    assert.ok(out.includes("Test decision"));
    assert.ok(out.includes("axme_get_decision"));
    // Decision body line is short here ("Test decision body.") so we just assert
    // the id+title shape is present and the announcement says bodies are not loaded.
    assert.ok(out.includes("Bodies NOT loaded"));
  });

  it("buildDecisionsCatalogString reports empty when no decisions", () => {
    setupTestProject();
    rmSync(join(PROJECT, ".axme-code", "decisions", "D-001-test-decision.md"));
    writeFileSync(join(PROJECT, ".axme-code", "decisions", "index.md"), "# Decisions\n");
    const out = buildDecisionsCatalogString(PROJECT);
    assert.ok(out.includes("No decisions recorded."));
  });

  it("buildMemoriesCatalogString renders slug + title + description, no body", () => {
    setupSearchMode();
    const out = buildMemoriesCatalogString(PROJECT);
    assert.ok(out.includes("Memories Catalog (search mode)"));
    assert.ok(out.includes("test-memo"));
    assert.ok(out.includes("Test memo"));
    assert.ok(out.includes("axme_get_memory"));
    // Body content must be excluded — only description appears
    assert.ok(!out.includes("Long body that must NOT appear"));
  });

  it("buildMemoriesCatalogString reports empty when no memories", () => {
    setupTestProject();
    const out = buildMemoriesCatalogString(PROJECT);
    assert.ok(out.includes("No memories recorded."));
  });

  it("getFullContextSections in search mode emits Active KB usage block with triggers", () => {
    setupSearchMode();
    const sections = getFullContextSections(PROJECT);
    const joined = sections.join("\n");
    assert.ok(joined.includes("Search mode active"));
    assert.ok(joined.includes("Active KB usage"));
    // Concrete trigger predicates we promised to surface
    assert.ok(joined.includes("how did we"));
    assert.ok(joined.includes("axme_search_kb"));
    assert.ok(joined.includes("axme_get_memory"));
    assert.ok(joined.includes("axme_get_decision"));
    // Full-mode load instruction must NOT appear in search mode
    assert.ok(!joined.includes("Load Full Knowledge Base"));
  });

  it("getFullContextSections in full mode does NOT emit search-mode catalog or instructions", () => {
    setupTestProject();
    const sections = getFullContextSections(PROJECT);
    const joined = sections.join("\n");
    assert.ok(joined.includes("Load Full Knowledge Base"));
    assert.ok(!joined.includes("Search mode active"));
    assert.ok(!joined.includes("Active KB usage"));
  });
});

describe("search-mode catalog shape (context.catalog)", () => {
  function setupTitlesCatalog() {
    setupTestProject();
    const axme = join(PROJECT, ".axme-code");
    writeFileSync(join(axme, "config.yaml"),
      "model: claude-sonnet-4-6\npresets:\n  - essential-safety\ncontext:\n  mode: search\n  catalog: titles\n");
    // Decision with a heading-led body so the parser extracts a description.
    writeFileSync(join(axme, "decisions", "D-002-titled-decision.md"),
      `---\nid: D-002\nslug: titled-decision\ntitle: Titled decision\nenforce: advisory\nstatus: active\ndate: "2026-04-02"\nsource: manual\n---\n# Titled decision\n\nTitled decision description.\n\n## Reasoning\n\nReasoning must never reach the catalog.\n`);
    writeFileSync(join(axme, "memory", "patterns", "test-pattern.md"),
      `---\nslug: test-pattern\ntype: pattern\ntitle: Test pattern\nsource: manual\ndate: "2026-04-01"\nkeywords: [test]\n---\n\n# Test pattern\n\nPattern description line.\n\n## Details\n\nPattern body.\n`);
  }

  function lines(text: string): string[] {
    return text.split("\n").map(l => l.trimEnd()).filter(Boolean);
  }

  it("default catalog keeps the short description (unchanged behaviour)", () => {
    setupTitlesCatalog();
    // Builders are called without a mode argument here → default "full".
    const decisions = lines(buildDecisionsCatalogString(PROJECT));
    const memories = lines(buildMemoriesCatalogString(PROJECT));
    assert.ok(decisions.includes("- [advisory] **D-002** — Titled decision — Titled decision description."));
    assert.ok(memories.includes("- [pattern] **test-pattern** — Test pattern — Pattern description line."));
    assert.ok(!memories.join("\n").includes("Pattern body."));
    assert.ok(!decisions.join("\n").includes("Reasoning must never reach"));
  });

  it("titles catalog renders id/slug + title and drops the description", () => {
    setupTitlesCatalog();
    const decisions = lines(buildDecisionsCatalogString(PROJECT, undefined, "titles"));
    const memories = lines(buildMemoriesCatalogString(PROJECT, undefined, "titles"));
    assert.ok(decisions.includes("- [advisory] **D-002** — Titled decision"));
    assert.ok(!decisions.join("\n").includes("Titled decision description."));
    assert.ok(memories.includes("- [pattern] **test-pattern** — Test pattern"));
    assert.ok(!memories.join("\n").includes("Pattern description line."));
  });

  it("axme_context honours context.catalog: titles end to end", () => {
    setupTitlesCatalog();
    const catalogLines = lines(getFullContextSections(PROJECT).join("\n"));
    assert.ok(catalogLines.includes("## Knowledge Base Catalog (search mode)"));
    assert.ok(catalogLines.includes("Catalog shows titles only — use axme_search_kb / axme_get_* for details."));
    assert.ok(catalogLines.includes("- [required] **D-001** — Test decision"));
    assert.ok(catalogLines.includes("- [advisory] **D-002** — Titled decision"));
    assert.ok(catalogLines.includes("- [pattern] **test-pattern** — Test pattern"));
    assert.ok(!catalogLines.join("\n").includes("Titled decision description."));
    assert.ok(!catalogLines.join("\n").includes("Pattern description line."));
    // Instructions must tell the agent descriptions are absent, not promise them.
    assert.ok(catalogLines.join("\n").includes("**titles only**"));
    assert.ok(!catalogLines.join("\n").includes("titles + descriptions only"));
  });

  it("context.catalog without context.mode: search has no effect on full mode", () => {
    setupTestProject();
    const axme = join(PROJECT, ".axme-code");
    writeFileSync(join(axme, "config.yaml"),
      "model: claude-sonnet-4-6\npresets:\n  - essential-safety\ncontext:\n  mode: full\n  catalog: titles\n");
    const joined = getFullContextSections(PROJECT).join("\n");
    assert.ok(joined.includes("Load Full Knowledge Base"));
    assert.ok(!joined.includes("Knowledge Base Catalog"));
  });
});
