/**
 * Remembers what the name model found in a text.
 *
 * A chat client sends its whole history with every request, and the proxy
 * anonymizes all of it again: without a cache each turn pays for every
 * earlier turn (about 3,000 tokens a second on four cores, so half a minute
 * for a 100k-token context). What the model finds in a text depends only on
 * the text and the policy, never on the session, so one result serves every
 * session that sends the same text: a harness's system prompt is scanned
 * once for all of them, and a turn costs only its new text.
 *
 * An entry is keyed by a SHA-256 of the text and keeps offsets, types and
 * confidences. The text itself, and the values found in it, are not kept.
 *
 * A client sends its texts in the same order every turn, so a cache smaller
 * than one turn's texts never hits: each miss pushes out the entry needed
 * next. The default is therefore generous, and what bounds memory is the
 * number of spans held, not only the number of texts.
 *
 * A text the model could only scan in part (maxWindowsPerInput) is remembered
 * like any other: `truncated` is reported on every call, but the model's
 * onWindowCap fires only for the scan itself.
 */

import type { AnonymizationPolicy, SpanMatch } from "../types/index.js";
import type { INERModel, NERPrediction } from "./ner-model.js";

/** Texts remembered when `NERConfig.cacheSize` is not set. */
export const DEFAULT_PREDICTION_CACHE_SIZE = 20000;

/** Spans held per text of capacity: 20,000 texts may hold a million spans. */
const SPANS_PER_ENTRY = 50;

type CachedSpan = Omit<SpanMatch, "text">;

interface CachedPrediction {
  spans: CachedSpan[];
  modelVersion: string;
  truncated: boolean;
  coverageChars: number;
}

/**
 * What a prediction depends on besides the text: which name types are on and
 * how sure the model has to be of each.
 */
function policyFingerprint(policy?: AnonymizationPolicy): string {
  if (policy === undefined) return "-";
  return [...policy.nerEnabledTypes]
    .sort()
    .map(
      (type) =>
        `${type}:${policy.confidenceThresholds.get(type) ?? 0.5}:${policy.enabledTypes.has(type) ? 1 : 0}`
    )
    .join(",");
}

/** WebCrypto, where there is one: not on Node 18 as a library, not on insecure origins. */
function subtleCrypto(): SubtleCrypto | undefined {
  return (globalThis as { crypto?: Crypto }).crypto?.subtle;
}

async function sha256Hex(subtle: SubtleCrypto, text: string): Promise<string> {
  // The UTF-16 code units as they are: an encoder would turn every lone
  // surrogate into the same replacement character.
  const units = new Uint16Array(text.length);
  for (let i = 0; i < text.length; i++) units[i] = text.charCodeAt(i);
  const digest = await subtle.digest("SHA-256", units);
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * Wraps a name model so that a text it has seen is not scanned again.
 * The least recently used entry goes first once `maxEntries` are held.
 */
export class CachingNERModel implements INERModel {
  // A promise per text, so two requests that bring the same new text at the
  // same moment wait for one scan.
  private readonly entries = new Map<string, Promise<CachedPrediction>>();
  /** Spans held by each finished entry, and by all of them. */
  private readonly spanCounts = new Map<string, number>();
  private totalSpans = 0;
  private readonly maxSpans: number;

  constructor(
    private readonly model: INERModel,
    private readonly maxEntries: number = DEFAULT_PREDICTION_CACHE_SIZE
  ) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error("NER cache size must be a positive integer");
    }
    this.maxSpans = maxEntries * SPANS_PER_ENTRY;
  }

  get version(): string {
    return this.model.version;
  }

  get loaded(): boolean {
    return this.model.loaded;
  }

  /** Number of texts currently remembered. */
  get size(): number {
    return this.entries.size;
  }

  load(): Promise<void> {
    return this.model.load();
  }

  async dispose(): Promise<void> {
    this.entries.clear();
    this.spanCounts.clear();
    this.totalSpans = 0;
    await this.model.dispose();
  }

  private forget(key: string): void {
    this.entries.delete(key);
    this.totalSpans -= this.spanCounts.get(key) ?? 0;
    this.spanCounts.delete(key);
  }

  /** Drops the texts used longest ago until both limits hold again. */
  private evict(): void {
    while (this.entries.size > this.maxEntries || this.totalSpans > this.maxSpans) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.forget(oldest);
    }
  }

  async predict(text: string, policy?: AnonymizationPolicy): Promise<NERPrediction> {
    // Without WebCrypto there is nothing to key by: scan as before
    const subtle = subtleCrypto();
    if (subtle === undefined) return this.model.predict(text, policy);

    const startTime = performance.now();
    const key = `${await sha256Hex(subtle, text)}|${policyFingerprint(policy)}`;

    let entry = this.entries.get(key);
    const cached = entry !== undefined;
    if (entry !== undefined) {
      // Move to the young end
      this.entries.delete(key);
    } else {
      const scan = this.model.predict(text, policy).then(
        (prediction): CachedPrediction => ({
          spans: prediction.spans.map(({ text: _text, ...span }) => span),
          modelVersion: prediction.modelVersion,
          truncated: prediction.truncated,
          coverageChars: prediction.coverageChars,
        })
      );
      scan.then(
        (prediction) => {
          // Count its spans, unless it was pushed out while scanning
          if (this.entries.get(key) !== scan) return;
          this.spanCounts.set(key, prediction.spans.length);
          this.totalSpans += prediction.spans.length;
          this.evict();
        },
        () => {
          // A failed scan is not a result: the next request tries again
          if (this.entries.get(key) === scan) this.forget(key);
        }
      );
      entry = scan;
    }
    this.entries.set(key, entry);
    this.evict();

    const prediction = await entry;
    return {
      // Fresh objects every time: later pipeline stages change spans in place
      spans: prediction.spans.map((span) => ({ ...span, text: text.slice(span.start, span.end) })),
      processingTimeMs: performance.now() - startTime,
      modelVersion: prediction.modelVersion,
      truncated: prediction.truncated,
      coverageChars: prediction.coverageChars,
      cached,
    };
  }
}
