/**
 * Semantic search embeddings for memories and decisions.
 *
 * Adapted from benchmarks/lib/search.ts. HNSW dropped — at AXME-scale KBs
 * (typically <=1000 entries) brute-force cosine over Float32Array beats
 * HNSW (no native binding, no extra disk, <10ms query). Uses
 * @huggingface/transformers — pure JS+WASM, no native deps. Embeddings
 * normalized at extraction so cosine == dot.
 *
 * Configurable model/dtype (config.yaml `search.model`, `search.dtype`):
 *   - minilm   = Xenova/all-MiniLM-L6-v2 (default, unchanged)
 *   - e5-small = Xenova/multilingual-e5-small (query: / passage: prefixes)
 * The index records which model/dtype built it in `_index/embeddings.meta.json`;
 * vectors from different models must never be mixed (see indexMismatch).
 *
 * Runtime install: @huggingface/transformers (~100MB node_modules + ~30MB
 * ONNX weights cached at ~/.cache/huggingface/) is NOT bundled. The CLI
 * subcommand `axme-code config set context.mode search` installs it into
 * ~/.local/share/axme-code/runtime/ on opt-in. If the package is not
 * present, every embeddings function returns null and callers fall back
 * to "search mode unavailable, KB still works in full mode".
 *
 * Storage: .axme-code/_index/embeddings.json (gitignored), shape:
 *   [{ slug, type: "memory"|"decision", title, description, mtime, embedding: number[384] }]
 *
 * Concurrency: in-process Promise mutex on writes (cloned from
 * src/storage/decisions.ts:387). Cross-process atomicity comes from
 * atomicWrite in storage/engine.ts.
 */

import { createRequire } from "node:module";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { atomicWrite, ensureDir, readSafe } from "./engine.js";
import { DEFAULT_PROJECT_CONFIG } from "../types.js";
import type { EmbedModel, EmbedDtype, ProjectConfig } from "../types.js";

export type EmbedType = "memory" | "decision";

export interface EmbedRecord {
  slug: string;
  type: EmbedType;
  title: string;
  description: string;
  mtime: number;
  embedding: number[];
}

export interface SearchHit {
  slug: string;
  type: EmbedType;
  title: string;
  description: string;
  score: number;
}

export interface Embedder {
  /**
   * Embed a text. `role` selects the model-specific prefix: "query" for a
   * search query, "passage" (default) for an indexed entry.
   */
  embed: (text: string, role?: EmbedRole) => Promise<Float32Array>;
  dimension: number;
  model: EmbedModel;
  dtype: EmbedDtype;
  modelId: string;
}

export type EmbedRole = "query" | "passage";

export interface EmbedModelSpec {
  /** Hugging Face repo id passed to transformers.js `pipeline()`. */
  id: string;
  dimension: number;
  queryPrefix: string;
  passagePrefix: string;
}

export const EMBED_MODEL_SPECS: Record<EmbedModel, EmbedModelSpec> = {
  "minilm": {
    id: "Xenova/all-MiniLM-L6-v2",
    dimension: 384,
    queryPrefix: "",
    passagePrefix: "",
  },
  "e5-small": {
    id: "Xenova/multilingual-e5-small",
    dimension: 384,
    queryPrefix: "query: ",
    passagePrefix: "passage: ",
  },
};

/** Apply the model's role prefix (E5 needs "query: " / "passage: "; MiniLM none). */
export function applyEmbedPrefix(spec: EmbedModelSpec, text: string, role: EmbedRole = "passage"): string {
  return (role === "query" ? spec.queryPrefix : spec.passagePrefix) + text;
}

/** Default dimension (MiniLM / e5-small are both 384). Kept for compatibility. */
export const EMBED_DIMENSION = EMBED_MODEL_SPECS.minilm.dimension;
const RUNTIME_DIR = join(homedir(), ".local", "share", "axme-code", "runtime");
const INDEX_DIRNAME = "_index";
const EMBEDDINGS_FILENAME = "embeddings.json";
const EMBED_META_FILENAME = "embeddings.meta.json";

