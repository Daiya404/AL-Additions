import { createCoreLogger, store } from '../utils/helpers';
import { ROWS, TYPES, PREFIX } from './settings';
import { promptPasswordModal } from './passwordModal';
import { getAccountSecretKeys } from '../core/accounts';
import { CoreHooks } from '../core/bus';
import { ANILIST_SESSION_KEYS } from '../types';

const settingsLog = createCoreLogger('settings');

export const BACKUP_VERSION = 1;
export const BACKUP_FILENAME = 'al-additions.settings';

/** Binary magic header `"ALAS"` for unencrypted deflate-raw v1 backups. */
export const MAGIC_PLAIN = new Uint8Array([0x41, 0x4c, 0x41, 0x53]);
/** Binary magic header `"ALAE"` for PBKDF2 + AES-GCM encrypted deflate-raw v1 backups. */
export const MAGIC_ENCRYPTED = new Uint8Array([0x41, 0x4c, 0x41, 0x45]);
export const FORMAT_VERSION = 1;
export const SALT_LENGTH = 16;
export const IV_LENGTH = 12;

/** Base64-encoded cryptographic envelope used by legacy JSON encrypted backups. */
export interface CryptoEnvelope {
  salt: string;
  iv: string;
  ciphertext: string;
}

/** Legacy JSON backup schema (v1). */
export interface BackupPayloadV1 {
  version: 1;
  encrypted: boolean;
  exportedAt: number;
  data?: Record<string, any>;
  crypto?: CryptoEnvelope;
}

/** Summary of applied settings and credentials returned by `importBackup` / `applyVersion1Settings`. */
export interface ImportResult {
  applied: number;
  secretsApplied: number;
  cancelled?: boolean;
}

const PBKDF2_ITERATIONS = 100_000;

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

function isPlainObject(value: unknown): value is Record<string, any> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Rejects non-plain-object roots and unsupported backup schema versions.
 *
 * @param payload Parsed backup payload candidate.
 */
function validateBackupPayloadEnvelope(payload: unknown): asserts payload is Record<string, any> {
  if (!isPlainObject(payload)) {
    throw new Error('Invalid backup file: root must be an object.');
  }

  if (typeof payload.version === 'number' && payload.version !== 1) {
    throw new Error(
      `Unsupported backup version: ${payload.version}. This version of AL Additions only supports version 1.`
    );
  }
}

/**
 * Extracts the settings map from a parsed backup payload.
 * When `version` or `data` is present, requires `data` to be a plain object instead of falling back
 * to the outer envelope (so `{ version: 1, data: null }` is rejected).
 *
 * @param payload Parsed backup JSON root.
 * @returns Settings data map.
 */
function extractBackupPayloadData(payload: unknown): Record<string, any> {
  validateBackupPayloadEnvelope(payload);

  if (hasOwn(payload, 'version') || hasOwn(payload, 'data')) {
    if (!isPlainObject(payload.data)) {
      throw new Error('Backup data is invalid or empty.');
    }
    return payload.data;
  }

  return payload;
}

// Validate account secret values generically: `*_at` timestamps are finite numbers >= 0; tokens are non-empty strings.
function isValidSecretValue(key: string, value: unknown): boolean {
  if (key.endsWith('_at')) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
  }
  return typeof value === 'string' && value.trim().length > 0;
}

function collectBackupData(includeSecrets: boolean, overrides?: Record<string, any>): Record<string, any> {
  const data: Record<string, any> = {};

  for (const r of Object.values(ROWS)) {
    const rawVal = overrides && hasOwn(overrides, r.key) ? overrides[r.key] : store.get(PREFIX + r.key, r.def);
    data[r.key] = rawVal;
  }

  if (includeSecrets) {
    for (const key of getAccountSecretKeys()) {
      const val = store.get(key, undefined);
      if (val !== undefined && val !== null) {
        data[key] = val;
      }
    }
  }

  return data;
}

