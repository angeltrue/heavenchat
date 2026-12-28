import { base64ToBytes, bytesToBase64, decodeUtf8, utf8Bytes } from './utils';

const DB_NAME = 'heaven-vault';
const STORE = 'keys';
const KEY_ID = 'identity';

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable'));
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
}

export interface SealedIdentity {
  iv: string;
  ct: string;
}

async function getVaultKey(create: boolean): Promise<CryptoKey | null> {
  if (!globalThis.crypto?.subtle) return null;
  const db = await openDb();
  try {
    const readTx = db.transaction(STORE, 'readonly');
    const req = readTx.objectStore(STORE).get(KEY_ID);
    const existing = await new Promise<unknown>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB read failed'));
    });
    if (existing && (existing as CryptoKey).type === 'secret') return existing as CryptoKey;
    if (!create) return null;
    const generated = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    // Re-check inside a readwrite transaction so concurrent seals always converge on one vault key.
    const writeTx = db.transaction(STORE, 'readwrite');
    const complete = txDone(writeTx);
    const store = writeTx.objectStore(STORE);
    const chosen = await new Promise<CryptoKey>((resolve, reject) => {
      const check = store.get(KEY_ID);
      check.onsuccess = () => {
        const found = check.result as CryptoKey | undefined;
        if (found && found.type === 'secret') {
          resolve(found);
        } else {
          store.put(generated, KEY_ID);
          resolve(generated);
        }
      };
      check.onerror = () => reject(check.error ?? new Error('IndexedDB read failed'));
    });
    await complete;
    return chosen;
  } finally {
    db.close();
  }
}

/** Encrypt a local identity payload with a non-extractable AES-GCM key stored in IndexedDB. */
export async function sealIdentity(payload: string): Promise<SealedIdentity> {
  const key = await getVaultKey(true);
  if (!key) throw new Error('Secure storage unavailable');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(utf8Bytes(payload));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
  return { iv: bytesToBase64(iv), ct: bytesToBase64(ct) };
}

/** Decrypt a stored identity payload, or return null when the vault key or ciphertext is unavailable/corrupt. */
export async function openIdentity(ivB64: string, ctB64: string): Promise<string | null> {
  try {
    const key = await getVaultKey(false);
    if (!key) return null;
    const iv = base64ToBytes(ivB64);
    const ct = base64ToBytes(ctB64);
    if (!iv || !ct || iv.length !== 12) return null;
    const ivBuf = new Uint8Array(iv);
    const ctBuf = new Uint8Array(ct);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivBuf }, key, ctBuf);
    return decodeUtf8(new Uint8Array(plain));
  } catch {
    return null;
  }
}

/** Remove the vault key so any leftover ciphertext can no longer be decrypted. */
export async function clearVault(): Promise<void> {
  try {
    const db = await openDb();
    try {
      const tx = db.transaction(STORE, 'readwrite');
      const complete = txDone(tx);
      tx.objectStore(STORE).delete(KEY_ID);
      await complete;
    } finally {
      db.close();
    }
  } catch {
    // ignore unavailable/locked IndexedDB
  }
}
