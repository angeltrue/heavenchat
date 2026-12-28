/**
 * Geohash relay directory.
 *
 * Data: bundled geo relay snapshot.
 * Geohash-channel events (kind 20000/20001) use the
 * five relays geographically closest to the geohash center, so using the same
 * directory and ranking is required for chat interoperability.
 * The bundled snapshot keeps the five lexicographically first hosts of each
 * co-located group: host tie-breaking means the others can never enter a top-five
 * set, and dropping them keeps the global socket pool inside browser limits.
 */

export interface GeoRelayEntry {
  host: string;
  lat: number;
  lon: number;
  ux: number;
  uy: number;
  uz: number;
}

const GEO_RELAY_CSV = `
Relay URL,Latitude,Longitude
2-25-5-92.sslip.io,51.4998,-0.011072
20pl.top,51.5072,-0.127586
adre.su,59.9311,30.3609
armada.sharegap.net,43.6532,-79.3832
articles.layer3.news,37.3387,-121.885
auth.nostr1.com,40.7057,-74.0136
basspistol.org,49.0291,8.35696
bbw-nostr.xyz,34.0549,-118.243
bcast.girino.org,43.6532,-79.3832
bitchat.nostr1.com,40.7057,-74.0136
bitcoiner.social,47.6743,-117.112
bread.nostrsms.com,40.8218,-74.45
bridge.tagomago.me,42.3601,-71.0589
bruh.samt.st,43.6532,-79.3832
bucket.coracle.social,37.7775,-122.397
budabit.nostr1.com,40.7057,-74.0136
buzz.cashu.space,43.6532,-79.3832
cdn.satellite.earth,40.8302,-74.1299
chat-relay.zap-work.com:443,43.6532,-79.3832
conduit-congee.fly.dev,38.7946,-106.535
cs-relay.nostrdev.com:443,50.4754,12.3683
cyberspace.nostr1.com,40.7057,-74.0136
denimroad.feeds.relay.tools,40.7057,-74.0136
ec1.f7z.io,60.1699,24.9384
eusebioargueta.duckdns.org:443,20.5978,-100.33
free.relayted.de,50.1109,8.68213
freelay.sovbit.host,60.1699,24.9384
gnostr.com,50.1113,8.71743
groups.beginningend.com,35.2227,-97.4786
hasky.chat,40.7862,-74.0743
inbox.scuba323.com,40.8218,-74.45
kirsten-swasey.spaces.flotilla.social,47.4748,-122.273
macmini-umbrel.tail027f52.ts.net,50.1109,8.68213
memlay.v0l.io,53.3498,-6.26031
nip85-staging.nosfabrica.com,39.0997,-94.5786
no.str.cr:443,8.96171,-83.5246
node.kommonzenze.de,49.4521,11.0767
nos.lol:443,50.4754,12.3683
nostr-01.uid.ovh,50.9871,2.12554
nostr-01.yakihonne.com,1.32123,103.695
nostr-02.uid.ovh,50.9871,2.12554
nostr-02.yakihonne.com,1.32123,103.695
nostr-kyomu-haskell.onrender.com,37.7775,-122.397
nostr-pub.wellorder.net,45.5201,-122.99
nostr-relay.corb.net,39.6478,-104.988
nostr-relay.xbytez.io:443,50.6924,3.20113
nostr-relay.zimage.com,34.282,-118.439
nostr-rs-relay.dev.fedibtc.com,39.0438,-77.4874
nostr-sweden.duckdns.org,52.52,13.405
nostr-verified.wellorder.net,45.5201,-122.99
nostr.21crypto.ch,46.2044,6.14316
nostr.2b9t.xyz,34.0549,-118.243
nostr.88mph.life,52.1941,-2.21905
nostr.azzamo.net,52.2633,21.0283
nostr.bgbitcoin.club:443,49.4543,11.0746
nostr.bitcoiner.social:443,47.6743,-117.112
nostr.bitcoinx.gr,49.0291,8.35696
nostr.bond,50.1109,8.68213
nostr.carroarmato0.be,51.0355,4.48285
nostr.chaima.info,51.5072,-0.127586
nostr.christiansass.de,50.1109,8.68213
nostr.computingcache.com,45.5341,-122.956
nostr.culturanerd.it,50.1154,8.68058
nostr.data.haus,50.4754,12.3683
nostr.davenov.com,50.1109,8.68213
nostr.emanuelemiani.it,45.637,8.82952
nostr.eu.freedomrelay.dev,49.0524,14.4347
nostr.hifish.org,47.4009,8.57814
nostr.islandarea.net:443,35.4669,-97.6473
nostr.last.nl,52.6425,5.05972
nostr.liberty.fans,36.8767,-89.5879
nostr.mad-social.net,50.4754,12.3683
nostr.middling.mydns.jp,35.8099,140.12
nostr.mom:443,50.4754,12.3683
nostr.nodesmap.com,59.3293,18.0686
nostr.now,35.8099,140.12
nostr.overpay.com,29.7449,-95.5343
nostr.plantroon.com,50.1013,8.62643
nostr.quali.chat,60.1699,24.9384
nostr.relay.hedwig.sh,60.1699,24.9384
nostr.rtvslawenia.com,49.4543,11.0746
nostr.sathoarder.com,48.5734,7.75211
nostr.stakey.net,52.6485,4.73787
nostr.tabordalab.com,60.1699,24.9384
nostr.tac.lol,47.4748,-122.273
nostr.tagomago.me,42.3601,-71.0589
nostr.tail67ca90.ts.net,40.7128,-74.006
nostr.trepechov.com,49.4543,11.0746
nostr.twinkle.lol,51.902,7.6657
nostr.whitenode45.ddns.net,40.55,-74.4758
nostr.wild-vibes.ts.net,48.8575,2.35138
nostr.zoracle.org,45.6018,-121.185
nostras.app,38.7946,-106.535
nostrcity-club.fly.dev:443,38.7946,-106.535
nostrelay.circum.space:443,52.2245,8.826
nostria.at,48.3064,14.2861
nostrrelay.taylorperron.com,45.5029,-73.5723
offchain.pub:443,39.1585,-94.5728
paresia.zobrak.net,48.8575,2.35138
portal-relay.pareto.space,49.4521,11.0767
prl.plus,54.9486,21.7283
publico.159-54-134-72.sslip.io:443,20.5978,-100.33
pymd.kamp.site,38.9072,-77.0369
r.senx.io,50.6924,3.20113
relay-arg.zombi.cloudrodion.com,1.35208,103.82
relay-dev.satlantis.io,39.0438,-77.4874
relay-eu.pelican360.group,54.6872,25.2797
relay-rpi.edufeed.org:443,49.4521,11.0767
relay-us.zombi.cloudrodion.com,40.7862,-74.0743
relay.95.111.207.130.sslip.io,59.3293,18.0686
relay.agentry.com,42.8864,-78.8784
relay.angor.io,48.1046,11.6002
relay.artx.market,54.6513,-97.7685
relay.beginningend.com,35.2227,-97.4786
relay.bitlyfool.net,32.7767,-96.797
relay.bowlafterbowl.com,32.9483,-96.7299
relay.budabit.club,49.4543,11.0746
relay.chatbett.de,40.7128,-74.006
relay.cloistr.xyz,42.337,-77.3178
relay.conduit.market,38.7946,-106.535
relay.crovaxon.de,53.0045,7.41428
relay.cyberguy.fyi,52.3676,4.90414
relay.directsponsor.net,42.8864,-78.8784
relay.dwadziesciajeden.pl,52.2297,21.0122
relay.dyne.org,49.0291,8.35705
relay.earthly.city,32.7767,-96.797
relay.edufeed.org,49.4521,11.0767
relay.epochshield.com,19.076,72.8777
relay.favillakey.io,-27.4705,153.026
relay.fiatdenier.com,43.7787,-79.5393
relay.flashapp.me,43.6548,-79.3885
relay.fundstr.me,42.3601,-71.0589
relay.guggero.org,46.5971,9.59652
relay.hivescope.xyz,40.4332,-3.62431
relay.hivetalk.org,40.8302,-74.1299
relay.islandbitcoin.com,20.3898,78.0903
relay.jmoose.rocks,32.7767,-96.797
relay.keykeeper.world,40.7824,-74.0711
relay.kizuna-miki.com,35.694,139.754
relay.lanacoin-eternity.com,40.8302,-74.1299
relay.layer.systems:443,49.0291,8.35695
relay.lightning.pub:443,39.0438,-77.4874
relay.littlebitstudios.com,34.8688,-86.5502
relay.ltgnet.work:8443,51.0511,-114.075
relay.manneken.brussels,49.4543,11.0746
relay.mccormick.cx,52.3563,4.95714
relay.merovingian.chat,39.1008,-94.5811
relay.mitosystem.net,-23.5558,-46.6396
relay.mmwaves.de:443,48.8575,2.35138
relay.monero.love,52.2633,21.0283
relay.mostro.network,40.8302,-74.1299
relay.mwaters.net,50.9871,2.12554
relay.mypathtofire.de,42.8864,-78.8784
relay.nearhood.co.uk,51.5134,-0.0890675
relay.nmail.li,50.9871,2.12554
relay.noeudlibre.fr,50.6924,3.20113
relay.nostr.blockhenge.com,39.0438,-77.4874
relay.nostr.dev.br,48.1046,11.6002
relay.nostrcade.com,1.35208,103.82
relay.nostrconnect.com,41.5695,-83.9786
relay.nostrdam.com,35.694,139.754
relay.nostrhub.fr,48.1045,11.6004
relay.nostrian-conquest.com,41.223,-111.974
relay.nostrops.com,32.71,-96.6745
relay.nostu.be,40.4167,-3.70329
relay.notoshi.win,13.3622,100.983
relay.nyxmesh.net,52.3563,4.95714
relay.openspecs.uid.ovh,50.9871,2.12554
relay.pacsarcade.org,32.7767,-96.797
relay.phostrich.com,40.55,-74.4758
relay.piazza.today,48.122,11.589
relay.plebdevs.com,40.7128,-74.006
relay.plebeain.com,37.3598,-121.981
relay.pornstr.net,53.3498,-6.26031
relay.rebelbase.social,50.965,5.50082
relay.reckless.plebeian.app,51.5072,-0.127586
relay.routstr.com,59.4016,17.9455
relay.ru.ac.th,13.7607,100.627
relay.samt.st,40.8302,-74.1299
relay.satlantis.io,39.0438,-77.4874
relay.satsmarkt.club,52.3676,4.90414
relay.scuba323.com,40.8218,-74.45
relay.shychat.lol,39.8965,-80.1792
relay.silentmode.st,50.8933,6.05805
relay.snort.social,53.3498,-6.26031
relay.snotr.nl:49999,51.99,4.49861
relay.staging.plebeian.market:443,51.5072,-0.127586
relay.tapestry.ninja,40.8054,-74.0241
relay.wavlake.com,41.2619,-95.8608
relay.wellorder.net,45.5201,-122.99
relay0.gfcom.info,13.7653,100.647
relay01.lnfi.network,35.6764,139.65
relay1.plor.dev,43.1767,-89.7948
relay1.privkey.io,25.7617,-80.1918
relay2.angor.io,48.1046,11.6002
relay2.orangesync.tech,40.7128,-74.006
relayone.geektank.ai:443,39.0997,-94.5786
relayone.soundhsa.com,39.0997,-94.5786
scores.brainstorm.world,39.0997,-94.5786
slick.mjex.me,39.0418,-77.4744
social.amanah.eblessing.co,48.1046,11.6002
staging.yabu.me,35.6096,139.73
strfry.moestr.online,53.3498,-6.26031
support.flotilla.social,47.4748,-122.273
test.relays.nuts.cash,52.3676,4.90414
testr.nymble.world,40.8054,-74.0241
torly.smesh.lol,32.7767,-96.797
treuzkas.branruz.com,48.8575,2.35138
yabu.me,35.6096,139.73
zencrown.relay2aeon.quest,52.3061,4.6907
`;

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

