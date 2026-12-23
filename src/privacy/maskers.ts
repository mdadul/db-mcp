import { createHmac, hkdfSync } from "node:crypto";

import { detectCategoryByValue } from "./detectors.ts";
import type { PiiCategory } from "./policy.ts";

export const MASKED_OBJECT = "[MASKED]";
export const FULLY_MASKED = "********";
/** Hex characters kept from an HMAC digest when hashing a value. */
const HASH_HEX_CHARS = 20;

function maskWords(value: string): string {
  const words = value.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "***";
  const masked = words.slice(0, 6).map((word) => `${[...word][0] ?? ""}***`);
  return words.length > 6 ? `${masked.join(" ")} …` : masked.join(" ");
}

export function maskEmail(value: string): string {
  const at = value.lastIndexOf("@");
  if (at <= 0) return maskWords(value);
  return `${[...value][0]}***${value.slice(at)}`;
}

export function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.length < 6) return "***";
  const international = value.trim().startsWith("+");
  const keepStart = digits.slice(0, Math.min(international ? 4 : 3, digits.length - 6));
  return `${international ? "+" : ""}${keepStart}****${digits.slice(-2)}`;
}

function maskTail(value: string, keep: number): string {
  const compact = value.replace(/[\s-]/g, "");
  if (compact.length <= keep + 2) return "****";
  return `****${compact.slice(-keep)}`;
}

/** Category-aware partial mask. Keeps just enough shape for an agent to reason about the value. */
export function maskString(value: string, category: PiiCategory | null): string {
  const effective = category ?? detectCategoryByValue(value);
  switch (effective) {
    case "email":
      return maskEmail(value);
    case "phone":
      return maskPhone(value);
    case "financial":
      return maskTail(value, 4);
    case "national_id":
      return maskTail(value, 2);
    case "password":
    case "token":
      return FULLY_MASKED;
    default:
      return maskWords(value);
  }
}

export function maskValue(value: unknown, category: PiiCategory | null): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "object") return MASKED_OBJECT;
  return maskString(String(value), category);
}

/**
 * Value for a blocked column or field. Blocked data is never filtered or computed on, but when an
 * AI client selects it, it is returned in its category's mask (card numbers keep their last four
 * digits, secrets become ********) so the result keeps its shape. Data with no known category is
 * fully hidden.
 */
export function blockValue(value: unknown, category: PiiCategory | null): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "object") return MASKED_OBJECT;
  return category ? maskString(String(value), category) : FULLY_MASKED;
}

let hashKey: Buffer | null = null;

/**
 * Keyed hash: an install-specific HMAC key derived from ENCRYPTION_KEY (kept in the OS keychain),
 * so low-entropy values such as phone numbers cannot be recovered by hashing every candidate.
 * The same value hashes the same way across queries, which keeps joins and grouping usable.
 */
function getHashKey(): Buffer {
  if (hashKey) return hashKey;
  const secret = process.env.ENCRYPTION_KEY;
  if (!secret) throw new Error("ENCRYPTION_KEY environment variable is required");
  hashKey = Buffer.from(
    hkdfSync("sha256", Buffer.from(secret, "hex"), Buffer.alloc(0), "db-mcp/privacy-hash/v1", 32),
  );
  return hashKey;
}

export function hashString(value: string): string {
  return `hmac:${createHmac("sha256", getHashKey()).update(value).digest("hex").slice(0, HASH_HEX_CHARS)}`;
}

export function hashValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  return hashString(typeof value === "object" ? JSON.stringify(value) : String(value));
}
