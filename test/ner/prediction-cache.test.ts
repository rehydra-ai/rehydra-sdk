import { describe, it, expect, vi, afterEach } from "vitest";
import { CachingNERModel } from "../../src/ner/prediction-cache.js";
import type { INERModel, NERPrediction } from "../../src/ner/ner-model.js";
import {
  DetectionSource,
  PIIType,
  createDefaultPolicy,
  type AnonymizationPolicy,
} from "../../src/types/index.js";

/** A name model that tags every capitalized word and counts its scans. */
class CountingModel implements INERModel {
  readonly version = "counting-1";
  readonly loaded = true;
  scans = 0;
  disposed = false;
  failNext = false;
  /** Resolves scans only when told to, to hold two of them open at once. */
  gate: Promise<void> | null = null;

  async load(): Promise<void> {}

  async dispose(): Promise<void> {
    this.disposed = true;
  }

  async predict(text: string, _policy?: AnonymizationPolicy): Promise<NERPrediction> {
    this.scans++;
    if (this.gate !== null) await this.gate;
    if (this.failNext) {
      this.failNext = false;
      throw new Error("model fell over");
    }
    const spans = [...text.matchAll(/\p{Lu}\p{Ll}+/gu)].map((match) => ({
      type: PIIType.PERSON,
      start: match.index,
      end: match.index + match[0].length,
      confidence: 0.9,
      source: DetectionSource.NER,
      text: match[0],
    }));
    return { spans, processingTimeMs: 1, modelVersion: this.version, truncated: false, coverageChars: text.length };
  }
}

describe("CachingNERModel", () => {
  it("scans a text once and answers from memory after that", async () => {
    const model = new CountingModel();
    const cache = new CachingNERModel(model, 10);

    const first = await cache.predict("Ask Anna about it");
    const second = await cache.predict("Ask Anna about it");

    expect(model.scans).toBe(1);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.spans).toEqual(first.spans);
    expect(second.spans[1]!.text).toBe("Anna");
    expect(second.modelVersion).toBe("counting-1");
    expect(second.coverageChars).toBe(first.coverageChars);
  });

  it("hands out fresh spans, so a caller changing one does not change the next answer", async () => {
    const cache = new CachingNERModel(new CountingModel(), 10);

    const first = await cache.predict("Ask Anna");
    first.spans[1]!.end = 0;
    first.spans.pop();
    const second = await cache.predict("Ask Anna");

    expect(second.spans.map((span) => span.text)).toEqual(["Ask", "Anna"]);
  });

  it("scans again when the policy asks for different types or confidence", async () => {
    const model = new CountingModel();
    const cache = new CachingNERModel(model, 10);
    const policy = createDefaultPolicy();
    const stricter = createDefaultPolicy();
    stricter.confidenceThresholds.set(PIIType.PERSON, 0.95);
    const fewer = createDefaultPolicy();
    fewer.nerEnabledTypes.delete(PIIType.ORG);

    await cache.predict("Ask Anna", policy);
    await cache.predict("Ask Anna", policy);
    await cache.predict("Ask Anna", stricter);
    await cache.predict("Ask Anna", fewer);
    await cache.predict("Ask Anna");

    expect(model.scans).toBe(4);
  });

  it("forgets the text used longest ago once it is full", async () => {
    const model = new CountingModel();
    const cache = new CachingNERModel(model, 2);

    await cache.predict("Anna");
    await cache.predict("Bert");
    await cache.predict("Anna"); // Anna is now the younger of the two
    await cache.predict("Carl"); // pushes Bert out
    expect(cache.size).toBe(2);
    expect(model.scans).toBe(3);

    await cache.predict("Anna");
    expect(model.scans).toBe(3);
    await cache.predict("Bert");
    expect(model.scans).toBe(4);
  });

  it("is bounded by the spans it holds, not only by the number of texts", async () => {
    const model = new CountingModel();
    const cache = new CachingNERModel(model, 2); // room for 100 spans
    const crowded = Array.from({ length: 150 }, (_, i) => `Name${"a".repeat(i % 7)}`).join(" ");

    await cache.predict("Anna");
    await cache.predict(crowded);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The crowded text alone is over the limit: nothing older survives it, and it goes too
    expect(cache.size).toBe(0);
    await cache.predict("Anna");
    expect(model.scans).toBe(3);
  });

  it("tells texts apart that differ only in a lone surrogate", async () => {
    const model = new CountingModel();
    const cache = new CachingNERModel(model, 10);

    await cache.predict("a\uD800b Anna");
    await cache.predict("a\uD801b Anna");

    expect(model.scans).toBe(2);
  });

  describe("without WebCrypto", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("scans every time and still answers", async () => {
      vi.stubGlobal("crypto", undefined);
      const model = new CountingModel();
      const cache = new CachingNERModel(model, 10);

      const first = await cache.predict("Ask Anna");
      const second = await cache.predict("Ask Anna");

      expect(model.scans).toBe(2);
      expect(second.spans).toEqual(first.spans);
      expect(second.cached).toBeUndefined();
    });
  });

  it("lets two requests with the same new text wait for one scan", async () => {
    const model = new CountingModel();
    let open!: () => void;
    model.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const cache = new CachingNERModel(model, 10);

    const both = Promise.all([cache.predict("Ask Anna"), cache.predict("Ask Anna")]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    open();
    const [a, b] = await both;

    expect(model.scans).toBe(1);
    expect(b.spans).toEqual(a.spans);
  });

  it("does not remember a scan that failed", async () => {
    const model = new CountingModel();
    const cache = new CachingNERModel(model, 10);
    model.failNext = true;

    await expect(cache.predict("Ask Anna")).rejects.toThrow("model fell over");
    const retry = await cache.predict("Ask Anna");

    expect(model.scans).toBe(2);
    expect(retry.cached).toBe(false);
    expect(retry.spans).toHaveLength(2);
  });

  it("keeps neither the text nor the values it found", async () => {
    const cache = new CachingNERModel(new CountingModel(), 10);
    await cache.predict("Ask Friederike about it");

    const entries = (cache as unknown as { entries: Map<string, Promise<unknown>> }).entries;
    const held = JSON.stringify([[...entries.keys()], await Promise.all(entries.values())]);

    expect(held).not.toContain("Friederike");
    expect(held).not.toContain("about");
  });

  it("empties itself and disposes the model", async () => {
    const model = new CountingModel();
    const cache = new CachingNERModel(model, 10);
    await cache.predict("Ask Anna");

    await cache.dispose();

    expect(cache.size).toBe(0);
    expect(model.disposed).toBe(true);
  });

  it("refuses a size that holds nothing", () => {
    expect(() => new CachingNERModel(new CountingModel(), 0)).toThrow();
  });
});