function decodeTable(): Map<string, number> {
  const table = new Map<string, number>();
  for (let i = 0; i < BASE32.length; i++) {
    table.set(BASE32[i]!, i);
    const upper = BASE32[i]!.toUpperCase();
    if (upper !== BASE32[i]) table.set(upper, i);
  }
  return table;
}

const DECODE = decodeTable();

function parseDirectory(csv: string): GeoRelayEntry[] {
  const lines = csv.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const header = lines[0]!.split(',').map((h) => h.trim().toLowerCase());
  const okHeader = (header.length === 3 && header[0] === 'relay url' && header[1] === 'latitude' && header[2] === 'longitude');
  if (!okHeader) return [];
  const byHost = new Map<string, GeoRelayEntry>();
  const rad = Math.PI / 180;
  for (const line of lines.slice(1)) {
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length !== 3) continue;
    const [host, latRaw, lonRaw] = parts;
    const lat = Number(latRaw);
    const lon = Number(lonRaw);
    if (!host || !/^[a-z0-9.-]+(?::[0-9]{1,5})?$/i.test(host)) continue;
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) continue;
    const lr = lat * rad;
    const nr = lon * rad;
    const cl = Math.cos(lr);
    const entry: GeoRelayEntry = { host, lat, lon, ux: cl * Math.cos(nr), uy: cl * Math.sin(nr), uz: Math.sin(lr) };
    if (byHost.has(host)) continue;
    byHost.set(host, entry);
  }
  return [...byHost.values()].sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : a.lat - b.lat || a.lon - b.lon));
}

