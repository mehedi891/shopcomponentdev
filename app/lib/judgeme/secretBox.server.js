/**
 * Encrypts secrets of other services (access tokens merchants gave us) before they are saved, so a copy of the database
 * alone doesn't give access to a merchant's account there.
 *
 * AES-256-GCM with a random IV per value, stored as `v1.<iv>.<auth tag>.<ciphertext>`, each part base64url. The key is
 * INTEGRATION_TOKEN_KEY: 32 random bytes as 64 hex characters. Changing it makes the saved tokens unreadable, and every
 * connected store then has to connect again.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

/** The key as bytes, or null when it isn't 64 hex characters. @returns {Buffer | null} */
export function parseSecretKey(hex) {
  const value = hex?.trim() ?? "";
  return /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, "hex") : null;
}

export function encryptSecret(plain, key) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [VERSION, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

/** Throws when the value was changed, or was encrypted with another key. */
export function decryptSecret(stored, key) {
  const [version, iv, tag, encrypted] = stored.split(".");
  if (version !== VERSION || !iv || !tag || !encrypted) throw new Error("The saved secret has an unknown format");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), { authTagLength: AUTH_TAG_BYTES });
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8");
}
