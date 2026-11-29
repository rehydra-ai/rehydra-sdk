/**
 * Connection String Recognizer
 * Detects database/service URIs with embedded credentials
 */

import { createRegexRecognizer } from "../base.js";
import { PIIType } from "../../types/index.js";

const PLACEHOLDER_PASSWORDS = new Set([
  "password", "pass", "changeme", "secret", "xxx", "yyy",
  "your-password", "your_password", "example", "<password>",
]);

// What follows the "@": host, port, path and query. It ends at whitespace, at
// a quote or angle bracket around the string, and before punctuation that
// closes a sentence or a bracket. Taking the closing quote of a JSON string
// along left the JSON without it and gave the same string another placeholder
// there than in an env file.
const AFTER_AT = "[^\\s\"'`<>]*[^\\s\"'`<>.,;:!?)\\]}]";

export const connectionStringRecognizer = createRegexRecognizer({
  type: PIIType.CONNECTION_STRING,
  name: "Connection String",
  defaultConfidence: 0.93,
  patterns: [
    // postgres://user:password@host/db
    new RegExp(`\\b(?:postgres(?:ql)?|mysql|mariadb):\\/\\/[^\\s:]+:[^\\s@]+@${AFTER_AT}`, "g"),
    // mongodb+srv://user:password@host/db
    new RegExp(`\\bmongodb(?:\\+srv)?:\\/\\/[^\\s:]+:[^\\s@]+@${AFTER_AT}`, "g"),
    // redis://user:password@host:port or redis://:password@host:port
    new RegExp(`\\brediss?:\\/\\/(?:[^\\s:]*:)?[^\\s@]+@${AFTER_AT}`, "g"),
    // amqp://user:password@host:port
    new RegExp(`\\bamqps?:\\/\\/[^\\s:]+:[^\\s@]+@${AFTER_AT}`, "g"),
  ],
  validate(match: string): boolean {
    // Extract password portion (between first : after // and @)
    const credMatch = match.match(/:\/\/[^:]*:([^@]+)@/);
    if (credMatch === null) return false;

    const password = credMatch[1]!;
    // Reject placeholder passwords
    if (PLACEHOLDER_PASSWORDS.has(password.toLowerCase())) return false;
    // Reject very short passwords (likely placeholders)
    if (password.length < 4) return false;

    return true;
  },
});
