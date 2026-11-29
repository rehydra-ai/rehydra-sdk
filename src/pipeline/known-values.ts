/**
 * A value a session knows is masked wherever it stands.
 *
 * Detection depends on context. A name model finds a street in a line of a
 * file and misses the same street inside a JSON string; it misses a surname
 * in a path and finds it in a sentence. A model that is shown both sees one
 * thing as two, and when the second text is its own earlier tool call, it
 * sees a call it never made: it wrote a placeholder and reads back the
 * value, or the other way round. It then doubts a correct result and redoes
 * the work.
 *
 * So once a value has a placeholder in a session, every other exact
 * occurrence of it gets that placeholder too. This runs on anonymized text
 * and needs no detection: it is a search for known strings.
 */

import type { PIIType, TagFormat } from "../types/index.js";
import { DEFAULT_TAG_FORMAT } from "../types/index.js";
import { createPIIMapKey, extractTags, generateTag, parsePIIMapKey } from "./tagger.js";
import type { RawPIIMap } from "./tagger.js";

/** A letter, a combining mark or a digit: what a word is made of. */
const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;
const LETTER = /\p{L}/u;

/** Result of masking known values in a set of texts. */
export interface KnownValuesResult {
  /** The texts, in the order given */
  texts: string[];
  /** Occurrences replaced, by type. Never values. */
  countsByType: Record<string, number>;
}

interface KnownValue {
  value: string;
  type: PIIType;
  tag: string;
  /** The value starts, or ends, with a word character: it must then stand on a word boundary. */
  wordStart: boolean;
  wordEnd: boolean;
}

/**
 * Whether a value is distinctive enough to look for everywhere. A short
 * value, or a short number, also turns up as something else: "Li" in a
 * sentence, "8001" as a port.
 */
function worthLookingFor(value: string): boolean {
  if (value.trim().length < 3) return false;
  if (LETTER.test(value)) return true;
  return value.replace(/\D/g, "").length >= 6;
}

/**
 * Replaces every exact occurrence of a known value in already anonymized
 * texts with that value's placeholder. Occurrences inside a longer word are
 * left alone ("Anna" in "Annabel"), and so is everything inside a
 * placeholder. Where two known values start at the same place, the longer
 * one wins.
 *
 * @param texts - Anonymized texts of one session (they may hold placeholders)
 * @param piiMap - The session's map
 */
export function maskKnownValues(
  texts: string[],
  piiMap: RawPIIMap,
  tagFormat: TagFormat = DEFAULT_TAG_FORMAT
): KnownValuesResult {
  const countsByType: Record<string, number> = {};
  if (piiMap.size === 0) return { texts, countsByType };

  // The placeholders as they already stand in the texts, so a value gets the
  // same one everywhere, attributes included.
  const tagsPerText = texts.map((text) =>
    extractTags(text, tagFormat).sort((a, b) => a.position - b.position)
  );
  const tagByKey = new Map<string, string>();
  for (const tags of tagsPerText) {
    for (const tag of tags) {
      const key = createPIIMapKey(tag.type, tag.id);
      if (!tagByKey.has(key)) tagByKey.set(key, generateTag(tag.type, tag.id, tag.semantic, tagFormat));
    }
  }

  // Known values by their first character, longest first
  const byFirstChar = new Map<string, KnownValue[]>();
  const seen = new Set<string>();
  for (const [key, value] of piiMap) {
    if (seen.has(value) || !worthLookingFor(value)) continue;
    const parsed = parsePIIMapKey(key);
    if (parsed === null) continue;
    seen.add(value);
    const known: KnownValue = {
      value,
      type: parsed.type,
      tag: tagByKey.get(key) ?? generateTag(parsed.type, parsed.id, undefined, tagFormat),
      wordStart: WORD_CHAR.test(value[0]!),
      wordEnd: WORD_CHAR.test(value[value.length - 1]!),
    };
    const list = byFirstChar.get(value[0]!);
    if (list === undefined) byFirstChar.set(value[0]!, [known]);
    else list.push(known);
  }
  if (byFirstChar.size === 0) return { texts, countsByType };
  for (const list of byFirstChar.values()) list.sort((a, b) => b.value.length - a.value.length);

  const masked = texts.map((text, textIndex) => {
    const tags = tagsPerText[textIndex]!;
    let out = "";
    let copied = 0;
    let tagIndex = 0;
    let i = 0;

    while (i < text.length) {
      while (tagIndex < tags.length && tags[tagIndex]!.position + tags[tagIndex]!.matchedText.length <= i) {
        tagIndex++;
      }
      const nextTag = tags[tagIndex];
      if (nextTag !== undefined && i >= nextTag.position) {
        i = nextTag.position + nextTag.matchedText.length;
        continue;
      }

      const candidates = byFirstChar.get(text[i]!);
      const found = candidates?.find((known) => {
        const end = i + known.value.length;
        if (nextTag !== undefined && end > nextTag.position) return false;
        if (!text.startsWith(known.value, i)) return false;
        if (known.wordStart && i > 0 && WORD_CHAR.test(text[i - 1]!)) return false;
        if (known.wordEnd && end < text.length && WORD_CHAR.test(text[end]!)) return false;
        return true;
      });
      if (found === undefined) {
        i++;
        continue;
      }

      out += text.slice(copied, i) + found.tag;
      i += found.value.length;
      copied = i;
      countsByType[found.type] = (countsByType[found.type] ?? 0) + 1;
    }

    return copied === 0 ? text : out + text.slice(copied);
  });

  return { texts: masked, countsByType };
}
