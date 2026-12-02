import type { PiiCategory } from "./policy.ts";

// ---------------------------------------------------------------------------
// Column-name detection
// ---------------------------------------------------------------------------

/** Splits camelCase, snake_case, kebab-case and dotted names into lowercase words. */
export function nameSegments(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * A trailing word that makes the column describe the value rather than hold it:
 * password_updated_at, email_verified, token_count, phone_type.
 */
const METADATA_SUFFIXES = new Set([
  "at",
  "on",
  "date",
  "time",
  "timestamp",
  "count",
  "counts",
  "total",
  "type",
  "kind",
  "status",
  "state",
  "enabled",
  "verified",
  "confirmed",
  "expires",
  "expiry",
  "expiration",
  "length",
  "len",
  "limit",
  "limits",
  "flag",
  "format",
  "template",
  "sent",
  "changed",
  "updated",
  "created",
  "required",
  "policy",
  "attempts",
  "strength",
  "version",
  "provider",
  "source",
  "label",
  "preference",
  "preferences",
  "optin",
  "opted",
  "visibility",
  "visible",
  "domain",
  "usage",
  "used",
  "ttl",
]);

/** Leading words that make the column a boolean or a measure: is_email, has_phone, num_tokens. */
const METADATA_PREFIXES = new Set([
  "is",
  "has",
  "can",
  "should",
  "allow",
  "num",
  "count",
  "total",
  "max",
  "min",
  "avg",
]);

/** Columns that hold a foreign key to the PII record rather than the PII value. */
const ID_SUFFIXES = new Set(["id", "ids", "uuid", "key_id", "fk"]);

const TOKEN_WORDS = new Set([
  "token",
  "tokens",
  "secret",
  "secrets",
  "apikey",
  "jwt",
  "otp",
  "totp",
  "hotp",
  "credential",
  "credentials",
  "bearer",
  "privatekey",
  "accesskey",
  "secretkey",
  "clientsecret",
  "accesstoken",
  "refreshtoken",
  "authtoken",
  "sessiontoken",
]);
const KEY_QUALIFIERS = new Set([
  "api",
  "private",
  "access",
  "secret",
  "signing",
  "encryption",
  "session",
]);

const PASSWORD_WORDS = new Set(["password", "passwd", "pwd", "passcode", "passphrase", "pin"]);

const FINANCIAL_WORDS = new Set([
  "cvv",
  "cvv2",
  "cvc",
  "iban",
  "ccnum",
  "ccn",
  "creditcard",
  "cardnumber",
  "debitcard",
]);
const FINANCIAL_COMPACT = [
  "cardnumber",
  "creditcard",
  "debitcard",
  "ccnumber",
  "accountnumber",
  "routingnumber",
];
const NUMBER_WORDS = new Set(["number", "no", "num", "nr"]);

const NATIONAL_ID_WORDS = new Set([
  "ssn",
  "nid",
  "nin",
  "passport",
  "aadhaar",
  "aadhar",
  "nric",
  "cpf",
  "tin",
  "nationalid",
  "taxid",
]);
const NATIONAL_ID_COMPACT = [
  "nationalid",
  "nationalidentity",
  "taxid",
  "socialsecurity",
  "passportnumber",
  "passportno",
  "driverlicense",
  "driverslicense",
  "drivinglicense",
  "driverlicence",
  "driverslicence",
  "drivinglicence",
];

const PHONE_WORDS = new Set([
  "phone",
  "phones",
  "mobile",
  "cell",
  "cellphone",
  "telephone",
  "tel",
  "msisdn",
  "fax",
  "whatsapp",
]);

const ADDRESS_WORDS = new Set([
  "address",
  "addresses",
  "addr",
  "street",
  "postcode",
  "postal",
  "zip",
  "zipcode",
  "ip",
]);

const NAME_COMPACT_SUFFIXES = [
  "firstname",
  "lastname",
  "fullname",
  "surname",
  "givenname",
  "familyname",
  "middlename",
  "maidenname",
  "legalname",
  "displayname",
  "contactname",
  "customername",
  "patientname",
  "personname",
  "employeename",
];

/**
 * Infers the PII category a column holds from its name alone. Returns null for ordinary
 * columns. Bare "name" is not treated as a person name: products and tables have names too.
 */
export function detectCategoryByName(columnName: string): PiiCategory | null {
  // For dotted paths (MongoDB fields, JSON keys) the last key names the value.
  const key = columnName.includes(".")
    ? columnName.slice(columnName.lastIndexOf(".") + 1)
    : columnName;
  const words = nameSegments(key);
  const first = words[0];
  const last = words.at(-1);
  if (first === undefined || last === undefined) return null;
  if (METADATA_PREFIXES.has(first) && words.length > 1) return null;
  if (METADATA_SUFFIXES.has(last) && words.length > 1) return null;

  const set = new Set(words);
  const compact = words.join("");
  const endsWithId = ID_SUFFIXES.has(last) && words.length > 1;

  if (!endsWithId) {
    if ([...PASSWORD_WORDS].some((word) => set.has(word)) || /passw(or)?d/.test(compact))
      return "password";
    if (
      [...TOKEN_WORDS].some((word) => set.has(word)) ||
      (set.has("key") && words.some((word) => KEY_QUALIFIERS.has(word))) ||
      (set.has("auth") && (set.has("code") || set.has("key")))
    )
      return "token";
  }

  // National IDs are the one category where a trailing "id" is the value itself (tax_id).
  if (
    [...NATIONAL_ID_WORDS].some((word) => set.has(word)) ||
    NATIONAL_ID_COMPACT.some((word) => compact.includes(word)) ||
    (set.has("national") && set.has("id"))
  )
    return "national_id";

  if (endsWithId) return null;

  const hasNumberWord = words.some((word) => NUMBER_WORDS.has(word));
  if (
    [...FINANCIAL_WORDS].some((word) => set.has(word)) ||
    FINANCIAL_COMPACT.some((word) => compact.includes(word)) ||
    ((set.has("card") || set.has("account") || set.has("acct")) && hasNumberWord) ||
    (set.has("bank") && set.has("account")) ||
    (set.has("routing") && hasNumberWord) ||
    (set.has("sort") && set.has("code"))
  )
    return "financial";

  if (
    set.has("email") ||
    set.has("emails") ||
    compact.includes("email") ||
    (set.has("mail") && last !== "server")
  )
    return "email";
  if ([...PHONE_WORDS].some((word) => set.has(word)) || compact.includes("phone")) return "phone";
  if ([...ADDRESS_WORDS].some((word) => set.has(word)) || compact.includes("address"))
    return "address";
  if (NAME_COMPACT_SUFFIXES.some((suffix) => compact.endsWith(suffix))) return "name";
  return null;
}

// ---------------------------------------------------------------------------
// Value detection: high-precision patterns only. Names and addresses have no
// reliable value pattern, so they are detected by column name or manual rules.
// ---------------------------------------------------------------------------

export interface ValueDetector {
  category: PiiCategory;
  pattern: RegExp;
  /** Extra check on a match, e.g. Luhn for card numbers. */
  validate?: (match: string) => boolean;
}

function digitsOf(value: string): string {
  return value.replace(/\D/g, "");
}

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digits.charCodeAt(index) - 48;
    if (digit < 0 || digit > 9) return false;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}

