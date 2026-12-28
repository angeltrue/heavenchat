import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import { nowSec } from '../../src/utils';
import { extractMedia, classifyMedia, mediaTypeLabel } from '../../src/nostr/media';
import { extractImeta, extractMentionPubkeys, geohashesOf, parseProfileEvent, pickNewestMetadata, validateReactionContent } from '../../src/nostr/validate';
import { bitchatMediaMarker, decryptBitchatMedia, parseBitchatMediaMarker } from '../../src/nostr/embedded';
import {
  blossomAuthHeader,
  createBlossomAuthEvent,
  encryptAndUploadImage,
  stripJpegMetadata,
  uploadBlossomBlob,
  uploadPublicImage,
  uploadPublicProfilePicture,
} from '../../src/nostr/mediaUpload';
import { base64ToBytes, bytesToBase64Url, sha256Hex, utf8Bytes } from '../../src/utils';

describe('media extraction', () => {
  it('classifies safe raster/audio/video/file types and refuses SVG/HTML', () => {
    expect(classifyMedia('image/jpeg')).toBe('image');
    expect(classifyMedia(undefined, 'https://x.test/a.webp')).toBe('image');
    expect(classifyMedia('audio/mpeg')).toBe('audio');
    expect(classifyMedia(undefined, 'https://x.test/a.ogg')).toBe('audio');
    expect(classifyMedia(undefined, 'https://x.test/a.mp4')).toBe('video');
    expect(classifyMedia(undefined, 'https://x.test/a.pdf')).toBe('file');
    expect(classifyMedia('application/pdf')).toBe('file');
    expect(classifyMedia('image/svg+xml', 'https://x.test/a.svg')).toBeNull();
    expect(classifyMedia('text/html', 'https://x.test/a.html')).toBeNull();
    expect(classifyMedia(undefined, 'https://x.test/page')).toBeNull();
  });

  it('extracts media from content + matching imeta only, never automatic', () => {
    const content = 'look https://x.test/pic.png and https://x.test/doc.pdf and http://insecure.test/a.jpg and https://x.test/plain';
    const tags = [
      ['imeta', 'url https://x.test/pic.png', 'm image/png', 'alt A nice pic', 'dim 640x480', 'fallback https://fb.test/pic.png', 'fallback http://bad.test/pic.png'],
      ['imeta', 'url https://x.test/doc.pdf', 'm application/pdf'],
    ];
    const media = extractMedia(content, tags);
    expect(media.map((m) => m.kind)).toEqual(['image', 'file']);
    expect(media[0]!.alt).toBe('A nice pic');
    expect(media[0]!.dim).toBe('640x480');
    expect(media[0]!.fallback).toEqual(['https://fb.test/pic.png']);
    expect(media[0]!.host).toBe('x.test');
    expect(media[1]!.filename).toBe('doc.pdf');
    expect(mediaTypeLabel(media[0]!)).toBe('image');
    expect(mediaTypeLabel(media[1]!)).toBe('file · application/pdf');
  });

  it('returns a single encrypted-media card for a standalone marker', () => {
    const marker = bitchatMediaMarker({ v: 1, u: 'https://blossom.test/blob', k: bytesToBase64Url(new Uint8Array(32).fill(7)), h: 'a'.repeat(64), p: 'b'.repeat(64), m: 'audio/mp4', n: 'voice.m4a', s: 2048 });
    const media = extractMedia(marker, []);
    expect(media).toHaveLength(1);
    expect(media[0]!.kind).toBe('bitchat');
    expect(media[0]!.bitchatKind).toBe('audio');
    expect(media[0]!.host).toBe('blossom.test');
    expect(media[0]!.filename).toBe('voice.m4a');
    const b64 = (o: unknown) => bytesToBase64Url(utf8Bytes(JSON.stringify(o)));
    expect(extractMedia(`[bitchat-media:v1:${b64({ v: 1, u: 'https://x.test/a', k: bytesToBase64Url(new Uint8Array(32)), h: 'a'.repeat(64), p: 'b'.repeat(64), m: 'image/svg+xml', n: 'x.svg', s: 1 })}]`, [])).toEqual([]);
  });

  it('parses imeta fields and ignores malformed entries', () => {
    const imeta = extractImeta([
      ['imeta', 'url https://x.test/a.png', 'm image/png', 'alt hi', 'fallback https://x.test/b.png', 'junk'],
      ['imeta', 'm image/png'],
      ['imeta', 'url not-a-url', 'm image/png'],
    ]);
    expect(imeta.size).toBe(1);
    expect(imeta.get('https://x.test/a.png')?.m).toBe('image/png');
    expect(imeta.get('https://x.test/a.png')?.fallback).toEqual(['https://x.test/b.png']);
  });

  it('extracts mentions and geohash tags defensively', () => {
    const pk = getPublicKey(generateSecretKey());
    const npub = nip19.npubEncode(pk);
    const other = getPublicKey(generateSecretKey());
    expect(extractMentionPubkeys(`hello nostr:${npub} and nostr:npub1invalid`, [['p', other]])).toEqual([pk, other]);
    expect(geohashesOf([['g', 'U4PRUY'], ['g', 'bad-a'], ['g', 'u4pruy'], ['g', 'dr5reg']])).toEqual(['u4pruy', 'dr5reg']);
  });
});

