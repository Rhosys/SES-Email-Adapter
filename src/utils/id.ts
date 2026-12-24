import { v7 as uuidv7 } from "uuid";
import shortUuid from "short-uuid";
import { createHash, randomBytes } from "node:crypto";

// Digits < uppercase < lowercase, matching ASCII byte order, so that plain string
// comparison (e.g. DynamoDB sort-key comparison) of the encoded body preserves the
// chronological order encoded in UUIDv7's leading timestamp bits. The preset
// `flickrBase58` alphabet orders lowercase before uppercase, which does NOT match
// ASCII order and silently breaks time-sortability.
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const translator = shortUuid.createTranslator(BASE58_ALPHABET);

const BASE58_SET = new Set(BASE58_ALPHABET);

function checkCharsFor(encoded: string): string {
  const hash = createHash("sha256").update(encoded).digest("hex");
  return hash.split("").filter(c => BASE58_SET.has(c)).slice(0, 3).join("");
}

export function generateId(prefix: string): string {
  const uuid = uuidv7();
  const encoded = translator.fromUUID(uuid);
  return `${prefix}${encoded}${checkCharsFor(encoded)}`;
}

/**
 * Derive a thread id deterministically from the signal that creates the thread, so that
 * reprocessing a quarantined signal (which re-runs the full ingest pipeline) always lands
 * on the same thread id instead of minting a fresh vacant thread on every retry. The
 * encoded body — and therefore its checksum — is shared with the signal id; only the prefix
 * differs, so `validateId(derived, "thr-")` holds.
 */
export function deriveThreadIdFromSignalId(signalId: string): string {
  const encoded = signalId.slice("sgn-".length, -3);
  return `thr-${encoded}${checkCharsFor(encoded)}`;
}

function base58Encode(bytes: Buffer): string {
  let value = BigInt(`0x${bytes.toString("hex")}`);
  let encoded = "";
  while (value > 0n) {
    encoded = BASE58_ALPHABET[Number(value % 58n)]! + encoded;
    value /= 58n;
  }
  return encoded;
}

/**
 * A deterministic id for something identified by several values, so every message about the same
 * thing resolves to the same DynamoDB key. Parts are joined with NUL because hashing the plain
 * concatenation would make ["ab", "c"] and ["a", "bc"] the same id.
 */
export function deriveIdFromParts(prefix: string, parts: string[]): string {
  const encoded = base58Encode(createHash("sha256").update(parts.join("\0")).digest());
  return `${prefix}${encoded}${checkCharsFor(encoded)}`;
}

export function validateId(id: string, prefix: string): boolean {
  if (!id.startsWith(prefix)) return false;
  const body = id.slice(prefix.length);

  // Body must be at least 4 chars (at least 1 char encoded + 3 check chars)
  if (body.length <= 3) return false;

  const encoded = body.slice(0, -3);
  const checkChars = body.slice(-3);

  // Recompute check chars
  const hash = createHash("sha256").update(encoded).digest("hex");
  const expectedCheckChars = hash.split("").filter(c => BASE58_SET.has(c)).slice(0, 3).join("");

  return checkChars === expectedCheckChars;
}

// ---------------------------------------------------------------------------
// Account IDs — different generation algorithm (lowercase alphanumeric + SHA-256 base64 check)
// ---------------------------------------------------------------------------

const ACCOUNT_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const ACCOUNT_ID_ALPHABET_SET = new Set(ACCOUNT_ID_ALPHABET);

export function generateAccountId(): string {
  const bytes = randomBytes(10);
  let rawId = "";
  for (let i = 0; i < 10; i++) {
    rawId += ACCOUNT_ID_ALPHABET[bytes[i]! % ACCOUNT_ID_ALPHABET.length];
  }
  const checkBits = createHash("sha256").update(rawId).digest("base64")
    .replace(/[^abcdefghijklmnopqrstuvwxyz0123456789]/g, "")
    .slice(0, 3);
  return `acc-${rawId}${checkBits}`;
}

export function validateAccountId(id: string): boolean {
  const prefix = "acc-";
  if (!id.startsWith(prefix)) return false;
  const body = id.slice(prefix.length);

  // Body should be 13 chars: 10 random + 3 check
  if (body.length !== 13) return false;

  // All chars must be lowercase alphanumeric
  for (const c of body) {
    if (!ACCOUNT_ID_ALPHABET_SET.has(c)) return false;
  }

  const rawId = body.slice(0, 10);
  const checkBits = body.slice(10);

  // Recompute check chars
  const expectedCheckBits = createHash("sha256").update(rawId).digest("base64")
    .replace(/[^abcdefghijklmnopqrstuvwxyz0123456789]/g, "")
    .slice(0, 3);

  return checkBits === expectedCheckBits;
}
