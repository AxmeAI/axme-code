import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readConfig, writeConfig } from "../src/storage/config.js";

const PROJECT = "/tmp/axme-config-catalog-test";

beforeEach(() => {
  rmSync(PROJECT, { recursive: true, force: true });
  mkdirSync(join(PROJECT, ".axme-code"), { recursive: true });
});

afterEach(() => {
  rmSync(PROJECT, { recursive: true, force: true });
});

describe("context.catalog persistence", () => {
  it("defaults to 'full' when config.yaml predates the key", () => {
    writeFileSync(join(PROJECT, ".axme-code", "config.yaml"),
      "model: claude-sonnet-4-6\npresets:\n  - essential-safety\ncontext:\n  mode: search\n");
    const cfg = readConfig(PROJECT);
    assert.equal(cfg.contextMode, "search");
    assert.equal(cfg.catalogMode, "full");
  });

  it("writes context.catalog under the context block and reads it back", () => {
    const cfg = readConfig(PROJECT); // no file yet → defaults
    writeConfig(PROJECT, { ...cfg, contextMode: "search", catalogMode: "titles" });
    const text = readFileSync(join(PROJECT, ".axme-code", "config.yaml"), "utf-8");
    assert.match(text, /context:\n  mode: search\n  catalog: titles\n/);
    const back = readConfig(PROJECT);
    assert.equal(back.contextMode, "search");
    assert.equal(back.catalogMode, "titles");
  });

  it("ignores an unknown catalog value instead of failing", () => {
    writeFileSync(join(PROJECT, ".axme-code", "config.yaml"),
      "model: claude-sonnet-4-6\npresets: []\ncontext:\n  mode: search\n  catalog: compact\n");
    assert.equal(readConfig(PROJECT).catalogMode, "full");
  });
});
