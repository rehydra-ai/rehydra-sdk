/**
 * Anonymizer Session Base Implementation
 * Browser-safe session wrapper for automatic PII map storage.
 * Does NOT include createStream() to avoid pulling in node:stream.
 */

import type {
  AnonymizationResult,
  AnonymizationPolicy,
  TagFormat,
} from "../types/index.js";
import { walkJson } from "../utils/json-walk.js";
import type { KeyProvider } from "../crypto/index.js";
import { decryptPIIMap, encryptPIIMap } from "../crypto/index.js";
import { rehydrate as rehydrateText } from "../pipeline/tagger.js";
import type { RawPIIMap } from "../pipeline/tagger.js";
import type {
  AnonymizerSession,
  PIIStorageProvider,
  RehydrateOptions,
  StoredPIIMap,
} from "./types.js";
import type { CredentialStore, CredentialToolCall } from "../core/credentials.js";

/**
 * Interface for the parent Anonymizer (to avoid circular dependency)
 */
export interface IAnonymizer {
  anonymize(
    text: string,
    locale?: string,
    policy?: Partial<AnonymizationPolicy>,
    existingPiiMap?: RawPIIMap
  ): Promise<AnonymizationResult>;
  readonly resolvedTagFormat: TagFormat;
  readonly credentialStore?: CredentialStore | null;
}

/**
 * Tail of the write queue for each storage provider and session ID.
 *
 * anonymize() loads the session's PII map, runs the anonymizer and saves the
 * merged map. Two overlapping calls would start from the same map, hand out
 * the same IDs for different values, and the later save would drop the
 * earlier call's entries. Callers such as the proxy create a new session
 * object per request, so the queue is keyed by storage provider and session
 * ID instead of living on the instance. It only orders calls within one
 * process; storage shared between processes needs locking of its own.
 */
const writeQueues = new WeakMap<PIIStorageProvider, Map<string, Promise<void>>>();

function queuesFor(storage: PIIStorageProvider): Map<string, Promise<void>> {
  let queues = writeQueues.get(storage);
  if (queues === undefined) {
    queues = new Map();
    writeQueues.set(storage, queues);
  }
  return queues;
}

/** Runs `task` after every earlier write to the same session has settled. */
function runExclusive<T>(
  storage: PIIStorageProvider,
  sessionId: string,
  task: () => Promise<T>
): Promise<T> {
  const queues = queuesFor(storage);
  const previous = queues.get(sessionId) ?? Promise.resolve();
  const result = previous.then(task);
  // A failed write must not block the ones queued after it.
  const tail = result.then(
    () => undefined,
    () => undefined
  );
  queues.set(sessionId, tail);
  void tail.then(() => {
    if (queues.get(sessionId) === tail) queues.delete(sessionId);
  });
  return result;
}

/**
 * JSON text with `<`, `>` and `/` written plainly where a serializer escaped
 * them (`\u003c`, `\u003e`, `\/`), as Go's `encoding/json` and PHP's
 * `json_encode` do by default. The text means the same, and a placeholder a
 * provider re-serialized inside tool-call arguments reads as one again.
 */
export function plainTagCharacters(json: string): string {
  // Every escape is consumed whole, so the `\\` before `u003c` in a
  // literal backslash followed by "u003c" is never taken for one.
  return json.replace(/\\(u003[cCeE]|[\s\S])/g, (escape: string, body: string) => {
    const code = body.toLowerCase();
    if (code === "u003c") return "<";
    if (code === "u003e") return ">";
    if (body === "/") return "/";
    return escape;
  });
}

/**
 * Where JSON text stops in the middle of an escape (a lone `\`, or `\u`
 * with fewer than four digits), or -1. A stream of JSON text can be cut
 * there, and the escape is only readable with what comes next.
 */
export function incompleteEscapeIndex(json: string): number {
  let at = json.indexOf("\\");
  while (at !== -1) {
    const length = json[at + 1] === "u" ? 6 : 2;
    if (at + length > json.length) return at;
    at = json.indexOf("\\", at + length);
  }
  return -1;
}

