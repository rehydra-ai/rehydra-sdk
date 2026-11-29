import { describe, it, expect } from "vitest";
import { maskKnownValues } from "../../src/pipeline/known-values.js";
import { rehydrate, type RawPIIMap } from "../../src/pipeline/tagger.js";

const map = (entries: Record<string, string>): RawPIIMap => new Map(Object.entries(entries));

describe("maskKnownValues", () => {
  it("masks a known value where detection missed it", () => {
    const known = map({ LOCATION_10: "Straße des 17. Juni", PERSON_12: "Müller" });
    const texts = [
      // Detected here …
      '4\t  <PII type="LOCATION" id="10"/> 135\n6\tNotiz: \\\\server\\share\\Müller & Söhne',
      // … and missed here, and the other way round for the name
      '"address": "Straße des 17. Juni 135", "note": "<PII type="PERSON" id="12"/> & Söhne"',
    ];

    const result = maskKnownValues(texts, known);

    expect(result.texts[0]).toBe(
      '4\t  <PII type="LOCATION" id="10"/> 135\n6\tNotiz: \\\\server\\share\\<PII type="PERSON" id="12"/> & Söhne'
    );
    expect(result.texts[1]).toBe(
      '"address": "<PII type="LOCATION" id="10"/> 135", "note": "<PII type="PERSON" id="12"/> & Söhne"'
    );
    expect(result.countsByType).toEqual({ PERSON: 1, LOCATION: 1 });
    // And it all comes back
    expect(rehydrate(result.texts[1]!, known)).toBe('"address": "Straße des 17. Juni 135", "note": "Müller & Söhne"');
  });

  it("leaves a value inside a longer word alone", () => {
    const result = maskKnownValues(["Anna, Annabel, Hanna and Anna-Lena met Anna."], map({ PERSON_1: "Anna" }));

    expect(result.texts[0]).toBe(
      '<PII type="PERSON" id="1"/>, Annabel, Hanna and <PII type="PERSON" id="1"/>-Lena met <PII type="PERSON" id="1"/>.'
    );
  });

  it("prefers the longer of two known values", () => {
    const known = map({ PERSON_1: "Anna", PERSON_2: "Anna Schmidt" });

    const result = maskKnownValues(["Anna Schmidt called Anna."], known);

    expect(result.texts[0]).toBe('<PII type="PERSON" id="2"/> called <PII type="PERSON" id="1"/>.');
  });

  it("does not look inside a placeholder", () => {
    // A value that also occurs in the text of placeholders
    const known = map({ ORG_1: "EMAIL", PERSON_2: "type" });
    const text = 'Send <PII type="EMAIL" id="7"/> the EMAIL policy';

    const result = maskKnownValues([text], known);

    expect(result.texts[0]).toBe('Send <PII type="EMAIL" id="7"/> the <PII type="ORG" id="1"/> policy');
  });

  it("does not look for values too short or too plain to be telling", () => {
    const known = map({ PERSON_1: "Li", POSTAL_CODE_2: "8001", PHONE_3: "030 123456", ORG_4: "SAP" });

    const result = maskKnownValues(["Li listens on port 8001, call 030 123456 or SAP."], known);

    expect(result.texts[0]).toBe(
      'Li listens on port 8001, call <PII type="PHONE" id="3"/> or <PII type="ORG" id="4"/>.'
    );
  });

  it("uses the placeholder as it already stands, attributes included", () => {
    const known = map({ PERSON_1: "Anna Schmidt" });
    const texts = ['<PII type="PERSON" gender="female" id="1"/> wrote.', "Reply to Anna Schmidt."];

    const result = maskKnownValues(texts, known);

    expect(result.texts[1]).toBe('Reply to <PII type="PERSON" gender="female" id="1"/>.');
  });

  it("uses the configured tag format", () => {
    const tagFormat = { open: "[[", close: "]]", keyword: "MASK" };

    const result = maskKnownValues(["Ask Anna Schmidt"], map({ PERSON_1: "Anna Schmidt" }), tagFormat);

    expect(result.texts[0]).toBe('Ask [[MASK type="PERSON" id="1"]]');
  });

  it("gives texts back untouched when there is nothing to do", () => {
    const texts = ["Nothing known here."];

    expect(maskKnownValues(texts, map({})).texts).toBe(texts);
    expect(maskKnownValues(texts, map({ PERSON_1: "Anna Schmidt" })).texts[0]).toBe(texts[0]);
  });

  it("handles values with characters that mean something in a pattern", () => {
    const known = map({ ORG_1: "Müller (Söhne) & Co.", URL_2: "https://example.com/a?b=c+d" });

    const result = maskKnownValues(["At Müller (Söhne) & Co. see https://example.com/a?b=c+d now"], known);

    expect(result.texts[0]).toBe('At <PII type="ORG" id="1"/> see <PII type="URL" id="2"/> now');
  });
});
