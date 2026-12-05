// Privacy policy constants shared by the server engine and the desktop UI.
// No runtime dependencies, so the client can import it through the @server alias.

export const PRIVACY_MODES = ["strict", "balanced", "full"] as const;
export type PrivacyMode = (typeof PRIVACY_MODES)[number];

export const PII_CATEGORIES = [
  "email",
  "phone",
  "password",
  "token",
  "national_id",
  "financial",
  "address",
  "name",
] as const;
export type PiiCategory = (typeof PII_CATEGORIES)[number];

/** Ordered from least to most restrictive. */
export const COLUMN_ACTIONS = ["allow", "mask", "hash", "block"] as const;
export type ColumnAction = (typeof COLUMN_ACTIONS)[number];

export const CATEGORY_LABELS: Record<PiiCategory, string> = {
  email: "Email address",
  phone: "Phone number",
  password: "Password or password hash",
  token: "API key, token or secret",
  national_id: "National ID, SSN or passport",
  financial: "Card or bank account number",
  address: "Postal or IP address",
  name: "Person name",
};

/** Default action per category for each mode. Category overrides and column rules win. */
export const MODE_CATEGORY_DEFAULTS: Record<PrivacyMode, Record<PiiCategory, ColumnAction>> = {
  strict: {
    email: "mask",
    phone: "mask",
    password: "block",
    token: "block",
    national_id: "block",
    financial: "block",
    address: "mask",
    name: "mask",
  },
  balanced: {
    email: "mask",
    phone: "mask",
    password: "block",
    token: "block",
    national_id: "mask",
    financial: "mask",
    address: "mask",
    name: "allow",
  },
  full: {
    email: "allow",
    phone: "allow",
    password: "allow",
    token: "allow",
    national_id: "allow",
    financial: "allow",
    address: "allow",
    name: "allow",
  },
};

export const LIMIT_BOUNDS = {
  maxRows: { min: 1, max: 1000, default: 1000 },
  maxResponseBytes: { min: 1024, max: 10 * 1024 * 1024, default: 1024 * 1024 },
  timeoutMs: { min: 1000, max: 120_000, default: 10_000 },
} as const;

/**
 * Timeout requested by a caller (for example an MCP tool's timeout_ms), clamped to the range the
 * global policy allows. Falls back to the policy's timeout when no value is requested.
 */
export function clampTimeoutMs(requested: number | undefined, policyDefault: number): number {
  const { min, max } = LIMIT_BOUNDS.timeoutMs;
  return Math.min(Math.max(requested ?? policyDefault, min), max);
}

/** Maximum manual column rules in the global policy. */
export const MAX_COLUMN_RULES = 500;

/** Maximum hidden tables in the global policy. */
export const MAX_HIDDEN_TABLES = 500;

/** Summary stored in query_logs.privacy_summary and shown in Activity. Never contains row values. */
export interface PrivacyAuditSummary {
  masked_columns: string[];
  hashed_columns: string[];
  blocked_columns: string[];
  masked_values: number;
  value_detections: Partial<Record<PiiCategory, number>>;
  blocked_nested_fields: number;
  truncated_by: "rows" | "response_size" | null;
  /** True when the policy rejected the query before it ran. */
  rejected: boolean;
}

/**
 * What each category matches, shown in the privacy settings. Keep in sync with detectors.ts:
 * column examples must be detected by detectCategoryByName, and `values` only lists patterns
 * that VALUE_DETECTORS actually recognize (null when detection is by column name only).
 */
export const CATEGORY_EXAMPLES: Record<PiiCategory, { columns: string[]; values: string | null }> =
  {
    email: { columns: ["email", "contact_email", "emailAddress"], values: "name@example.com" },
    phone: { columns: ["phone", "mobile_number", "fax"], values: "+8801712345678, (555) 123-4567" },
    password: {
      columns: ["password", "password_hash", "passcode"],
      values: "bcrypt and argon2 hashes",
    },
    token: {
      columns: ["api_key", "refresh_token", "client_secret"],
      values: "sk_live_…, JWTs, AWS and GitHub keys",
    },
    national_id: {
      columns: ["ssn", "national_id", "tax_id", "passport_number"],
      values: "123-45-6789",
    },
    financial: {
      columns: ["card_number", "iban", "bank_account_number"],
      values: "card numbers that pass the Luhn check, IBANs",
    },
    address: { columns: ["street_address", "postcode", "ip_address"], values: null },
    name: { columns: ["first_name", "last_name", "full_name"], values: null },
  };