export const GEO_RELAYS: GeoRelayEntry[] = parseDirectory(GEO_RELAY_CSV);

/** Every bundled geo relay URL, used by the global Home geohash collector. */
export const ALL_GEO_RELAY_URLS: string[] = GEO_RELAYS.map((r) => `wss://${r.host}`);

export function normalizeGeohashForGeo(geohash: string): string | null {
  const g = geohash.trim().toLowerCase();
  if (!/^[0123456789bcdefghjkmnpqrstuvwxyz]{1,12}$/.test(g)) return null;
  return g;
}

/** Center of a geohash bounding box. */
export function decodeGeohashCenter(geohash: string): { lat: number; lon: number } | null {
  const g = normalizeGeohashForGeo(geohash);
  if (!g) return null;
  let latMin = -90;
  let latMax = 90;
  let lonMin = -180;
  let lonMax = 180;
  let isEven = true;
  for (const ch of g) {
    const cd = DECODE.get(ch);
    if (cd === undefined) continue;
    let mask = 16;
    while (mask > 0) {
      if (isEven) {
        const mid = (lonMin + lonMax) / 2;
        if ((cd & mask) !== 0) lonMin = mid;
        else lonMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if ((cd & mask) !== 0) latMin = mid;
        else latMax = mid;
      }
      isEven = !isEven;
      mask >>= 1;
    }
  }
  return { lat: (latMin + latMax) / 2, lon: (lonMin + lonMax) / 2 };
}

