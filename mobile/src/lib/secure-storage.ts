import * as SecureStore from "expo-secure-store";

/**
 * Supabase auth storage backed by the platform keystore (iOS Keychain /
 * Android Keystore via expo-secure-store) instead of AsyncStorage, which is
 * unencrypted on-device storage. Only auth session material goes here;
 * non-sensitive caches (catalogue, cart, profile snapshot) stay in
 * AsyncStorage.
 *
 * SecureStore rejects values larger than ~2 KB (2048 bytes) and a Supabase
 * session JSON is usually larger than that, so values are split into chunks:
 *
 *   <key>.__meta      JSON manifest: { v, chunks, length, hash }
 *   <key>.__chunk.0   chunk 0 (<= 1800 UTF-8 bytes)
 *   <key>.__chunk.1   chunk 1
 *   ...
 *
 * The manifest is written last and verified (length + hash) on read, so a
 * torn write (app killed mid-update) reads back as "no session" and the user
 * simply signs in again, instead of Supabase choking on corrupt JSON.
 *
 * NOTE (migration): sessions previously stored in AsyncStorage are not read
 * from here, so existing users will need to sign in once after updating to a
 * build with this adapter. The old AsyncStorage copies are purged on launch
 * (see supabase.ts) so no plaintext tokens are left behind.
 */

// Stay comfortably under SecureStore's 2048-byte value limit.
const MAX_CHUNK_BYTES = 1800;
// Sanity cap so a corrupt manifest can't trigger hundreds of keystore reads.
const MAX_CHUNKS = 512;

// Tokens should not migrate to a new device via backup/restore.
const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY
};

type Manifest = { v: 1; chunks: number; length: number; hash: string };

/** SecureStore keys may only contain alphanumerics, `.`, `-` and `_`. */
function sanitizeKey(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]/g, "_");
}

function metaKey(key: string): string {
  return `${key}.__meta`;
}

function chunkKey(key: string, index: number): string {
  return `${key}.__chunk.${index}`;
}

/** UTF-8 byte length of a single code point. */
function utf8ByteLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/** Split into chunks of at most MAX_CHUNK_BYTES UTF-8 bytes each. */
function splitIntoChunks(value: string): string[] {
  if (value.length === 0) return [""];
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  // Iterating a string yields code points, so surrogate pairs stay intact.
  for (const char of value) {
    const bytes = utf8ByteLength(char.codePointAt(0) ?? 0);
    if (currentBytes + bytes > MAX_CHUNK_BYTES && current.length > 0) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    current += char;
    currentBytes += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** FNV-1a hash, hex-encoded. Detects torn/corrupt chunk sets; not a MAC. */
function hashValue(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

async function readManifest(key: string): Promise<Manifest | null> {
  const raw = await SecureStore.getItemAsync(metaKey(key), OPTIONS);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Manifest>;
    if (
      parsed.v !== 1 ||
      typeof parsed.chunks !== "number" ||
      !Number.isInteger(parsed.chunks) ||
      parsed.chunks < 1 ||
      parsed.chunks > MAX_CHUNKS ||
      typeof parsed.length !== "number" ||
      typeof parsed.hash !== "string"
    ) {
      return null;
    }
    return parsed as Manifest;
  } catch {
    return null;
  }
}

async function getItemInternal(key: string): Promise<string | null> {
  const manifest = await readManifest(key);
  if (!manifest) {
    // No manifest: fall back to a value stored unchunked under the bare key
    // (e.g. by an earlier build). Returns null when nothing is stored.
    return SecureStore.getItemAsync(key, OPTIONS);
  }
  const parts = await Promise.all(
    Array.from({ length: manifest.chunks }, (_, index) =>
      SecureStore.getItemAsync(chunkKey(key, index), OPTIONS)
    )
  );
  if (parts.some((part) => part === null)) return null;
  const value = parts.join("");
  if (value.length !== manifest.length || hashValue(value) !== manifest.hash) {
    return null;
  }
  return value;
}

async function setItemInternal(key: string, value: string): Promise<void> {
  const previous = await readManifest(key);
  const chunks = splitIntoChunks(value);
  for (let index = 0; index < chunks.length; index += 1) {
    await SecureStore.setItemAsync(chunkKey(key, index), chunks[index], OPTIONS);
  }
  const manifest: Manifest = {
    v: 1,
    chunks: chunks.length,
    length: value.length,
    hash: hashValue(value)
  };
  // Manifest last: until it lands, readers still see the previous manifest
  // and reject the half-written chunks on hash mismatch.
  await SecureStore.setItemAsync(metaKey(key), JSON.stringify(manifest), OPTIONS);
  // Drop leftovers from a previously longer value, plus any unchunked copy.
  if (previous && previous.chunks > chunks.length) {
    for (let index = chunks.length; index < previous.chunks; index += 1) {
      await SecureStore.deleteItemAsync(chunkKey(key, index), OPTIONS);
    }
  }
  await SecureStore.deleteItemAsync(key, OPTIONS);
}

async function removeItemInternal(key: string): Promise<void> {
  const manifest = await readManifest(key);
  if (manifest) {
    for (let index = 0; index < manifest.chunks; index += 1) {
      await SecureStore.deleteItemAsync(chunkKey(key, index), OPTIONS);
    }
  }
  await SecureStore.deleteItemAsync(metaKey(key), OPTIONS);
  await SecureStore.deleteItemAsync(key, OPTIONS);
}

// Serialize all operations: the primary and read Supabase clients share this
// adapter, and interleaved chunk writes for one key would corrupt the value.
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = queue.then(operation, operation);
  // Keep the chain alive after a failure; the caller still sees the error.
  queue = result.catch(() => undefined);
  return result;
}

// SecureStore has no "list keys" API, so remember every key Supabase asks
// about. getSession() on launch touches the session key, which is what makes
// clearSupabaseSecureStorage() below able to wipe it on sign-out.
const knownKeys = new Set<string>();

/** Storage adapter in the shape @supabase/supabase-js expects. */
export const supabaseSecureStorage = {
  getItem(key: string): Promise<string | null> {
    const safeKey = sanitizeKey(key);
    knownKeys.add(safeKey);
    return enqueue(() => getItemInternal(safeKey));
  },
  setItem(key: string, value: string): Promise<void> {
    const safeKey = sanitizeKey(key);
    knownKeys.add(safeKey);
    return enqueue(() => setItemInternal(safeKey, value));
  },
  removeItem(key: string): Promise<void> {
    const safeKey = sanitizeKey(key);
    knownKeys.add(safeKey);
    return enqueue(async () => {
      await removeItemInternal(safeKey);
      knownKeys.delete(safeKey);
    });
  }
};

/**
 * Remove every auth entry this adapter has seen (session, PKCE verifier, and
 * the read client's copies). Used as the sign-out safety net for when the
 * Supabase sign-out request itself was slow or failed.
 */
export async function clearSupabaseSecureStorage(): Promise<void> {
  const keys = Array.from(knownKeys);
  await enqueue(async () => {
    for (const key of keys) {
      await removeItemInternal(key);
      knownKeys.delete(key);
    }
  });
}
