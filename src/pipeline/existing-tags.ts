/**
 * Placeholders that are already in the input.
 *
 * Text can hold a placeholder before it is anonymized: documentation about
 * this library, a pasted log, a web page. Left alone, it reads like one of
 * ours on the way back, and rehydration replaces it with whatever value has
 * that type and id in the map: a wrong value, and one the author of the text
 * chose by naming an id. Treated as a value like any other, it gets a
 * placeholder of its own and comes back as the text it was.
 */

import { CREDENTIAL_PII_TYPES, DetectionSource, PIIType } from "../types/index.js";
import type { SpanMatch, TagFormat } from "../types/index.js";
import { DEFAULT_TAG_FORMAT } from "../types/index.js";
import { extractTags } from "./tagger.js";
import type { ExtractedTag } from "./tagger.js";

/**
 * Finds what rehydration would take for a placeholder in `text`. It uses
 * rehydration's own matcher, which is loose on purpose (other quotes, other
 * case, a missing closer), so nothing rehydration would replace is missed.
 *
 * @param keep - Placeholders to leave as they are, e.g. those of configured
 *   credentials, which stay in a conversation on purpose.
 */
export function findExistingTags(
  text: string,
  tagFormat: TagFormat = DEFAULT_TAG_FORMAT,
  keep?: (tag: ExtractedTag) => boolean
): SpanMatch[] {
  const found: SpanMatch[] = [];
  for (const tag of extractTags(text, tagFormat)) {
    if (keep?.(tag) === true) continue;
    found.push({
      type: PIIType.PLACEHOLDER,
      start: tag.position,
      end: tag.position + tag.matchedText.length,
      confidence: 1.0,
      source: DetectionSource.REGEX,
      text: tag.matchedText,
    });
  }
  return found.sort((a, b) => a.start - b.start);
}

/**
 * Adds the placeholders already in `text` to `matches`, so each is replaced
 * whole: a match that overlaps one is dropped.
 *
 * A credential match is the exception. Its value must never be written to a
 * PII map, and a placeholder's text is: where the two overlap the credential
 * match stays and the placeholder is left alone.
 */
export function maskExistingTags(
  matches: SpanMatch[],
  text: string,
  tagFormat: TagFormat = DEFAULT_TAG_FORMAT,
  keep?: (tag: ExtractedTag) => boolean
): SpanMatch[] {
  const overlaps = (a: SpanMatch, b: SpanMatch): boolean => a.start < b.end && b.start < a.end;
  const credentialMatches = matches.filter((match) => CREDENTIAL_PII_TYPES.includes(match.type));

  const existing = findExistingTags(text, tagFormat, keep).filter(
    (tag) => !credentialMatches.some((match) => overlaps(match, tag))
  );
  if (existing.length === 0) return matches;

  const kept = matches.filter((match) => !existing.some((tag) => overlaps(match, tag)));
  return [...kept, ...existing].sort((a, b) => a.start - b.start);
}