function ibanValid(value: string): boolean {
  const compact = value.replace(/\s/g, "").toUpperCase();
  if (compact.length < 15 || compact.length > 34) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const code = char.charCodeAt(0);
    const chunk = code >= 65 && code <= 90 ? String(code - 55) : char;
    for (const digit of chunk) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

function cardValid(match: string): boolean {
  const digits = digitsOf(match);
  if (digits.length < 13 || digits.length > 19) return false;
  // Card networks start with 2-6. Without separators only 15/16-digit runs count, so
  // epoch-millisecond timestamps and snowflake IDs are not mistaken for cards.
  if (!/^[2-6]/.test(digits)) return false;
  const separated = /[\s-]/.test(match);
  if (!separated && digits.length !== 15 && digits.length !== 16) return false;
  return luhnValid(digits);
}

function phoneValid(match: string): boolean {
  const count = digitsOf(match).length;
  return count >= 8 && count <= 15;
}

/** Order matters: secrets first, so an email inside a token is not masked separately. */
export const VALUE_DETECTORS: readonly ValueDetector[] = [
  {
    category: "token",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  },
  {
    category: "token",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  { category: "token", pattern: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g },
  { category: "token", pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/g },
  { category: "token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g },
  { category: "token", pattern: /\bgithub_pat_[A-Za-z0-9_]{30,}/g },
  { category: "token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { category: "token", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { category: "token", pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { category: "token", pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g },
  { category: "password", pattern: /\$2[abxy]?\$\d{2}\$[./A-Za-z0-9]{53}/g },
  { category: "password", pattern: /\$argon2(?:id|i|d)\$[^\s"',]+/g },
  { category: "password", pattern: /\$[56]\$(?:rounds=\d+\$)?[^\s$]{1,16}\$[./A-Za-z0-9]{43,86}/g },
  { category: "password", pattern: /\bpbkdf2_sha(?:1|256|512)\$\d+\$[^\s$]+\$[^\s"',]+/g },
  {
    category: "email",
    pattern:
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
  },
  { category: "financial", pattern: /\b\d(?:[ -]?\d){12,18}\b/g, validate: cardValid },
  {
    category: "financial",
    pattern: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g,
    validate: ibanValid,
  },
  { category: "national_id", pattern: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g },
  {
    category: "phone",
    pattern: /(?<![\w+])\+\d{1,3}(?:[\s.-]?\(?\d{1,4}\)?){2,5}(?![\w])/g,
    validate: phoneValid,
  },
  {
    category: "phone",
    pattern: /(?<!\w)\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?!\w)/g,
    validate: phoneValid,
  },
];

/** Categories with a value detector. Others rely on column names and rules. */
export const VALUE_DETECTABLE = new Set<PiiCategory>(VALUE_DETECTORS.map((d) => d.category));

/** Classifies a whole value, for choosing a mask format. */
export function detectCategoryByValue(value: string): PiiCategory | null {
  for (const detector of VALUE_DETECTORS) {
    detector.pattern.lastIndex = 0;
    const match = detector.pattern.exec(value);
    detector.pattern.lastIndex = 0;
    if (match && (!detector.validate || detector.validate(match[0]))) return detector.category;
  }
  return null;
}