describe('Blossom media upload', () => {
  it('creates verifiable ephemeral BUD-02 kind-24242 upload auth events', () => {
    const sk = generateSecretKey();
    const hash = 'ab'.repeat(32);
    const auth = createBlossomAuthEvent(hash, { now: 1000, secretKey: sk });
    expect(auth.kind).toBe(24242);
    expect(auth.created_at).toBe(1000);
    expect(auth.tags).toEqual([
      ['t', 'upload'],
      ['x', hash],
      ['expiration', String(1000 + 300)],
    ]);
    expect(auth.content).toBe('Upload blob');
    expect(verifyEvent(auth)).toBe(true);
    expect(auth.pubkey).toBe(getPublicKey(sk));
    const header = blossomAuthHeader(auth);
    expect(header.startsWith('Nostr ')).toBe(true);
    const decoded = JSON.parse(new TextDecoder().decode(base64ToBytes(header.slice('Nostr '.length))!));
    expect(decoded.id).toBe(auth.id);
    expect(() => createBlossomAuthEvent('not-a-hash')).toThrow();
    // Default signing uses a fresh ephemeral key, not a caller identity.
    expect(createBlossomAuthEvent(hash, { now: 1 }).pubkey).not.toBe(auth.pubkey);
  });

  it('uploads blobs with PUT + auth header, falls back across servers, and verifies hash responses', async () => {
    const body = utf8Bytes('opaque uploaded bytes');
    const hash = sha256Hex(body);
    const sk = generateSecretKey();
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      if (calls.length === 1) return new Response('busy', { status: 503 });
      return new Response(JSON.stringify({ url: 'https://cdn.test/blob', sha256: hash.toUpperCase() }), { status: 201, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const url = await uploadBlossomBlob(body, 'application/octet-stream', hash, ['https://one.test/', 'https://two.test'], {
      fetchImpl,
      now: 500,
      secretKey: sk,
      timeoutMs: 2000,
    });
    expect(url).toBe('https://cdn.test/blob');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toBe('https://two.test/upload');
    expect(calls[1]!.init.method).toBe('PUT');
    const headers = calls[1]!.init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/octet-stream');
    const authEv = JSON.parse(new TextDecoder().decode(base64ToBytes(headers.Authorization!.slice('Nostr '.length))!));
    expect(authEv.kind).toBe(24242);
    expect(authEv.tags).toContainEqual(['t', 'upload']);
    expect(authEv.tags).toContainEqual(['x', hash]);
    expect(authEv.tags).toContainEqual(['expiration', '800']);
    expect(verifyEvent(authEv)).toBe(true);
    expect(new Uint8Array(calls[1]!.init.body as ArrayBuffer)).toEqual(body);

    // Wrong returned hash and invalid URL are rejected; later server can still succeed.
    let n = 0;
    const badResponses = (async () => {
      n++;
      if (n === 1) return new Response(JSON.stringify({ url: 'https://cdn.test/blob', sha256: '0'.repeat(64) }), { status: 200 });
      if (n === 2) return new Response(JSON.stringify({ url: 'http://insecure.test/blob', sha256: hash }), { status: 200 });
      return new Response(JSON.stringify({ url: 'https://good.test/blob' }), { status: 200 });
    }) as typeof fetch;
    await expect(
      uploadBlossomBlob(body, 'application/octet-stream', hash, ['https://a.test', 'https://b.test', 'https://c.test'], { fetchImpl: badResponses }),
    ).resolves.toBe('https://good.test/blob');

    const failing = (async () => new Response('no', { status: 415 })) as typeof fetch;
    await expect(uploadBlossomBlob(body, 'application/octet-stream', hash, ['https://a.test'], { fetchImpl: failing })).rejects.toThrow(/upload failed/i);
  });

  it('encrypts images locally, uploads only ciphertext, and returns a decryptable Bitchat marker', async () => {
    const plain = utf8Bytes('fake jpeg plaintext bytes for upload');
    const uploads: Uint8Array[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://blossom.test/upload') {
        const bytes = new Uint8Array(init!.body as ArrayBuffer);
        uploads.push(bytes);
        return new Response(JSON.stringify({ url: 'https://blossom.test/blob123', sha256: sha256Hex(bytes) }), { status: 201 });
      }
      if (String(input) === 'https://blossom.test/blob123') {
        return new Response(uploads[0]!.slice().buffer, { status: 200 });
      }
      return new Response('missing', { status: 404 });
    }) as typeof fetch;
    const res = await encryptAndUploadImage(plain, 'image/jpeg', 'photo.jpg', {
      fetchImpl,
      servers: ['https://blossom.test'],
      now: 1234,
    });
    expect(res.marker.startsWith('[bitchat-media:v1:')).toBe(true);
    expect(res.descriptor).toMatchObject({
      v: 1,
      u: 'https://blossom.test/blob123',
      m: 'image/jpeg',
      n: 'photo.jpg',
      s: plain.length,
      p: sha256Hex(plain),
      h: sha256Hex(uploads[0]!),
    });
    expect(uploads).toHaveLength(1);
    // Uploaded blob is nonce||ciphertext||tag and does not contain the plaintext.
    expect(uploads[0]!.length).toBe(plain.length + 12 + 16);
    expect(new TextDecoder().decode(uploads[0]!)).not.toContain('fake jpeg plaintext');
    expect(parseBitchatMediaMarker(res.marker)).toEqual(res.descriptor);
    expect(await decryptBitchatMedia(res.descriptor, fetchImpl)).toEqual(plain);
    await expect(encryptAndUploadImage(new Uint8Array(), 'image/jpeg', 'x.jpg', { fetchImpl })).rejects.toThrow(/too large/i);
    await expect(encryptAndUploadImage(plain, 'image/svg+xml', 'x.svg', { fetchImpl })).rejects.toThrow(/unsupported/i);
  });

  it('strips JPEG APP1/APP2/APP13/other APPn/COM metadata segments', () => {
    const enc = new TextEncoder();
    const seg = (marker: number, payload: Uint8Array): Uint8Array => {
      const out = new Uint8Array(4 + payload.length);
      out[0] = 0xff;
      out[1] = marker;
      out[2] = (payload.length + 2) >> 8;
      out[3] = (payload.length + 2) & 0xff;
      out.set(payload, 4);
      return out;
    };
    const cat = (parts: Uint8Array[]): Uint8Array => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.length;
      }
      return out;
    };
    const soi = new Uint8Array([0xff, 0xd8]);
    const app0 = seg(0xe0, enc.encode('JFIF\0'));
    const exif = seg(0xe1, enc.encode('Exif\0\0SECRET_EXIF_GPS'));
    const xmp = seg(0xe1, enc.encode('http://ns.adobe.com/xap/1.0/\0SECRET_XMP'));
    const icc = seg(0xe2, enc.encode('ICC_PROFILE\0SECRET_ICC'));
    const iptc = seg(0xed, enc.encode('Photoshop 3.0\0SECRET_IPTC'));
    const adobe = seg(0xee, enc.encode('SECRET_APP14'));
    const comment = seg(0xfe, enc.encode('SECRET_COMMENT'));
    const dqt = seg(0xdb, new Uint8Array([0x00, 0x01, 0x02]));
    const sof = seg(0xc0, new Uint8Array([0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00]));
    const sos = cat([new Uint8Array([0xff, 0xda]), new Uint8Array([0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]), new Uint8Array([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd9])]);
    const withMeta = cat([soi, app0, exif, xmp, icc, iptc, adobe, comment, dqt, sof, sos]);
    const expected = cat([soi, app0, dqt, sof, sos]);
    expect(Array.from(stripJpegMetadata(withMeta))).toEqual(Array.from(expected));
    // Inputs with no metadata and non-JPEG data are returned unchanged.
    const clean = cat([soi, app0, dqt, sof, sos]);
    expect(stripJpegMetadata(clean)).toBe(clean);
    const junk = enc.encode('not a jpeg');
    expect(stripJpegMetadata(junk)).toBe(junk);
  });

  it('uploads public profile pictures as image/jpeg and validates the returned url', async () => {
    const bytes = utf8Bytes('jpeg-profile-bytes');
    const hash = sha256Hex(bytes);
    let seen: { url: string; contentType: string | null; body: Uint8Array } | null = null;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen = {
        url: String(input),
        contentType: (init?.headers as Record<string, string>)['Content-Type'] ?? null,
        body: new Uint8Array(init!.body as ArrayBuffer),
      };
      return new Response(JSON.stringify({ url: 'https://cdn.test/avatar.jpg', sha256: hash }), { status: 200 });
    }) as typeof fetch;
    const url = await uploadPublicProfilePicture(
      { bytes, mime: 'image/jpeg', name: 'avatar.jpg', width: 128, height: 128 },
      { fetchImpl, servers: ['https://blossom.test'], now: 42 },
    );
    expect(url).toBe('https://cdn.test/avatar.jpg');
    expect(seen!.url).toBe('https://blossom.test/upload');
    expect(seen!.contentType).toBe('image/jpeg');
    expect(seen!.body).toEqual(bytes);
    const publicImage = await uploadPublicImage(
      { bytes, mime: 'image/jpeg', name: 'photo.jpg', width: 128, height: 128 },
      { fetchImpl, servers: ['https://blossom.test'], now: 43 },
    );
    expect(publicImage).toEqual({ url: 'https://cdn.test/avatar.jpg', sha256: hash });
  });
});