/** Up to `count` wss:// relay URLs closest to the geohash center, tie-broken by host. */
export function closestGeoRelays(geohash: string, count = 5): string[] {
  if (count <= 0) return [];
  const center = decodeGeohashCenter(geohash);
  if (!center || !GEO_RELAYS.length) return [];
  const rad = Math.PI / 180;
  const lat1 = center.lat * rad;
  const lon1 = center.lon * rad;
  const cosLat = Math.cos(lat1);
  const qx = cosLat * Math.cos(lon1);
  const qy = cosLat * Math.sin(lon1);
  const qz = Math.sin(lat1);
  const target = Math.min(count, GEO_RELAYS.length);
  const top: { host: string; score: number }[] = [];
  for (const entry of GEO_RELAYS) {
    const score = 1 - (qx * entry.ux + qy * entry.uy + qz * entry.uz);
    if (top.length === target) {
      const worst = top[target - 1]!;
      if (score > worst.score || (score === worst.score && entry.host >= worst.host)) continue;
    }
    let insertAt = top.length;
    while (insertAt > 0) {
      const prev = top[insertAt - 1]!;
      if (score < prev.score || (score === prev.score && entry.host < prev.host)) insertAt -= 1;
      else break;
    }
    top.splice(insertAt, 0, { host: entry.host, score });
    if (top.length > target) top.pop();
  }
  return top.map((r) => `wss://${r.host}`);
}
