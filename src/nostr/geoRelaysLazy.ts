import type * as GeoRelaysModule from './geoRelays';

let mod: typeof GeoRelaysModule | null = null;
let loading: Promise<void> | null = null;

/** Load the bundled geo relay directory on demand (keeps it out of the initial bundle). */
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

export function allGeoRelayUrls(): string[] {
  return mod ? mod.ALL_GEO_RELAY_URLS : [];
}