/** The same map with each value escaped for use inside a JSON string literal. */
export function escapeForJson(map: RawPIIMap): RawPIIMap {
  return new Map([...map].map(([key, value]) => [key, JSON.stringify(value).slice(1, -1)]));
}

/**
 * Session implementation that wraps an Anonymizer with automatic storage
 */
export class AnonymizerSessionImpl implements AnonymizerSession {
  readonly sessionId: string;

  constructor(
    protected readonly anonymizer: IAnonymizer,
    sessionId: string,
    protected readonly storage: PIIStorageProvider,
    protected readonly keyProvider: KeyProvider
  ) {
    this.sessionId = sessionId;
  }

  async anonymize(
    text: string,
    locale?: string,
    policy?: Partial<AnonymizationPolicy>
  ): Promise<AnonymizationResult> {
    return runExclusive(this.storage, this.sessionId, () =>
      this.anonymizeAndSave(text, locale, policy)
    );
  }

  private async anonymizeAndSave(
    text: string,
    locale?: string,
    policy?: Partial<AnonymizationPolicy>
  ): Promise<AnonymizationResult> {
    // Get the encryption key
    const key = await this.keyProvider.getKey();

    // Load existing PII map for ID reuse (before calling anonymizer)
    const existing = await this.storage.load(this.sessionId);
    let existingPiiMap: RawPIIMap | undefined;
    let createdAt: number;
    let existingEntityCounts: Record<string, number>;

    if (existing !== null) {
      try {
        existingPiiMap = await decryptPIIMap(existing.piiMap, key);
        createdAt = existing.metadata.createdAt;
        existingEntityCounts = existing.metadata.entityCounts;
      } catch (error) {
        // Decryption failed - likely key mismatch
        const isKeyMismatch =
          error instanceof Error &&
          (error.name === "OperationError" ||
            error.message.includes("decrypt"));

        if (isKeyMismatch) {
          throw new Error(
            `Failed to decrypt existing session data for "${this.sessionId}". ` +
              `The encryption key may have changed since this session was created.\n\n` +
              `To fix this, either:\n` +
              `  1. Use the same key that was used to create the session\n` +
              `  2. Delete the old session: await session.delete()\n` +
              `  3. Use a persistent key provider (e.g., ConfigKeyProvider)`
          );
        }
        throw error;
      }
    } else {
      existingPiiMap = undefined;
      createdAt = Date.now();
      existingEntityCounts = {};
    }

    // Call the parent anonymizer with existing PII map for ID reuse
    const result = await this.anonymizer.anonymize(
      text,
      locale,
      policy,
      existingPiiMap
    );

    // Sessions require a PII map (only available in pseudonymize mode)
    if (result.piiMap === undefined) {
      throw new Error(
        "Session anonymize() failed: no PII map returned.\n\n" +
          "This can happen if the anonymizer is in 'anonymize' mode.\n" +
          "Sessions require 'pseudonymize' mode for PII map storage."
      );
    }

    // Decrypt the new PII map
    const newPiiMap = await decryptPIIMap(result.piiMap, key);

    // Merge maps: start with existing (if any), add new entries
    const mergedPiiMap: RawPIIMap = existingPiiMap
      ? new Map<string, string>(existingPiiMap)
      : new Map<string, string>();
    for (const [k, v] of newPiiMap) {
      mergedPiiMap.set(k, v);
    }

    // Merge entity counts
    const mergedEntityCounts = { ...existingEntityCounts };
    for (const [type, count] of Object.entries(result.stats.countsByType)) {
      mergedEntityCounts[type] = (mergedEntityCounts[type] ?? 0) + count;
    }

    // Re-encrypt the merged PII map
    const encryptedMergedMap = await encryptPIIMap(mergedPiiMap, key);

    // Save the merged PII map to storage
    await this.storage.save(this.sessionId, encryptedMergedMap, {
      createdAt,
      entityCounts: mergedEntityCounts,
      modelVersion: result.stats.modelVersion,
    });

    return result;
  }