/** Sidecar describing which embedder built the current embeddings index. */
export interface EmbedIndexMeta {
  model: EmbedModel;
  dtype: EmbedDtype;
  modelId: string;
  dimension: number;
  createdAt: string;
}

function indexDir(projectPath: string): string {
  return join(projectPath, ".axme-code", INDEX_DIRNAME);
}

function embeddingsPath(projectPath: string): string {
  return join(indexDir(projectPath), EMBEDDINGS_FILENAME);
}

function indexMetaPath(projectPath: string): string {
  return join(indexDir(projectPath), EMBED_META_FILENAME);
}

/**
 * Path where the lazy-installed transformers runtime lives. Same on every
 * platform — `homedir()` resolves to %USERPROFILE% on Windows.
 */
export function runtimeDir(): string {
  return RUNTIME_DIR;
}

export function isRuntimeInstalled(): boolean {
  return existsSync(join(RUNTIME_DIR, "node_modules", "@huggingface", "transformers"));
}

let _cachedEmbedder: Embedder | null = null;
let _cachedKey: string | null = null;

/**
 * Load the sentence embedding pipeline from the lazy-installed runtime.
 * Returns null if the runtime is not installed yet — caller is expected to
 * fall through to a "search unavailable" message. The pipeline is cached per
 * (model, dtype); switching config in-process loads the new model.
 */
export async function loadEmbedder(
  config?: Pick<ProjectConfig, "searchModel" | "searchDtype">,
): Promise<Embedder | null> {
  const model = config?.searchModel ?? DEFAULT_PROJECT_CONFIG.searchModel;
  const dtype = config?.searchDtype ?? DEFAULT_PROJECT_CONFIG.searchDtype;
  const key = `${model}:${dtype}`;
  if (_cachedEmbedder && _cachedKey === key) return _cachedEmbedder;
  if (!isRuntimeInstalled()) return null;

  // Dynamic import via createRequire so we can resolve from the lazy runtime
  // location regardless of where the CLI bundle lives. Typed as `any`
  // because @huggingface/transformers is intentionally NOT a build-time
  // dependency — it's lazy-installed on opt-in.
  //
  // pathToFileURL is mandatory on Windows: Node's dynamic import refuses
  // raw absolute paths like `C:\...\index.js` (treats them as bare
  // specifiers and looks for a package). file:// URLs work everywhere.
  const runtimeRequire = createRequire(join(RUNTIME_DIR, "node_modules", ".package-lock.json"));
  let mod: any;
  try {
    const requirePath = runtimeRequire.resolve("@huggingface/transformers");
    mod = await import(pathToFileURL(requirePath).href);
  } catch (e) {
    // The most common Windows failure mode here is "specified module could
    // not be found" thrown while loading onnxruntime-node's native
    // .node binding because Microsoft Visual C++ Redistributable isn't
    // installed. Surface an actionable hint instead of returning null
    // silently and leaving the user to interpret the deferred error.
    const msg = (e as Error)?.message ?? String(e);
    if (process.platform === "win32" && /could not be found|onnxruntime_binding\.node/i.test(msg)) {
      process.stderr.write(
        "AXME: failed to load semantic-search runtime. The most common cause on Windows is\n" +
        "      a missing Microsoft Visual C++ Redistributable (required by onnxruntime-node).\n" +
        "      Install from https://aka.ms/vs/17/release/vc_redist.x64.exe and retry\n" +
        "      `axme-code config set context.mode search` (or `axme-code reindex`).\n" +
        `      Underlying error: ${msg}\n`,
      );
    } else {
      process.stderr.write(`AXME: failed to load semantic-search runtime: ${msg}\n`);
    }
    return null;
  }

  const spec = EMBED_MODEL_SPECS[model];
  const pipe = await mod.pipeline("feature-extraction", spec.id, {
    dtype,
  });

  async function embed(text: string, role: EmbedRole = "passage"): Promise<Float32Array> {
    const result = await pipe(applyEmbedPrefix(spec, text, role), { pooling: "mean", normalize: true });
    return new Float32Array(result.data as ArrayLike<number>);
  }

  _cachedEmbedder = { embed, dimension: spec.dimension, model, dtype, modelId: spec.id };
  _cachedKey = key;
  return _cachedEmbedder;
}

