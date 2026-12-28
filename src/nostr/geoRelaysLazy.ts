import type * as GeoRelaysModule from './geoRelays';

let mod: typeof GeoRelaysModule | null = null;
let loading: Promise<void> | null = null;

/** Load the bundled geo relay directories on demand (keeps them out of the initial bundle). */
export async function ensureGeoRelays(): Promise<void> {
  if (mod) return;
  loading ??= import('./geoRelays').then((m) => {
    mod = m;
  });
  await loading;
}

export function closestGeoRelays(geohash: string, count?: number): string[] {
  return mod ? mod.closestGeoRelays(geohash, count) : [];
}

export function closestGlubGeoRelays(geohash: string, count?: number): string[] {
  return mod ? mod.closestGlubGeoRelays(geohash, count) : [];
}

export function closestUpstreamGeoRelays(geohash: string, count?: number): string[] {
  return mod ? mod.closestUpstreamGeoRelays(geohash, count) : [];
}

export function channelGeoRelays(geohash: string, fallback: string[]): string[] {
  return mod ? mod.channelGeoRelays(geohash, fallback) : [];
}

export function geohashPublishRelays(geohash: string): string[] {
  return mod ? mod.geohashPublishRelays(geohash) : [];
}

export function allGeoRelayUrls(): string[] {
  return mod ? mod.ALL_GEO_RELAY_URLS : [];
}