  async rehydrate(text: string, options?: RehydrateOptions): Promise<string> {
    if (options?.toolCall !== undefined) {
      const restore = await this.toolCallRehydrator({
        name: options.toolCall.name,
        arguments: options.toolCall.arguments ?? text,
      });
      return restore(text);
    }

    // Load from storage
    const stored = await this.storage.load(this.sessionId);
    if (stored === null) {
      throw new Error(
        `No PII map found for session: ${this.sessionId}. ` +
          `Make sure to call anonymize() before rehydrate().`
      );
    }

    // Decrypt the PII map
    const key = await this.keyProvider.getKey();
    const piiMap = await decryptPIIMap(stored.piiMap, key);

    // Rehydrate the text
    return rehydrateText(text, piiMap, false, this.anonymizer.resolvedTagFormat);
  }

  async anonymizeJson<T>(
    value: T,
    locale?: string,
    policy?: Partial<AnonymizationPolicy>,
  ): Promise<T> {
    return walkJson(value, async (s: string) => {
      const result = await this.anonymize(s, locale, policy);
      return result.anonymizedText;
    });
  }

  async rehydrateJson<T>(value: T, options?: RehydrateOptions): Promise<T> {
    if (options?.toolCall !== undefined) {
      const restore = await this.toolCallRehydrator({
        name: options.toolCall.name,
        arguments: options.toolCall.arguments ?? JSON.stringify(value),
      });
      return walkJson(value, (s: string) => Promise.resolve(restore(s)));
    }
    return walkJson(value, (s: string) => this.rehydrate(s));
  }

  /** Whether the anonymizer has credentials configured. */
  get hasCredentials(): boolean {
    return (this.anonymizer.credentialStore?.size ?? 0) > 0;
  }

  /**
   * Returns a function that restores the strings of one tool call's
   * arguments: ordinary PII from this session's map, plus the values of the
   * credentials this call may use. Loads the map once.
   */
  async toolCallRehydrator(
    call: CredentialToolCall,
    options: {
      json?: boolean;
      /** Credentials kept outside the anonymizer, checked like its own. */
      credentials?: readonly CredentialStore[];
    } = {},
  ): Promise<(text: string) => string> {
    const stored = await this.storage.load(this.sessionId);
    const piiMap: RawPIIMap = stored === null
      ? new Map<string, string>()
      : await decryptPIIMap(stored.piiMap, await this.keyProvider.getKey());
    const tagFormat = this.anonymizer.resolvedTagFormat;
    const stores = [this.anonymizer.credentialStore, ...(options.credentials ?? [])]
      .filter((store): store is CredentialStore => store !== undefined && store !== null);
    // In JSON text (raw tool-call arguments), values go into string literals
    // and need escaping, or a quote or backslash in a value breaks the JSON.
    const restoreWith = (map: RawPIIMap): ((text: string) => string) => {
      if (options.json !== true) {
        return (text: string): string => rehydrateText(text, map, false, tagFormat);
      }
      const values = escapeForJson(map);
      // A provider that re-serializes the arguments may have escaped the
      // placeholder's own characters
      return (text: string): string => rehydrateText(plainTagCharacters(text), values, false, tagFormat);
    };
    if (stores.length === 0) {
      return restoreWith(piiMap);
    }
    // Host checks need the real URLs, so restore ordinary PII first.
    const restoredArguments = rehydrateText(
      options.json === true ? plainTagCharacters(call.arguments) : call.arguments, piiMap, false, tagFormat);
    const merged = new Map(piiMap);
    for (const store of stores) {
      for (const [key, value] of store.entriesForToolCall({ name: call.name, arguments: restoredArguments })) {
        merged.set(key, value);
      }
    }
    return restoreWith(merged);
  }

  async load(): Promise<StoredPIIMap | null> {
    return this.storage.load(this.sessionId);
  }

  async delete(): Promise<boolean> {
    return runExclusive(this.storage, this.sessionId, () =>
      this.storage.delete(this.sessionId)
    );
  }

  async exists(): Promise<boolean> {
    return this.storage.exists(this.sessionId);
  }
}
