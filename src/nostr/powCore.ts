import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import type { Event } from 'nostr-tools/pure';

export interface PowTemplate {
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
}

export function leadingZeroBitsHex(hex: string): number {
  let count = 0;
  for (let i = 0; i < hex.length; i++) {
    const nibble = parseInt(hex[i]!, 16);
    if (Number.isNaN(nibble)) return 0;
    if (nibble === 0) {
      count += 4;
    } else {
      count += Math.clz32(nibble) - 28;
      break;
    }
  }
  return count;
}

export function countPowBits(idHex: string): number {
  return leadingZeroBitsHex(idHex);
}

/**
 * NIP-13 validated difficulty: the committed target in the last well-formed nonce tag counts,
 * and only if the actual id has at least that many leading zero bits. Lucky work above
 * the committed target earns no bonus. No valid commitment => 0.
 */
export function validatedDifficulty(event: Pick<Event, 'id' | 'tags'>): number {
  let committed = 0;
  const nonceTags = event.tags.filter((t) => t[0] === 'nonce');
  const tag = nonceTags[nonceTags.length - 1];
  if (tag && tag.length >= 3) {
    const targetStr = tag[2]!;
    if (/^\d{1,3}$/.test(targetStr)) {
      const target = Number(targetStr);
      if (target > 0 && target <= 256) {
        const actual = leadingZeroBitsHex(event.id);
        if (actual >= target) committed = target;
      }
    }
  }
  return committed;
}

export function passesPowThreshold(event: Pick<Event, 'id' | 'tags'>, minBits: number): boolean {
  if (minBits <= 0) return true;
  return validatedDifficulty(event) >= minBits;
}

export function serializePowTemplate(t: PowTemplate): string {
  return JSON.stringify([0, t.pubkey, t.created_at, t.kind, t.tags, t.content]);
}

export function hashPowTemplate(t: PowTemplate): string {
  return bytesToHex(sha256(utf8ToBytes(serializePowTemplate(t))));
}

/** Synchronous miner used by tests and worker core. Nonce tags are appended. */
export function minePowCore(t: PowTemplate, targetBits: number, shouldStop?: () => boolean): { nonce: string; target: string; id: string } | null {
  if (!Number.isInteger(targetBits) || targetBits < 0 || targetBits > 32) throw new Error('PoW target must be 0–32 bits');
  if (targetBits === 0) return null;
  const target = String(targetBits);
  const baseTags = t.tags.filter((tag) => tag[0] !== 'nonce');
  for (let i = 0; i < Number.MAX_SAFE_INTEGER; i++) {
    if (shouldStop && (i & 1023) === 0 && shouldStop()) return null;
    const nonce = i.toString(16).padStart(16, '0');
    const tags = [...baseTags, ['nonce', nonce, target]];
    const candidate: PowTemplate = { ...t, tags };
    const id = hashPowTemplate(candidate);
    if (leadingZeroBitsHex(id) >= targetBits) return { nonce, target, id };
  }
  return null;
}

export interface MiningHandle {
  promise: Promise<string[] | null>;
  cancel(): void;
}

/**
 * Mine a NIP-13 nonce tag in a dedicated worker. Resolves to the full nonce tag
 * (["nonce", value, target]) or null if cancelled. Never touches private keys.
 */
export function minePowTag(template: PowTemplate, targetBits: number): MiningHandle {
  if (!Number.isInteger(targetBits) || targetBits < 0 || targetBits > 32) {
    return { promise: Promise.reject(new Error('PoW target must be 0–32 bits')), cancel() {} };
  }
  if (targetBits === 0) return { promise: Promise.resolve(null), cancel() {} };
  let worker: Worker | null = null;
  let settled = false;
  let rejectFn: (reason?: unknown) => void = () => {};
  const promise = new Promise<string[] | null>((resolve, reject) => {
    rejectFn = reject;
    try {
      worker = new Worker(new URL('./pow.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      reject(new Error('PoW worker could not start'));
      return;
    }
    worker.onmessage = (ev: MessageEvent) => {
      if (settled) return;
      settled = true;
      try {
        const data = ev.data as { ok?: boolean; nonce?: string; target?: string; error?: string };
        if (data.ok && typeof data.nonce === 'string' && typeof data.target === 'string') {
          resolve(['nonce', data.nonce, data.target]);
        } else {
          reject(new Error(data.error || 'PoW mining failed'));
        }
      } finally {
        worker?.terminate();
        worker = null;
      }
    };
    worker.onerror = () => {
      if (settled) return;
      settled = true;
      worker?.terminate();
      worker = null;
      reject(new Error('PoW worker crashed'));
    };
    const payload: PowTemplate & { targetBits: number } = { ...template, tags: template.tags.filter((t) => t[0] !== 'nonce'), targetBits };
    worker.postMessage(payload);
  });
  return {
    promise,
    cancel() {
      if (settled) return;
      settled = true;
      worker?.terminate();
      worker = null;
      // Resolve null via reject? Cancel is a normal abort; resolve null using internal path.
      rejectFn(new MiningCancelledError());
    },
  };
}

export class MiningCancelledError extends Error {
  constructor() {
    super('Mining cancelled');
    this.name = 'MiningCancelledError';
  }
}

export function leadingZeroBitsHexForTest(id: string): number {
  return leadingZeroBitsHex(id);
}
