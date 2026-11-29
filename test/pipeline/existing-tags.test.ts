import { describe, it, expect } from "vitest";
import { findExistingTags, maskExistingTags } from "../../src/pipeline/existing-tags.js";
import { createAnonymizer } from "../../src/index.js";
import { InMemoryKeyProvider } from "../../src/crypto/index.js";
import { InMemoryPIIStorageProvider } from "../../src/storage/in-memory.js";
import { DetectionSource, PIIType, type SpanMatch } from "../../src/types/index.js";

describe("placeholders already in the input", () => {
  describe("findExistingTags", () => {
    it("finds a placeholder written in the text", () => {
      const text = 'The syntax is <PII type="EMAIL" id="1"/>, as documented.';

      const found = findExistingTags(text);

      expect(found).toHaveLength(1);
      expect(found[0]!.type).toBe(PIIType.PLACEHOLDER);
      expect(found[0]!.text).toBe('<PII type="EMAIL" id="1"/>');
      expect(text.slice(found[0]!.start, found[0]!.end)).toBe('<PII type="EMAIL" id="1"/>');
    });

    it("finds every form rehydration would replace", () => {
      for (const form of [
        '<PII type="EMAIL" id="1">',
        '<pii type="EMAIL" id="1"/>',
        '<PII id="1" type="EMAIL" / >',
        "<PII type=\u201EEMAIL\u201C id=\u201E1\u201C/>",
      ]) {
        expect(findExistingTags(`See ${form} there`), form).toHaveLength(1);
      }
    });

    it("finds each of several, in order", () => {
      const found = findExistingTags('<PII id="2" type="IBAN"/> and <PII type="EMAIL" id="1"/>');

      expect(found.map((tag) => tag.text)).toEqual([
        '<PII id="2" type="IBAN"/>',
        '<PII type="EMAIL" id="1"/>',
      ]);
    });

    it("uses the configured tag format", () => {
      const tagFormat = { open: "[[", close: "]]", keyword: "MASK" };

      expect(findExistingTags('[[MASK type="EMAIL" id="1"]]', tagFormat)).toHaveLength(1);
      expect(findExistingTags('<PII type="EMAIL" id="1"/>', tagFormat)).toHaveLength(0);
    });

    it("leaves alone what rehydration would not touch", () => {
      for (const text of [
        "Write to john@example.com about <b>PII</b> handling.",
        '<PIIField label="Email" value={x} />',
        'The form is <PII type="..." id="..."/>.',
      ]) {
        expect(findExistingTags(text), text).toHaveLength(0);
      }
    });

    it("skips the placeholders it is told to keep", () => {
      const text = '<PII type="PASSWORD" id="github"/> and <PII type="EMAIL" id="1"/>';

      const found = findExistingTags(text, undefined, (tag) => tag.type === PIIType.PASSWORD);

      expect(found.map((tag) => tag.text)).toEqual(['<PII type="EMAIL" id="1"/>']);
    });
  });

  describe("maskExistingTags", () => {
    it("drops a match that overlaps a placeholder", () => {
      const text = 'See <PII type="EMAIL" id="1"/> or anna@example.com';
      const matches: SpanMatch[] = [
        // A recognizer took the word inside the placeholder for something
        { type: PIIType.ORG, start: 14, end: 19, confidence: 0.9, source: DetectionSource.NER, text: "EMAIL" },
        { type: PIIType.EMAIL, start: 34, end: 50, confidence: 0.98, source: DetectionSource.REGEX, text: "anna@example.com" },
      ];

      const masked = maskExistingTags(matches, text);

      expect(masked.map((match) => match.type)).toEqual([PIIType.PLACEHOLDER, PIIType.EMAIL]);
    });

    it("lets a credential match win, so its value never becomes a map value", () => {
      const text = 'Leaked <PII type="EMAIL" id="hunter2222secret"/> here';
      const start = text.indexOf("hunter2222secret");
      const matches: SpanMatch[] = [
        { type: PIIType.PASSWORD, start, end: start + 16, confidence: 1, source: DetectionSource.REGEX, text: "hunter2222secret" },
      ];

      const masked = maskExistingTags(matches, text);

      expect(masked).toEqual(matches);
    });

    it("returns the matches as they are when the text has no placeholder", () => {
      const matches: SpanMatch[] = [
        { type: PIIType.EMAIL, start: 0, end: 16, confidence: 0.98, source: DetectionSource.REGEX, text: "anna@example.com" },
      ];

      expect(maskExistingTags(matches, "anna@example.com")).toBe(matches);
    });
  });

  describe("an anonymizer with maskExistingTags", () => {
    const text = 'A placeholder looks like <PII type="EMAIL" id="1"/>. My address is anna@example.com.';
    const make = (maskExistingTags?: boolean) =>
      createAnonymizer({
        maskExistingTags,
        keyProvider: new InMemoryKeyProvider(),
        piiStorageProvider: new InMemoryPIIStorageProvider(),
      });

    it("gives the written placeholder back as it was", async () => {
      const anonymizer = make(true);
      await anonymizer.initialize();
      const session = anonymizer.session("literal");

      const result = await session.anonymize(text);

      expect(result.anonymizedText).toContain('type="PLACEHOLDER"');
      expect(result.anonymizedText).not.toContain("anna@example.com");
      // The address did not get the id the written placeholder names
      expect(result.anonymizedText).not.toContain('<PII type="EMAIL" id="1"/>');
      expect(await session.rehydrate(result.anonymizedText)).toBe(text);
    });

    it("is off unless asked for", async () => {
      const anonymizer = make();
      await anonymizer.initialize();

      const result = await anonymizer.session("plain").anonymize(text);

      expect(result.anonymizedText).not.toContain('type="PLACEHOLDER"');
    });

    it("can be turned off, or on, for one call", async () => {
      const on = make(true);
      await on.initialize();
      const off = make();
      await off.initialize();

      const skipped = await on.session("a").anonymize(text, undefined, { maskExistingTags: false });
      const asked = await off.session("b").anonymize(text, undefined, { maskExistingTags: true });

      expect(skipped.anonymizedText).toContain('<PII type="EMAIL" id="1"/>.');
      expect(skipped.anonymizedText).not.toContain('type="PLACEHOLDER"');
      expect(asked.anonymizedText).toContain('type="PLACEHOLDER"');
    });
  });
});
