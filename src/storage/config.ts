/**
 * Config Storage - persisted user preferences in config.yaml.
 *
 * File: .axme-code/config.yaml
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { atomicWrite, pathExists } from "./engine.js";
import type { ProjectConfig } from "../types.js";
import { AXME_CODE_DIR, DEFAULT_PROJECT_CONFIG, EMBED_DTYPES, EMBED_MODELS } from "../types.js";

const CONFIG_FILE = "config.yaml";

export function writeConfig(projectPath: string, config: ProjectConfig): void {
  atomicWrite(configPath(projectPath), formatConfig(config));
}

export function readConfig(projectPath: string): ProjectConfig {
  const path = configPath(projectPath);
  if (!pathExists(path)) return { ...DEFAULT_PROJECT_CONFIG };
  return parseConfig(readFileSync(path, "utf-8"));
}

export function configExists(projectPath: string): boolean {
  return pathExists(configPath(projectPath));
}

export function configPath(projectPath: string): string {
  return join(projectPath, AXME_CODE_DIR, CONFIG_FILE);
}

function formatConfig(config: ProjectConfig): string {
  return [
    "# AXME Code configuration",
    "",
    "# Default model for agent sessions (architect, engineer, reviewer, tester)",
    `model: ${config.model}`,
    "",
    "# Model for the session auditor (runs at session end to extract memories,",
    "# decisions, safety rules, and handoff from the session transcript)",
    `auditor_model: ${config.auditorModel}`,
    "",
    "# Run reviewer agent after engineer (true/false)",
    `review_enabled: ${config.reviewEnabled}`,
    "",
    "# Applied preset bundles",
    `presets:`,
    ...config.presets.map(p => `  - ${p}`),
    "",
    "# Context-loading mode at session start.",
    "#   full   — every memory and decision body loaded (default; best for KBs <=100 entries)",
    "#   search — only catalog loaded, bodies fetched via axme_get_memory / axme_get_decision /",
    "#            axme_search_kb. Recommended for KBs >100 entries. Requires embeddings runtime,",
    "#            installed by: axme-code config set context.mode search",
    "context:",
    `  mode: ${config.contextMode}`,
    "",
    "# Embedding model for semantic search (axme_search_kb / reindex).",
    "#   minilm   — Xenova/all-MiniLM-L6-v2, English-centric (default)",
    "#   e5-small — Xenova/multilingual-e5-small, multilingual; uses query/passage prefixes",
    "#   dtype    — fp32 (default) | q8 (8-bit quantized, ~4x smaller)",
    "# Switching model or dtype requires a reindex (config set does it when search mode is on).",
    "search:",
    `  model: ${config.searchModel}`,
    `  dtype: ${config.searchDtype}`,
    "",
  ].join("\n");
}

function parseConfig(content: string): ProjectConfig {
  const doc = yaml.load(content) as Record<string, any> | null;
  if (!doc || typeof doc !== "object") return { ...DEFAULT_PROJECT_CONFIG };

  let contextMode: "full" | "search" = DEFAULT_PROJECT_CONFIG.contextMode;
  const ctxRaw = doc.context;
  if (ctxRaw && typeof ctxRaw === "object" && (ctxRaw.mode === "full" || ctxRaw.mode === "search")) {
    contextMode = ctxRaw.mode;
  }

  let searchModel = DEFAULT_PROJECT_CONFIG.searchModel;
  let searchDtype = DEFAULT_PROJECT_CONFIG.searchDtype;
  const searchRaw = doc.search;
  if (searchRaw && typeof searchRaw === "object") {
    if ((EMBED_MODELS as readonly string[]).includes(searchRaw.model)) {
      searchModel = searchRaw.model;
    }
    if ((EMBED_DTYPES as readonly string[]).includes(searchRaw.dtype)) {
      searchDtype = searchRaw.dtype;
    }
  }

  return {
    model: String(doc.model ?? DEFAULT_PROJECT_CONFIG.model),
    auditorModel: String(doc.auditor_model ?? DEFAULT_PROJECT_CONFIG.auditorModel),
    reviewEnabled: doc.review_enabled !== false,
    presets: Array.isArray(doc.presets)
      ? doc.presets.map(String).filter(p => {
          if (!p) return false;
          // Warn on unrecognized preset IDs — typos silently skipped before this fix
          const known = ["essential-safety", "ai-agent-guardrails", "production-ready", "team-collaboration"];
          if (!known.includes(p)) {
            process.stderr.write(`AXME config: unknown preset "${p}" — check spelling in config.yaml\n`);
          }
          return true; // keep all, just warn
        })
      : DEFAULT_PROJECT_CONFIG.presets,
    contextMode,
    searchModel,
    searchDtype,
  };
}