/** @internal Reset cached embedder. Tests only. */
export function _resetEmbedderCache(): void {
  _cachedEmbedder = null;
  _cachedKey = null;
}

/**
 * Cosine similarity for two unit-normalized Float32Arrays.
 * Since MiniLM output is normalized (we pass `normalize: true`), cosine
 * collapses to a plain dot product.
 */
export function cosine(a: Float32Array | number[], b: Float32Array | number[]): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/**
 * Read the on-disk embeddings index. Returns [] if the file is missing or
 * malformed (we prefer "no index" over crashing the agent's session).
 */
export function loadEmbeddings(projectPath: string): EmbedRecord[] {
  const raw = readSafe(embeddingsPath(projectPath));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed as EmbedRecord[];
  } catch {
    return [];
  }
}

let _writeQueue: Promise<void> = Promise.resolve();

/**
 * Atomically write the full embeddings index. Serialized in-process via a
 * single Promise mutex so concurrent saveMemory/addDecision calls don't
 * race the embeddings.json file.
 */
export function saveEmbeddings(projectPath: string, records: EmbedRecord[]): Promise<void> {
  _writeQueue = _writeQueue.then(() => {
    ensureDir(indexDir(projectPath));
    const json = JSON.stringify(records);
    atomicWrite(embeddingsPath(projectPath), json);
  }).catch(() => { /* swallow; caller already logged */ });
  return _writeQueue;
}

/**
 * Read the index model metadata. Returns null when the sidecar is missing
 * (an index built before this field existed — treated as minilm/fp32).
 */
export function loadIndexMeta(projectPath: string): EmbedIndexMeta | null {
  const raw = readSafe(indexMetaPath(projectPath));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as EmbedIndexMeta;
  } catch {
    return null;
  }
}

export function saveIndexMeta(projectPath: string, meta: EmbedIndexMeta): Promise<void> {
  _writeQueue = _writeQueue.then(() => {
    ensureDir(indexDir(projectPath));
    atomicWrite(indexMetaPath(projectPath), JSON.stringify(meta, null, 2) + "\n");
  }).catch(() => { /* swallow; caller already logged */ });
  return _writeQueue;
}

