import { minePowCore, type PowTemplate } from './powCore';

interface MineRequest extends PowTemplate {
  targetBits: number;
}

self.onmessage = (ev: MessageEvent<MineRequest>) => {
  try {
    const { targetBits, ...template } = ev.data;
    const result = minePowCore(template, targetBits);
    if (!result) {
      self.postMessage({ ok: false, error: 'No nonce found' });
      return;
    }
    self.postMessage({ ok: true, nonce: result.nonce, target: result.target });
  } catch (err) {
    self.postMessage({ ok: false, error: err instanceof Error ? err.message : 'Mining failed' });
  }
};