function matchesMagic(bytes: Uint8Array, magic: Uint8Array): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const len = bytes.byteLength;
  // Chunk `fromCharCode.apply` in 8 KiB slices to avoid call-stack limits on large buffers.
  for (let i = 0; i < len; i += 8192) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192) as any);
  }
  return btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveAesKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const baseKey = await window.crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return window.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as unknown as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    baseKey,
    {
      name: 'AES-GCM',
      length: 256
    },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypts `plaintext` with a random 16-byte salt, 12-byte IV, PBKDF2-SHA256 (100k iterations), and AES-256-GCM.
 *
 * @param plaintext UTF-8 string to encrypt.
 * @param password Passphrase used to derive the AES key.
 * @returns Base64-encoded cryptographic envelope.
 */
export async function encryptData(plaintext: string, password: string): Promise<CryptoEnvelope> {
  const salt = window.crypto.getRandomValues(new Uint8Array(16));
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(password, salt);
  const enc = new TextEncoder();
  const ciphertextBuffer = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource },
    key,
    enc.encode(plaintext)
  );
  return {
    salt: uint8ToBase64(salt),
    iv: uint8ToBase64(iv),
    ciphertext: uint8ToBase64(new Uint8Array(ciphertextBuffer))
  };
}

/**
 * Decrypts a base64 `CryptoEnvelope` produced by `encryptData`.
 *
 * @param cryptoData Envelope containing base64 `salt`, `iv`, and `ciphertext`.
 * @param password Passphrase used during encryption.
 * @returns Decrypted UTF-8 plaintext.
 */
export async function decryptData(cryptoData: CryptoEnvelope, password: string): Promise<string> {
  const salt = base64ToUint8(cryptoData.salt);
  const iv = base64ToUint8(cryptoData.iv);
  const ciphertext = base64ToUint8(cryptoData.ciphertext);
  const key = await deriveAesKey(password, salt);
  const decryptedBuffer = await window.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource },
    key,
    ciphertext as unknown as BufferSource
  );
  return new TextDecoder().decode(decryptedBuffer);
}

/**
 * Compresses bytes or UTF-8 text using `deflate-raw` via `CompressionStream`.
 *
 * @param data Raw bytes or UTF-8 string to compress.
 * @returns Compressed `deflate-raw` bytes.
 */
