import { KINDS } from '../config';
import type { ChatMessage, DmMessage, PublicMessage } from '../types';

/** Serialize a message/menu snapshot into the raw event JSON overlay payload. */
export function formatEventJson(
  scope: 'chat' | 'notes' | 'dm',
  msg: ChatMessage | PublicMessage | DmMessage,
  geohash = '',
): { title: string; body: string } {
  let obj: Record<string, unknown>;
  if (scope === 'chat') {
    const m = msg as ChatMessage;
    obj = (m.rawEvent as unknown as Record<string, unknown>) ?? {
      id: m.id,
      pubkey: m.pubkey,
      created_at: m.created_at,
      kind: KINDS.ephemeral,
      tags: [['g', geohash], ...(m.nickname ? [['n', m.nickname]] : []), ['client', 'heaven']],
      content: m.content,
    };
  } else if (scope === 'notes') {
    const m = msg as PublicMessage;
    obj = (m.rawEvent as unknown as Record<string, unknown>) ?? {
      id: m.id,
      pubkey: m.pubkey,
      created_at: m.created_at,
      kind: KINDS.text,
      tags: m.tags,
      content: m.content,
    };
  } else {
    const m = msg as DmMessage;
    obj = (m.rawEvent as Record<string, unknown>) ?? {
      id: m.id,
      pubkey: m.sender,
      created_at: m.created_at,
      kind: KINDS.dm,
      tags: [['p', m.peer], ['client', 'heaven']],
      content: m.content,
    };
  }
  const label = scope === 'dm' ? 'DM rumor' : scope === 'chat' ? 'Geohash chat event' : 'Note event';
  return { title: `${label} ${String(obj.id ?? '').slice(0, 12)}`, body: JSON.stringify(obj, null, 2) };
}
