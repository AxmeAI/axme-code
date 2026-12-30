import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readConfig, writeConfig } from "../src/storage/config.js";
import {
  EMBED_MODEL_SPECS,
  applyEmbedPrefix,
  loadIndexMeta,
  saveIndexMeta,
  indexMismatch,
  saveEmbeddings,
} from "../src/storage/embeddings.js";

const PROJECT = "/tmp/axme-config-search-test";

beforeEach(() => {
  rmSync(PROJECT, { recursive: true, force: true });
  mkdirSync(join(PROJECT, ".axme-code"), { recursive: true });
});

afterEach(() => {
  rmSync(PROJECT, { recursive: true, force: true });
});

describe("search.model / search.dtype persistence", () => {
  it("defaults to minilm/fp32 when config.yaml predates the keys", () => {
    writeFileSync(join(PROJECT, ".axme-code", "config.yaml"),
      "model: claude-sonnet-4-6\npresets:\n  - essential-safety\ncontext:\n  mode: search\n");
    const cfg = readConfig(PROJECT);
    assert.equal(cfg.searchModel, "minilm");
    assert.equal(cfg.searchDtype, "fp32");
  });

  it("writes and reads the search block", () => {
    const cfg = readConfig(PROJECT);
    writeConfig(PROJECT, { ...cfg, searchModel: "e5-small", searchDtype: "q8" });
    const text = readFileSync(join(PROJECT, ".axme-code", "config.yaml"), "utf-8");
    assert.match(text, /search:\n  model: e5-small\n  dtype: q8\n/);
    const back = readConfig(PROJECT);
    assert.equal(back.searchModel, "e5-small");
    assert.equal(back.searchDtype, "q8");
  });

  it("ignores unknown model/dtype values instead of failing", () => {
    writeFileSync(join(PROJECT, ".axme-code", "config.yaml"),
      "model: claude-sonnet-4-6\npresets: []\nsearch:\n  model: bge-m3\n  dtype: fp16\n");
    const cfg = readConfig(PROJECT);
    assert.equal(cfg.searchModel, "minilm");
    assert.equal(cfg.searchDtype, "fp32");
  });
});

describe("embedder model specs", () => {
  it("MiniLM has no prefixes; e5-small uses query/passage prefixes", () => {
    const mini = EMBED_MODEL_SPECS.minilm;
    assert.equal(mini.id, "Xenova/all-MiniLM-L6-v2");
    assert.equal(applyEmbedPrefix(mini, "hello", "query"), "hello");
    assert.equal(applyEmbedPrefix(mini, "hello", "passage"), "hello");

    const e5 = EMBED_MODEL_SPECS["e5-small"];
    assert.equal(e5.id, "Xenova/multilingual-e5-small");
    assert.equal(applyEmbedPrefix(e5, "hello", "query"), "query: hello");
    assert.equal(applyEmbedPrefix(e5, "hello", "passage"), "passage: hello");
    assert.equal(applyEmbedPrefix(e5, "hello"), "passage: hello", "passage is the default role");
    assert.equal(e5.dimension, mini.dimension, "same dimension keeps the index shape compatible");
  });
});

describe("embeddings index metadata", () => {
  it("round-trips metadata and matches the configured model/dtype", async () => {
    await saveIndexMeta(PROJECT, {
      model: "e5-small",
      dtype: "q8",
      modelId: "Xenova/multilingual-e5-small",
      dimension: 384,
      createdAt: "2026-12-30T00:00:00.000Z",
    });
    const meta = loadIndexMeta(PROJECT);
    assert.equal(meta?.model, "e5-small");
    assert.equal(meta?.dtype, "q8");
    assert.equal(indexMismatch(PROJECT, "e5-small", "q8"), null);
    assert.match(indexMismatch(PROJECT, "e5-small", "fp32") ?? "", /built with search\.model=e5-small, search\.dtype=q8/);
    assert.match(indexMismatch(PROJECT, "minilm", "q8") ?? "", /but config is/);
  });

  it("treats a missing sidecar as a legacy minilm/fp32 index", async () => {
    await saveEmbeddings(PROJECT, [{
      slug: "D-001", type: "decision", title: "T", description: "D", mtime: 0, embedding: [0.1],
    }]);
    assert.equal(indexMismatch(PROJECT, "minilm", "fp32"), null);
    assert.match(indexMismatch(PROJECT, "e5-small", "q8") ?? "", /no model metadata/);
  });

  it("accepts any model/dtype when the index does not exist yet", () => {
    assert.equal(indexMismatch(PROJECT, "e5-small", "q8"), null);
  });
});