export async function compressDeflateRaw(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const stream = new Blob([bytes as unknown as BufferSource]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

/**
 * Decompresses `deflate-raw` bytes to a UTF-8 string.
 *
 * @param data Compressed `deflate-raw` payload.
 * @returns Decompressed UTF-8 text.
 */
export async function decompressDeflateRaw(data: Uint8Array): Promise<string> {
  const stream = new Blob([data as unknown as BufferSource]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return await new Response(stream).text();
}

/**
 * Compresses bytes or UTF-8 text using `gzip` via `CompressionStream`.
 *
 * @param data Raw bytes or UTF-8 string to compress.
 * @returns Compressed `gzip` bytes.
 */
export async function compressGzip(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const stream = new Blob([bytes as unknown as BufferSource]).stream().pipeThrough(new CompressionStream('gzip'));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

/**
 * Decompresses `gzip` bytes to a UTF-8 string.
 *
 * @param data Compressed `gzip` payload.
 * @returns Decompressed UTF-8 text.
 */
export async function decompressGzip(data: Uint8Array): Promise<string> {
  const stream = new Blob([data as unknown as BufferSource]).stream().pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).text();
}

/**
 * Serializes current settings (and optionally account secrets) into a binary v1 backup.
 * Produces `ALAE` (AES-GCM encrypted) when a non-empty password is provided, or `ALAS` (plain deflate-raw)
 * when omitted/empty. Rejects whitespace-only passwords and requires a password when `includeSecrets` is true.
 *
 * @param includeSecrets Include connected account tokens and expiry metadata.
 * @param password Optional encryption passphrase (required when `includeSecrets` is `true`).
 * @param overrides Unsaved setting values to serialize in place of stored values.
 * @returns Binary v1 backup payload.
 */
export async function createBackup(
  includeSecrets: boolean,
  password?: string,
  overrides?: Record<string, any>
): Promise<Uint8Array> {
  if (includeSecrets && !(password && password.trim().length > 0)) {
    throw new Error('A password is required to export credentials.');
  }
  if (typeof password === 'string' && password.length > 0 && !password.trim()) {
    throw new Error('Password cannot contain only whitespace.');
  }

  const data = collectBackupData(includeSecrets, overrides);

  const exportedAt = Date.now();
  const plainPayload = {
    version: BACKUP_VERSION,
    exportedAt,
    data
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(plainPayload));
  const compressedBytes = await compressDeflateRaw(jsonBytes);

  if (password && password.trim().length > 0) {
    const salt = window.crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
    const iv = window.crypto.getRandomValues(new Uint8Array(IV_LENGTH));
    const key = await deriveAesKey(password, salt);
    const ciphertextBuffer = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource },
      key,
      compressedBytes as unknown as BufferSource
    );
    const ciphertext = new Uint8Array(ciphertextBuffer);

    const out = new Uint8Array(5 + SALT_LENGTH + IV_LENGTH + ciphertext.length);
    out.set(MAGIC_ENCRYPTED, 0);
    out[4] = FORMAT_VERSION;
    out.set(salt, 5);
    out.set(iv, 5 + SALT_LENGTH);
    out.set(ciphertext, 5 + SALT_LENGTH + IV_LENGTH);

    settingsLog.debug(`Created encrypted backup (${out.length} bytes, compressed from ${jsonBytes.length} bytes)`);
    return out;
  } else {
    const out = new Uint8Array(5 + compressedBytes.length);
    out.set(MAGIC_PLAIN, 0);
    out[4] = FORMAT_VERSION;
    out.set(compressedBytes, 5);

    settingsLog.debug(`Created plain backup (${out.length} bytes, compressed from ${jsonBytes.length} bytes)`);
    return out;
  }
}

/**
 * Exports unencrypted, pretty-printed JSON including all settings and account secrets (Developer Mode only).
 *
 * @param overrides Unsaved setting values to serialize in place of stored values.
 * @returns Pretty-printed JSON backup string.
 */
export function createRawBackup(overrides?: Record<string, any>): string {
  const data = collectBackupData(true, overrides);

  const exportedAt = Date.now();
  const plainPayload = {
    version: BACKUP_VERSION,
    exportedAt,
    data
  };

  return JSON.stringify(plainPayload, null, 2);
}

/**
 * Triggers a browser download for the serialized backup bytes and revokes the temporary object URL.
 *
 * @param bytes Binary backup payload to download.
 * @param filename Suggested download filename (defaults to `BACKUP_FILENAME`).
 */
export function downloadBackupFile(bytes: Uint8Array, filename = BACKUP_FILENAME): void {
  const blob = new Blob([bytes as unknown as BufferSource], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Validates and applies an imported v1 settings/secrets map to storage.
 * Always purges ephemeral AniList session keys and ignores prototype properties; throws if zero
 * recognized settings or valid secrets were present.
 *
 * @param data Plain object mapping setting or account secret keys to imported values.
 * @returns Counts of applied settings and credentials.
 */
export function applyVersion1Settings(data: Record<string, any>): ImportResult {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Backup data is invalid or empty.');
  }

  let applied = 0;
  let secretsApplied = 0;

  CoreHooks.setSessionClearing(true);
  try {
    // @migration(from: "v0.9.0", kind: "cleanup", sunset: "keep-long")
    for (const k of ANILIST_SESSION_KEYS) {
      store.del(k);
    }

    const secretKeys = new Set(getAccountSecretKeys());
    for (const [key, rawValue] of Object.entries(data)) {
      if ((ANILIST_SESSION_KEYS as readonly string[]).includes(key)) continue;
      if (secretKeys.has(key)) {
        if (isValidSecretValue(key, rawValue)) {
          store.set(key, rawValue);
          secretsApplied++;
        }
        continue;
      }

      const settingKey = key.startsWith(PREFIX) ? key.slice(PREFIX.length) : key;
      const r = hasOwn(ROWS, settingKey) ? ROWS[settingKey] : undefined;
      if (r) {
        const normalized = TYPES[r.type].normalize(rawValue, r);
        store.set(PREFIX + settingKey, normalized);
        applied++;
      }
    }

    // @migration(from: "v0.8.0", kind: "import", sunset: "keep-long")
    const hasExplicitOverridesFlag =
      hasOwn(data, 'manualOverridesEnabled') || hasOwn(data, `${PREFIX}manualOverridesEnabled`);
    const rawOverrides =
      (hasOwn(data, 'syncManualOverrides') ? data.syncManualOverrides : undefined) ??
      (hasOwn(data, `${PREFIX}syncManualOverrides`) ? data[`${PREFIX}syncManualOverrides`] : undefined);
    if (
      !hasExplicitOverridesFlag &&
      rawOverrides !== undefined &&
      hasOwn(ROWS, 'syncManualOverrides') &&
      hasOwn(ROWS, 'manualOverridesEnabled')
    ) {
      const overridesRow = ROWS.syncManualOverrides;
      const normalizedOverrides = TYPES[overridesRow.type].normalize(rawOverrides, overridesRow);
      if (
        normalizedOverrides &&
        typeof normalizedOverrides === 'object' &&
        !Array.isArray(normalizedOverrides) &&
        Object.keys(normalizedOverrides).length > 0
      ) {
        store.set(`${PREFIX}manualOverridesEnabled`, true);
        applied++;
      }
    }
  } finally {
    CoreHooks.setSessionClearing(false);
  }

  if (applied === 0 && secretsApplied === 0) {
    throw new Error('No recognized settings found in the backup file.');
  }

  return { applied, secretsApplied };
}

export type PasswordPromptFn = (hint?: string) => Promise<string | null>;

// @migration(from: "v0.8.0", kind: "import", sunset: "keep-long")
async function handleLegacyJsonBackup(jsonText: string, promptPassword: PasswordPromptFn): Promise<ImportResult> {
  let payload: any;
  try {
    payload = JSON.parse(jsonText);
  } catch {
    throw new Error('Invalid backup file: corrupted JSON content.');
  }

  validateBackupPayloadEnvelope(payload);

  if (payload.encrypted === true) {
    if (
      !payload.crypto ||
      typeof payload.crypto !== 'object' ||
      !payload.crypto.salt ||
      !payload.crypto.iv ||
      !payload.crypto.ciphertext
    ) {
      throw new Error('Encrypted backup is missing cryptographic data.');
    }

    const password = await promptPassword('Enter password to decrypt your settings backup:');
    if (password === null) {
      return { applied: 0, secretsApplied: 0, cancelled: true };
    }
    if (!password) {
      throw new Error('Password cannot be empty.');
    }

    let decryptedText: string;
    try {
      decryptedText = await decryptData(payload.crypto, password);
    } catch {
      throw new Error('Incorrect password or corrupted backup file.');
    }

    let data: any;
    try {
      data = JSON.parse(decryptedText);
    } catch {
      throw new Error('Decrypted content is not valid JSON.');
    }

    return applyVersion1Settings(data);
  }

  return applyVersion1Settings(extractBackupPayloadData(payload));
}

/**
 * Imports settings from an encrypted `ALAE` binary backup, plain `ALAS` binary backup,
 * legacy GZIP payload, or UTF-8 JSON backup, prompting for a password when encrypted.
 *
 * @param fileInput Raw backup bytes or UTF-8 JSON text.
 * @param customPromptPassword Optional password prompt override (defaults to `promptPasswordModal`).
 * @returns Import counts, or `{ cancelled: true }` if the user dismisses the password prompt.
 */
export async function importBackup(
  fileInput: Uint8Array | string,
  customPromptPassword?: PasswordPromptFn
): Promise<ImportResult> {
  let bytes: Uint8Array;
  if (typeof fileInput === 'string') {
    bytes = new TextEncoder().encode(fileInput);
  } else {
    bytes = fileInput;
  }

  if (!bytes || bytes.length === 0) {
    throw new Error('Backup file is empty.');
  }

  const promptPassword: PasswordPromptFn =
    customPromptPassword ||
    ((hint) =>
      promptPasswordModal({
        title: 'Decrypt Settings Backup',
        description: hint || 'Enter your password to decrypt your settings backup:',
        submitText: 'Decrypt & Restore',
        allowEmpty: false,
        confirm: false,
        placeholder: 'Enter backup password'
      }));

  if (matchesMagic(bytes, MAGIC_ENCRYPTED)) {
    // Header (5B) + salt (16B) + IV (12B) + minimum 16B AES-GCM authentication tag.
    if (bytes.length < 5 + SALT_LENGTH + IV_LENGTH + 16) {
      throw new Error('Invalid encrypted backup file: file is truncated.');
    }
    const version = bytes[4];
    if (version !== FORMAT_VERSION) {
      throw new Error(`Unsupported backup version: ${version}. This version of AL Additions only supports version 1.`);
    }

    const password = await promptPassword('Enter password to decrypt your settings backup:');
    if (password === null) {
      return { applied: 0, secretsApplied: 0, cancelled: true };
    }
    if (!password) {
      throw new Error('Password cannot be empty.');
    }

    const salt = bytes.subarray(5, 5 + SALT_LENGTH);
    const iv = bytes.subarray(5 + SALT_LENGTH, 5 + SALT_LENGTH + IV_LENGTH);
    const ciphertext = bytes.subarray(5 + SALT_LENGTH + IV_LENGTH);

    const key = await deriveAesKey(password, salt);
    let decryptedBuffer: ArrayBuffer;
    try {
      decryptedBuffer = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv as unknown as BufferSource },
        key,
        ciphertext as unknown as BufferSource
      );
    } catch {
      throw new Error('Incorrect password or corrupted backup file.');
    }

    let jsonText: string;
    try {
      jsonText = await decompressDeflateRaw(new Uint8Array(decryptedBuffer));
    } catch {
      throw new Error('Corrupted decrypted data: failed to decompress.');
    }

    let payload: any;
    try {
      payload = JSON.parse(jsonText);
    } catch {
      throw new Error('Decrypted content is not valid JSON.');
    }

    settingsLog.debug('Imported encrypted binary backup successfully.');
    return applyVersion1Settings(extractBackupPayloadData(payload));
  }

  if (matchesMagic(bytes, MAGIC_PLAIN)) {
    if (bytes.length < 5) {
      throw new Error('Invalid backup file: file is truncated.');
    }
    const version = bytes[4];
    if (version !== FORMAT_VERSION) {
      throw new Error(`Unsupported backup version: ${version}. This version of AL Additions only supports version 1.`);
    }

    let jsonText: string;
    try {
      jsonText = await decompressDeflateRaw(bytes.subarray(5));
    } catch {
      throw new Error('Corrupted backup file: failed to decompress.');
    }

    let payload: any;
    try {
      payload = JSON.parse(jsonText);
    } catch {
      throw new Error('Corrupted backup file: invalid JSON content.');
    }

    settingsLog.debug('Imported plain binary backup successfully.');
    return applyVersion1Settings(extractBackupPayloadData(payload));
  }

  // @migration(from: "v0.8.0", kind: "import", sunset: "keep-long")
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    let jsonText: string;
    try {
      jsonText = await decompressGzip(bytes);
    } catch {
      throw new Error('Corrupted or invalid GZIP backup file.');
    }
    settingsLog.debug('Imported legacy GZIP backup.');
    return handleLegacyJsonBackup(jsonText, promptPassword);
  }

  // @migration(from: "v0.8.0", kind: "import", sunset: "keep-long")
  let jsonText: string;
  try {
    jsonText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Failed to decode backup file as UTF-8 text.');
  }

  settingsLog.debug('Imported legacy JSON/text backup.');
  return handleLegacyJsonBackup(jsonText, promptPassword);
}

/**
 * Reads a browser `File` into a `Uint8Array`, falling back to `FileReader` when `arrayBuffer()` is unavailable.
 *
 * @param file File selected by the user.
 * @returns Raw file bytes.
 */
export async function readFileAsBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    reader.readAsArrayBuffer(file);
  });
}