function metaForEmbedder(embedder: Embedder): EmbedIndexMeta {
  return {
    model: embedder.model,
    dtype: embedder.dtype,
    modelId: embedder.modelId,
    dimension: embedder.dimension,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Check whether the on-disk index was built by the configured model/dtype.
 * Vector spaces from different models cannot be compared, so a mismatch
 * means "reindex required". A missing sidecar is a legacy index built with
 * the historical default (minilm/fp32) and matches only that configuration.
 * Returns null when compatible, otherwise a human-readable reason.
 */
export function indexMismatch(
  projectPath: string,
  model: EmbedModel,
  dtype: EmbedDtype,
): string | null {
  const meta = loadIndexMeta(projectPath);
  if (!meta) {
    // No sidecar: either a legacy index (built by the historical default
    // minilm/fp32 before metadata existed) or a not-yet-created index.
    if (model === DEFAULT_PROJECT_CONFIG.searchModel && dtype === DEFAULT_PROJECT_CONFIG.searchDtype) return null;
    if (!existsSync(embeddingsPath(projectPath)) || loadEmbeddings(projectPath).length === 0) return null;
    const fallback = DEFAULT_PROJECT_CONFIG;
    return `Embeddings index has no model metadata (legacy ${fallback.searchModel}/${fallback.searchDtype} build), but config is ${model}/${dtype}.`;
  }
  if (meta.model === model && meta.dtype === dtype) return null;
  return `Embeddings index was built with search.model=${meta.model}, search.dtype=${meta.dtype}, but config is search.model=${model}, search.dtype=${dtype}.`;
}

/** True if the .md file underlying a record has been touched since embed. */
export function isStale(record: EmbedRecord, mdPath: string): boolean {
  if (!existsSync(mdPath)) return true;
  return statSync(mdPath).mtimeMs > record.mtime;
}

/**
 * Brute-force top-K cosine search over the in-memory record array.
 * Optional `type` filter (memory or decision) — applied before ranking
 * so we don't pay for cosine on records we'd discard.
 */
export function topK(
  records: EmbedRecord[],
  qvec: Float32Array,
  k: number,
  type?: EmbedType,
): SearchHit[] {
  const filtered = type ? records.filter(r => r.type === type) : records;
  const scored = filtered.map(r => ({
    slug: r.slug,
    type: r.type,
    title: r.title,
    description: r.description,
    score: cosine(qvec, r.embedding),
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.min(k, scored.length));
}

/**
 * Embed `text` and append-or-replace the record for (slug, type) in the
 * persisted index. Synchronous from the caller's POV: blocks ~50-200ms
 * for the embed call. Used by saveMemory and addDecision hooks.
 *
 * Returns true if the record was written, false if embedder unavailable.
 */
export async function upsertEmbedding(
  projectPath: string,
  embedder: Embedder,
  record: Omit<EmbedRecord, "embedding">,
  text: string,
): Promise<boolean> {
  const vec = await embedder.embed(text);
  const records = loadEmbeddings(projectPath);
  const idx = records.findIndex(r => r.slug === record.slug && r.type === record.type);
  const next: EmbedRecord = { ...record, embedding: Array.from(vec) };
  if (idx >= 0) records[idx] = next;
  else records.push(next);
  await saveEmbeddings(projectPath, records);
  await saveIndexMeta(projectPath, metaForEmbedder(embedder));
  return true;
}

/** Drop a record from the index by (slug, type). No-op if absent. */
export async function removeEmbedding(
  projectPath: string,
  slug: string,
  type: EmbedType,
): Promise<void> {
  const records = loadEmbeddings(projectPath);
  const next = records.filter(r => !(r.slug === slug && r.type === type));
  if (next.length === records.length) return;
  await saveEmbeddings(projectPath, next);
}

/**
 * High-level "embed this entry now" helper used by the MCP save handlers.
 *
 * Skips silently when:
 *   - context.mode is not "search" (no point indexing if no one will query)
 *   - the embeddings runtime is not installed
 *   - the embed call itself throws (we never fail the save because of search)
 *
 * Callers should `await` this — total wall time is ~50-200ms per call once
 * the embedder is warm. First call after a process start pays the model
 * load cost (~2s).
 */
export async function embedKbEntry(
  projectPath: string,
  slug: string,
  type: EmbedType,
  title: string,
  description: string,
  config: Pick<ProjectConfig, "contextMode" | "searchModel" | "searchDtype">,
): Promise<void> {
  if (config.contextMode !== "search") return;
  try {
    // Never mix vector spaces: if the index was built by another model/dtype,
    // wait for `axme-code reindex` instead of appending incompatible vectors.
    if (indexMismatch(projectPath, config.searchModel, config.searchDtype)) return;
    const embedder = await loadEmbedder(config);
    if (!embedder) return;
    const text = `${title}. ${description}`;
    await upsertEmbedding(
      projectPath,
      embedder,
      { slug, type, title, description, mtime: Date.now() },
      text,
    );
  } catch (e) {
    process.stderr.write(`AXME embed: failed to index ${type} '${slug}': ${(e as Error).message}\n`);
  }
}