describe('profile metadata parsing', () => {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  it('validates, sanitizes and caps profile fields', () => {
    const ev = finalizeEvent(
      {
        kind: 0,
        created_at: nowSec() - 10,
        tags: [['imeta', 'url https://x.test/a.png', 'm image/png']],
        content: JSON.stringify({
          name: 'alice',
          display_name: 'Alice\u202e',
          about: 'line1\nline2',
          picture: 'https://x.test/a.png',
          banner: 'http://insecure.test/b.png',
          website: 'javascript:alert(1)',
          nip05: 'alice@example.com',
          lud16: 'alice@example.com',
          extra: { nested: true },
        }),
      },
      sk,
    );
    const p = parseProfileEvent(ev)!;
    expect(p.name).toBe('alice');
    expect(p.display_name).toBe('Alice');
    expect(p.about).toBe('line1\nline2');
    expect(p.picture).toBe('https://x.test/a.png');
    expect(p.banner).toBeUndefined();
    expect(p.website).toBeUndefined();
    expect(p.nip05).toBe('alice@example.com');
    expect(p.tags?.[0]?.[0]).toBe('imeta');
    expect(p.raw.extra).toEqual({ nested: true });
  });

  it('rejects malformed JSON, oversized, wrong kind and non-string fields', () => {
    const bad = finalizeEvent({ kind: 0, created_at: nowSec(), tags: [], content: 'not json' }, sk);
    expect(parseProfileEvent(bad)).toBeNull();
    const wrongKind = finalizeEvent({ kind: 1, created_at: nowSec(), tags: [], content: '{}' }, sk);
    expect(parseProfileEvent(wrongKind)).toBeNull();
    const oversized = finalizeEvent({ kind: 0, created_at: nowSec(), tags: [], content: 'x'.repeat(9000) }, sk);
    expect(parseProfileEvent(oversized)).toBeNull();
    const weird = finalizeEvent({ kind: 0, created_at: nowSec(), tags: [], content: JSON.stringify({ name: 42, display_name: ['x'], about: 'ok' }) }, pk === '' ? sk : sk);
    const parsed = parseProfileEvent(weird)!;
    expect(parsed.name).toBeUndefined();
    expect(parsed.display_name).toBeUndefined();
    expect(parsed.about).toBe('ok');
  });

  it('picks newest kind-0 with lowest-id tie-break', () => {
    const e1 = finalizeEvent({ kind: 0, created_at: 100, tags: [], content: '{}' }, sk);
    const e2 = finalizeEvent({ kind: 0, created_at: 200, tags: [], content: '{}' }, sk);
    const e3 = finalizeEvent({ kind: 1, created_at: 300, tags: [], content: '{}' }, sk);
    expect(pickNewestMetadata([e1, e3, e2])?.id).toBe(e2.id);
    expect(pickNewestMetadata([e3])).toBeNull();
    const tieA = finalizeEvent({ kind: 0, created_at: 300, tags: [['a']], content: '{}' }, sk);
    const tieB = finalizeEvent({ kind: 0, created_at: 300, tags: [['b']], content: '{}' }, sk);
    const expected = [tieA, tieB].sort((a, b) => (a.id < b.id ? -1 : 1))[0]!.id;
    expect(pickNewestMetadata([tieA, tieB])?.id).toBe(expected);
  });

  it('reaction validation rejects weird content and accepts short emoji/text', () => {
    expect(validateReactionContent('❤️')).toBe('❤️');
    expect(validateReactionContent('🐟')).toBe('🐟');
    expect(validateReactionContent('+')).toBe('+');
    expect(validateReactionContent('<script>')).toBe('<script>'); // rendered as inert text, never HTML
    expect(validateReactionContent('\u0000')).toBeNull();
    expect(validateReactionContent('\u2066evil\u2069')).toBeNull();
    expect(validateReactionContent('a'.repeat(100))).toBeNull();
  });
});
