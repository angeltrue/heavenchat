/**
 * Geohash relay directories.
 *
 * Bitchat's iOS/glub client ranks the vetted directory (online_relays_gps.csv) by
 * distance with a stable CSV-order tie-break; NYM's geohash origin allow-list and
 * iOS's ordering use a host-lexicographic tie-break for that same directory, and
 * Android/NYM upstream use the georelays directory (nostr_relays.csv) in CSV order.
 * Heaven bundles both full directories in this lazy chunk so publishing can target
 * the intersection accepted by NYM's proxy allow-list and glub's vetted-rank
 * geofilter, without shipping far-away fallback relays.
 *
 * Ranking uses 3D unit-sphere dot-product distance (monotone with haversine) and the
 * tie-break of the directory order being matched. The eager app bundle never imports
 * this module; geoRelaysLazy.ts loads it on demand.
 */

export interface GeoRelayEntry {
  host: string;
  lat: number;
  lon: number;
  ux: number;
  uy: number;
  uz: number;
}

/** Vetted directory (permissionlesstech/bitchat online_relays_gps.csv), CSV order. */
const VETTED_GEO_RELAY_CSV = `
Relay URL,Latitude,Longitude
relay.bitlyfool.net,32.7767,-96.797
relay.ditto.pub,43.6532,-79.3832
relay.solomonstr.com,43.6532,-79.3832
relay.veganostr.com,60.1699,24.9384
relay.mitosystem.net,-23.5558,-46.6396
nostr.pbfs.io,50.4754,12.3683
nostr.wecsats.io,43.6532,-79.3832
relay.satsmarkt.club,52.3676,4.90414
relay.chorus.community,50.1109,8.68213
nostr.quali.chat,60.1699,24.9384
no.str.cr,8.96171,-83.5246
relay.nostrnostr.net,43.6532,-79.3832
budabit.nostr1.com,40.7057,-74.0136
offchain.pub,39.1585,-94.5728
bcast.girino.org,43.6532,-79.3832
nostr-02.uid.ovh,50.9871,2.12554
relay.wisp.talk,49.4543,11.0746
schnorr.me,43.6532,-79.3832
nostr.tabordalab.com,60.1699,24.9384
relay.primal.net,43.6532,-79.3832
relay.bowlafterbowl.com,32.9483,-96.7299
relay.nostrian-conquest.com,41.223,-111.974
nostr.christiansass.de,50.1109,8.68213
nostrelay.circum.space,52.2245,8.826
relay.cyberguy.fyi,52.3676,4.90414
relay.olas.app,60.1699,24.9384
relay.duck1123.com,43.6532,-79.3832
relay.wavlake.com,41.2619,-95.8608
cs-relay.nostrdev.com,50.4754,12.3683
relay.aidatanorge.no,43.6532,-79.3832
relay.lightning.pub,39.0438,-77.4874
nostrride.io,43.6532,-79.3832
relay1.privkey.io,25.7617,-80.1918
nostr.zeroflux.net,50.4754,12.3683
relay.gorrdy.cz,50.1109,8.68213
relay.lanavault.space,60.1699,24.9384
denimroad.feeds.relay.tools,40.7057,-74.0136
relay.edufeed.org,49.4521,11.0767
relay.reckless.plebeian.app,51.5072,-0.127586
relay.nostr.black,43.6532,-79.3832
relay.vrtmrz.net,43.6532,-79.3832
relay.chatbett.de,40.7128,-74.006
relay.lanacoin-eternity.com,40.8302,-74.1299
temp.iris.to,43.6532,-79.3832
dare-sydney-ethical-aspect.trycloudflare.com,43.6532,-79.3832
chat-relay.zap-work.com,43.6532,-79.3832
relay.earthly.city,32.7767,-96.797
relay.plebeain.com,37.3598,-121.981
nos.lol,50.4754,12.3683
relayone.geektank.ai,39.0997,-94.5786
relay-dev.satlantis.io,39.0438,-77.4874
nostr.tail67ca90.ts.net,40.7128,-74.006
social.amanah.eblessing.co,48.1046,11.6002
portal-relay.pareto.space,49.4521,11.0767
zencrown.relay2aeon.quest,52.3061,4.6907
relay.npubhaus.com,43.6532,-79.3832
relay.getsafebox.app,43.6532,-79.3832
bbw-nostr.xyz,34.0549,-118.243
slick.mjex.me,39.0418,-77.4744
strfry.bonsai.com,39.0438,-77.4874
relay.s-w.art,43.6532,-79.3832
relay.mccormick.cx,52.3563,4.95714
nostr.sathoarder.com,48.5734,7.75211
nostr.davenov.com,50.1109,8.68213
nostr.jcera.eu,43.6532,-79.3832
dm-test-strfry-discovery.samt.st,43.6532,-79.3832
relay.t6x.host,40.8302,-74.1299
nostr.now,35.8099,140.12
relay.snotr.nl:49999,51.99,4.49861
relay.mypathtofire.de,42.8864,-78.8784
nostr.islandarea.net,35.4669,-97.6473
articles.layer3.news,37.3387,-121.885
nostr.malin.onl,43.6532,-79.3832
hasky.chat,40.7862,-74.0743
freelay.sovbit.host,60.1699,24.9384
nostr.trevena.info,43.6532,-79.3832
nostr.21crypto.ch,46.2044,6.14316
relay.silentmode.st,50.8933,6.05805
nostr.planix.org,43.6532,-79.3832
relay.nostrsigil.com,43.6532,-79.3832
relay.nostrfeed.com,60.1699,24.9384
relay.angor.io,48.1046,11.6002
relay.nostr-check.me,43.6532,-79.3832
relay.agentry.com,42.8864,-78.8784
adre.su,59.9311,30.3609
relay.wasabiwallet.io,43.6532,-79.3832
publico.159-54-134-72.sslip.io,20.5978,-100.33
relay.littlebitstudios.com,34.8688,-86.5502
relayone.soundhsa.com,39.0997,-94.5786
memlay.v0l.io,53.3498,-6.26031
relay.plebdevs.com,40.7128,-74.006
relay.nostrconnect.com,41.5695,-83.9786
relay-dev.gulugulu.moe,43.6532,-79.3832
nostr.zoracle.org,45.6018,-121.185
groups.beginningend.com,35.2227,-97.4786
wheat.oslim.dev,43.6532,-79.3832
relay.decentnewsroom.com,50.4754,12.3683
strfry.shock.network,39.0438,-77.4874
nostr-kyomu-haskell.onrender.com,37.7775,-122.397
nostr.computingcache.com,45.5341,-122.956
nostr.plantroon.com,50.1013,8.62643
nostrcheck.me,43.6532,-79.3832
testnet.samt.st,43.6532,-79.3832
relay-arg.zombi.cloudrodion.com,1.35208,103.82
relay.jmoose.rocks,32.7767,-96.797
nostr.carroarmato0.be,51.0355,4.48285
relay.snort.social,53.3498,-6.26031
nostr.data.haus,50.4754,12.3683
relay.paulstephenborile.com,49.4543,11.0746
greenart7c3.feeds.relay.tools,40.7057,-74.0136
public.crostr.com,43.6532,-79.3832
relay.qstr.app,50.1109,8.68213
relay.openspecs.uid.ovh,50.9871,2.12554
relay.samt.st,40.8302,-74.1299
nostr.azzamo.net,52.2633,21.0283
relay.sharegap.net,43.6532,-79.3832
dev.relay.stream,43.6532,-79.3832
relay.44billion.net,43.6532,-79.3832
relay.routstr.com,59.4016,17.9455
staging.yabu.me,35.6096,139.73
conduit-congee.fly.dev,38.7946,-106.535
dm-test-nostr-rs-42-disabled.samt.st,43.6532,-79.3832
relay.crovaxon.de,53.0045,7.41428
kirsten-swasey.spaces.flotilla.social,47.4748,-122.273
relay.nostr.dev.br,48.1046,11.6002
pymd.kamp.site,38.9072,-77.0369
relay.hivetalk.org,40.8302,-74.1299
nostr-02.yakihonne.com,1.32123,103.695
pyramid.solomonstr.com,43.6532,-79.3832
relay.monostr.com,50.4754,12.3683
top.testrelay.top,43.6532,-79.3832
relay.scuba323.com,40.8218,-74.45
nostr.emanuelemiani.it,45.637,8.82952
bitchat.nostr1.com,40.7057,-74.0136
relay.nostrcheck.me,43.6532,-79.3832
relay.piazza.today,48.122,11.589
relay.coinjoin.nl,43.6532,-79.3832
syb.lol,43.6532,-79.3832
nostr2.girino.org,43.6532,-79.3832
relay.bitos.space,43.6532,-79.3832
relay.fiatdenier.com,43.7787,-79.5393
relay.directsponsor.net,42.8864,-78.8784
gnostr.com,50.1113,8.71743
relay.nostrmap.net,60.1699,24.9384
relay-us.zombi.cloudrodion.com,40.7862,-74.0743
relay.nostr.com,50.1109,8.68213
nostr.bond,50.1109,8.68213
nostr.stakey.net,52.6485,4.73787
relay.bornheimer.app,50.1109,8.68213
nostr.last.nl,52.6425,5.05972
relay.merovingian.chat,39.1008,-94.5811
bridge.tagomago.me,42.3601,-71.0589
nostr.nodesmap.com,59.3293,18.0686
nostr.spicyz.io,43.6532,-79.3832
nostr.relay.hedwig.sh,60.1699,24.9384
relay.nmail.li,50.9871,2.12554
relay.formstr.app,43.6532,-79.3832
nostr.twinkle.lol,51.902,7.6657
nostr.mom,50.4754,12.3683
nostr-01.yakihonne.com,1.32123,103.695
relay.rebelbase.social,50.965,5.50082
nostr.bitcoiner.social,47.6743,-117.112
relay.nostrdam.com,35.694,139.754
nostrcity-club.fly.dev,38.7946,-106.535
relay.dwadziesciajeden.pl,52.2297,21.0122
relay.thewired.app,39.0438,-77.4874
relay.staging.plebeian.market,51.5072,-0.127586
relay.kilombino.com,43.6532,-79.3832
basspistol.org,49.0291,8.35696
relay.twentyone.ist,43.6532,-79.3832
relay.atsocy.com,43.6532,-79.3832
nostr.yutakobayashi.com,43.6532,-79.3832
free.relayted.de,50.1109,8.68213
relay.conduit.market,38.7946,-106.535
nostr.snowbla.de,50.4754,12.3683
dm-test-strfry-generic.samt.st,43.6532,-79.3832
relay2.0xprivacy.online,43.6532,-79.3832
relay.carlismo.mx,50.1109,8.68213
relay.loveisbitcoin.com,43.6532,-79.3832
nostr.woodpeckersnest.space,50.1109,8.68213
nostr-rs-relay.dev.fedibtc.com,39.0438,-77.4874
relay.plebeian.market,50.1109,8.68213
bucket.coracle.social,37.7775,-122.397
relay2.angor.io,48.1046,11.6002
relay.hazeem.xyz,43.6532,-79.3832
20pl.top,51.5072,-0.127586
relay.nostr.blockhenge.com,39.0438,-77.4874
relay.pacsarcade.org,32.7767,-96.797
relay.95.111.207.130.sslip.io,59.3293,18.0686
relay.i9.eti.br,43.6532,-79.3832
relay.anchorman.app,43.6532,-79.3832
nostrrelay.taylorperron.com,45.5029,-73.5723
cdn.satellite.earth,40.8302,-74.1299
relay.anchorman.lol,43.6532,-79.3832
relay.manneken.brussels,49.4543,11.0746
2-25-5-92.sslip.io,51.4998,-0.011072
nostr.trepechov.com,49.4543,11.0746
relay.satlantis.io,39.0438,-77.4874
nostr.eu.freedomrelay.dev,49.0524,14.4347
nostr-relay.xbytez.io,50.6924,3.20113
bitcoiner.social,47.6743,-117.112
relay.nostx.io,43.6532,-79.3832
nostr.rtvslawenia.com,49.4543,11.0746
strfry.moestr.online,53.3498,-6.26031
nostr.middling.mydns.jp,35.8099,140.12
n.kojira.io,43.6532,-79.3832
purplerelay.com,43.6532,-79.3832
relayrs.notoshi.win,43.6532,-79.3832
relay1.plor.dev,43.1767,-89.7948
relay.fountain.fm,43.6532,-79.3832
relay.btcforplebs.com,43.6532,-79.3832
nostr.hetuniversum.nl,43.6532,-79.3832
relay.ltgnet.work:8443,51.0511,-114.075
nostr.overmind.lol,43.6532,-79.3832
nostr-sweden.duckdns.org,52.52,13.405
relay.satsapp.me,50.4754,12.3683
relay.lotek-distro.com,43.6532,-79.3832
scores.brainstorm.world,39.0997,-94.5786
relay.tapestry.ninja,40.8054,-74.0241
nostr.sovereignservices.xyz,43.6532,-79.3832
relay.ru.ac.th,13.7607,100.627
relay.pornstr.net,53.3498,-6.26031
node.kommonzenze.de,49.4521,11.0767
relay.sincensura.org,43.6532,-79.3832
nostr.janx.com,43.6532,-79.3832
relay.nostr.net,43.6532,-79.3832
cyberspace.nostr1.com,40.7057,-74.0136
nostr.linky.fit,50.1109,8.68213
relay.nostar.org,43.6532,-79.3832
relay.hivescope.xyz,40.4332,-3.62431
nostr.tagomago.me,42.3601,-71.0589
relay-can.zombi.cloudrodion.com,43.6532,-79.3832
relay.phostrich.com,40.55,-74.4758
relay.statedmission.com,43.6532,-79.3832
relay.gulugulu.moe,43.6532,-79.3832
x.kojira.io,43.6532,-79.3832
bruh.samt.st,43.6532,-79.3832
relay.nostrverse.net,43.6532,-79.3832
relay.notoshi.win,13.3622,100.983
nostr.pro.aw,43.6532,-79.3832
support.flotilla.social,47.4748,-122.273
nostr-relay.corb.net,39.6478,-104.988
prl.plus,54.9486,21.7283
auth.nostr1.com,40.7057,-74.0136
relay.pprgb.app,43.6532,-79.3832
nostr-01.uid.ovh,50.9871,2.12554
relay.minibolt.info,43.6532,-79.3832
nostr.easycryptosend.it,43.6532,-79.3832
relay.beginningend.com,35.2227,-97.4786
relay.cloistr.xyz,42.337,-77.3178
soloco.nl,43.6532,-79.3832
nostr.mad-social.net,50.4754,12.3683
relay.dyne.org,49.0291,8.35705
relay.favillakey.io,-27.4705,153.026
relay-eu.pelican360.group,54.6872,25.2797
relay.artx.market,54.6513,-97.7685
relay.keykeeper.world,40.7824,-74.0711
relay.tnsor.network,43.6532,-79.3832
nostr.wild-vibes.ts.net,48.8575,2.35138
ec1.f7z.io,60.1699,24.9384
relay.nostrcade.com,1.35208,103.82
relay.nostrhub.fr,48.1045,11.6004
nip85-staging.nosfabrica.com,39.0997,-94.5786
offchain.bostr.online,43.6532,-79.3832
nostr.bgbitcoin.club,49.4543,11.0746
relay.noeudlibre.fr,50.6924,3.20113
r.senx.io,50.6924,3.20113
relay.nyxmesh.net,52.3563,4.95714
yabu.me,35.6096,139.73
nostr.girino.org,43.6532,-79.3832
relay.islandbitcoin.com,20.3898,78.0903
eusebioargueta.duckdns.org,20.5978,-100.33
nostria.at,48.3064,14.2861
test.relays.nuts.cash,52.3676,4.90414
nostr.liberty.fans,36.8767,-89.5879
nostr.culturanerd.it,50.1154,8.68058
relay.shychat.lol,39.8965,-80.1792
relay.budabit.club,49.4543,11.0746
nostr.88mph.life,52.1941,-2.21905
relay.mappingbitcoin.com,43.6532,-79.3832
relay2.orangesync.tech,40.7128,-74.006
vault.iris.to,43.6532,-79.3832
paresia.zobrak.net,48.8575,2.35138
bread.nostrsms.com,40.8218,-74.45
relay.froth.zone,60.1699,24.9384
nostr.alex71btc.com,43.6532,-79.3832
relay.czas.plus,50.1109,8.68213
relay2.veganostr.com,60.1699,24.9384
relay.jcera.eu,43.6532,-79.3832
relay.novospes.com,43.6532,-79.3832
relay.fundstr.me,42.3601,-71.0589
spamspamspamspam.rest,43.6532,-79.3832
relay.substation.ninja,43.6532,-79.3832
nosflare-leefcore.leefcore.workers.dev,43.6532,-79.3832
nostr.purpura.cloud,43.6532,-79.3832
nostr.satoshisfrens.win,43.6532,-79.3832
relay.colombiap2p.com,43.6532,-79.3832
testr.nymble.world,40.8054,-74.0241
relay.monero.love,52.2633,21.0283
nostriches.club,43.6532,-79.3832
relay.guggero.org,46.5971,9.59652
buzz.cashu.space,43.6532,-79.3832
relay.nearhood.co.uk,51.5134,-0.0890675
relay.hjkl.zip,43.6532,-79.3832
nostr-relay.cbrx.io,43.6532,-79.3832
relay.illuminodes.com,43.6532,-79.3832
relay01.lnfi.network,35.6764,139.65
macmini-umbrel.tail027f52.ts.net,50.1109,8.68213
spurline.safebox.dev,43.6532,-79.3832
relay.nostriches.club,43.6532,-79.3832
relay.epochshield.com,19.076,72.8777
relay.nostrops.com,32.71,-96.6745
nostr-rs-relay-ishosta.phamthanh.me,43.6532,-79.3832
relay.flashapp.me,43.6548,-79.3885
relay.mostro.network,40.8302,-74.1299
nostr.tac.lol,47.4748,-122.273
relay.kizuna-miki.com,35.694,139.754
inbox.scuba323.com,40.8218,-74.45
nostras.app,38.7946,-106.535
nostr.hifish.org,47.4009,8.57814
fanfares.nostr1.com,40.7057,-74.0136
nostr.bitcoinx.gr,49.0291,8.35696
relay.bnos.space,43.6532,-79.3832
torly.smesh.lol,32.7767,-96.797
nostr-relay.zimage.com,34.282,-118.439
nostr.2b9t.xyz,34.0549,-118.243
armada.sharegap.net,43.6532,-79.3832
nostr.chaima.info,51.5072,-0.127586
ribo.eu.nostria.app,43.6532,-79.3832
relay.nostu.be,40.4167,-3.70329
nostr.whitenode45.ddns.net,40.55,-74.4758
relay.layer.systems,49.0291,8.35695
relay0.gfcom.info,13.7653,100.647
relay.mmwaves.de,48.8575,2.35138
nostr.overpay.com,29.7449,-95.5343
treuzkas.branruz.com,48.8575,2.35138
relay-rpi.edufeed.org,49.4521,11.0767
nostr.thalheim.io,60.1699,24.9384
relay.wellorder.net,45.5201,-122.99
relay.mwaters.net,50.9871,2.12554
relay.staging.commonshub.brussels,49.4543,11.0746
nostr-verified.wellorder.net,45.5201,-122.99
nostr-pub.wellorder.net,45.5201,-122.99
`;

/** Upstream/georelays directory (permissionlesstech/georelays nostr_relays.csv), CSV order. */
const UPSTREAM_GEO_RELAY_CSV = `
Relay URL,Latitude,Longitude
2-25-5-92.sslip.io,48.8575,2.35138
21milionidinostr.duckdns.org,42.0665,12.4736
adre.su,59.9311,30.3609
archive.purplerelay.com,40.7357,-74.1724
articles.layer3.news,37.3387,-121.885
astro-relay.hmzzhproxy29127.workers.dev,40.7357,-74.1724
basspistol.org,49.0291,8.35696
bbw-nostr.xyz,34.0549,-118.243
bcast.girino.org,40.7357,-74.1724
bcast.seutoba.com.br,40.7357,-74.1724
bitchat.nostr1.com,40.7057,-74.0136
bitcoiner.social,39.1585,-94.5728
bitx.press,39.1374,-94.5786
blossom.circum.space,52.2245,8.826
bread.nostrsms.com,40.8218,-74.45
bridge.tagomago.me,42.3601,-71.0589
bruh.samt.st,40.7357,-74.1724
bruh.spaces.coracle.social,47.4748,-122.273
bucket.coracle.social,47.4748,-122.273
budabit.nostr1.com,40.7057,-74.0136
buzz.cashu.space,40.7357,-74.1724
cache.trustr.ing,43.6548,-79.3885
cdn.nostrcheck.me,40.7357,-74.1724
chat-relay.zap-work.com,40.7128,-74.006
chorus.bonsai.com,39.0438,-77.4874
conduit-congee.fly.dev,38.7946,-106.535
cordn.wire.hivetalk.org,37.8599,-122.24
cs-relay.nostrdev.com,50.4754,12.3683
cyberspace.nostr1.com,40.7057,-74.0136
dev.relay.stream,40.7357,-74.1724
dm-test-strfry-discovery.samt.st,40.7357,-74.1724
dm.nospeak.chat,60.1699,24.9384
ec1.f7z.io,60.1699,24.9384
ec2.f7z.io,60.1699,24.9384
ephemeral.mantra.press,-33.9221,18.4231
eune1.relay.camelus.app,60.1699,24.9384
eusebioargueta.duckdns.org,20.5978,-100.33
fanfares.nostr1.com,40.7057,-74.0136
free.relayted.de,50.1109,8.68213
freelay.sovbit.host,60.1699,24.9384
futr.cricher.ca,40.7357,-74.1724
gnostr.com,50.1113,8.71743
hasky.chat,40.7824,-74.0711
kirsten-swasey.spaces.flotilla.social,47.4748,-122.273
m.kojira.io,40.7357,-74.1724
macmini-umbrel.tail027f52.ts.net,50.1109,8.68213
mc.cheagana.com,-24.7319,-56.0205
memlay.v0l.io,53.3498,-6.26031
mrelay.nosquerade.app,40.7128,-74.006
n.kojira.io,40.7357,-74.1724
nexus-br.libernet.app,40.7357,-74.1724
nip13.girino.org,40.7357,-74.1724
nip85-staging.nosfabrica.com,39.0997,-94.5786
no.str.cr,9.3674,-83.6971
node.kommonzenze.de,49.4521,11.0767
node.veeu.me,32.7767,-96.797
nos.donp.org,37.4719,-121.92
nos.lol,50.4754,12.3683
nosflare-leefcore.leefcore.workers.dev,40.7357,-74.1724
nostr-01.uid.ovh,48.5734,7.75211
nostr-01.yakihonne.com,1.32123,103.695
nostr-02.yakihonne.com,1.32123,103.695
nostr-check.me,40.7357,-74.1724
nostr-kyomu-haskell.onrender.com,37.7775,-122.397
nostr-relay.cashstack.nl,34.0549,-118.243
nostr-relay.cbrx.io,40.7357,-74.1724
nostr-relay.corb.net,39.6478,-104.988
nostr-relay.xbytez.io,50.6924,3.20113
nostr-relay.zimage.com,34.282,-118.439
nostr-rs-relay-ishosta.phamthanh.me,40.7357,-74.1724
nostr-rs-relay.dev.fedibtc.com,39.0438,-77.4874
nostr-sweden.duckdns.org,52.52,13.405
nostr.0x7e.xyz,47.4949,8.71954
nostr.21crypto.ch,46.2044,6.14316
nostr.2h2o.io,39.6323,-86.8579
nostr.88mph.life,52.1941,-2.21905
nostr.aguiarvieira.pt,50.7012,3.21501
nostr.azzamo.net,52.2633,21.0283
nostr.bgbitcoin.club,49.4543,11.0746
nostr.bitcoiner.social,39.1585,-94.5728
nostr.bond,50.1109,8.68213
nostr.carroarmato0.be,51.0355,4.48285
nostr.casabitcoin.space,40.7357,-74.1724
nostr.computingcache.com,45.5341,-122.956
nostr.culturanerd.it,50.1154,8.68058
nostr.data.haus,50.4754,12.3683
nostr.easycryptosend.it,40.7357,-74.1724
nostr.girino.org,40.7357,-74.1724
nostr.guion.io,40.7357,-74.1724
nostr.hetuniversum.nl,40.7357,-74.1724
nostr.hifish.org,47.4009,8.57814
nostr.islandarea.net,35.4669,-97.6473
nostr.janx.com,40.7357,-74.1724
nostr.last.nl,52.6692,5.07639
nostr.liberty.fans,36.8767,-89.5879
nostr.mad-social.net,50.4754,12.3683
nostr.malin.onl,40.7357,-74.1724
nostr.mehdibekhtaoui.com,50.4832,3.01584
nostr.middling.mydns.jp,35.8099,140.12
nostr.mom,50.4754,12.3683
nostr.myshosholoza.co.za,52.3913,4.66545
nostr.now,35.8099,140.12
nostr.overmind.lol,40.7357,-74.1724
nostr.pbfs.io,50.4754,12.3683
nostr.pixell.cloud,43.6214,1.43139
nostr.pro.aw,40.7357,-74.1724
nostr.projectsea.net,42.9873,-81.2275
nostr.purpura.cloud,40.7357,-74.1724
nostr.quali.chat,60.1699,24.9384
nostr.relay.hedwig.sh,60.1699,24.9384
nostr.rodderscode.com,40.7357,-74.1724
nostr.rtvslawenia.com,49.4543,11.0746
nostr.sathoarder.com,48.5734,7.75211
nostr.satoshisfrens.win,40.7357,-74.1724
nostr.satsmonitor.org,52.3563,4.95714
nostr.snowbla.de,50.4754,12.3683
nostr.sovereignservices.xyz,40.7357,-74.1724
nostr.spicyz.io,40.7357,-74.1724
nostr.stakey.net,52.6485,4.73787
nostr.tagomago.me,42.3601,-71.0589
nostr.trcjr.xyz,35.3821,-78.5486
nostr.trepechov.com,49.4543,11.0746
nostr.twinkle.lol,50.1109,8.68213
nostr.wecsats.io,40.7357,-74.1724
nostr.woodpeckersnest.space,50.1109,8.68213
nostr.yutakobayashi.com,40.7357,-74.1724
nostr.zeroflux.net,50.4754,12.3683
nostr2.girino.org,40.7357,-74.1724
nostras.app,38.7946,-106.535
nostrcheck.me,40.7357,-74.1724
nostrelay.circum.space,52.2245,8.826
nostria.at,48.3064,14.2861
nostriches.club,40.7357,-74.1724
nostrrelay.taylorperron.com,45.5029,-73.5723
nostrride.io,40.7357,-74.1724
offchain.pub,39.1585,-94.5728
openrelay.ziomc.com,45.4642,9.18998
paresia.zobrak.net,48.8575,2.35138
plebchain.club,40.7357,-74.1724
portal-relay.pareto.space,49.0291,8.35696
private.nmail.li,50.9871,2.12554
public.crostr.com,40.7357,-74.1724
publico.159-54-134-72.sslip.io,20.5978,-100.33
purplerelay.com,40.7357,-74.1724
pymd.kamp.site,38.9072,-77.0369
pyramid.solomonstr.com,40.7357,-74.1724
r.senx.io,50.6924,3.20113
rel4ynostr.immortalist.dpdns.org,40.7357,-74.1724
relay-can.zombi.cloudrodion.com,43.6532,-79.3832
relay-dev.gulugulu.moe,40.7357,-74.1724
relay-dev.satlantis.io,39.0438,-77.4874
relay-fra.zombi.cloudrodion.com,48.8575,2.35138
relay-testnet.k8s.layer3.news,37.3387,-121.885
relay-us.zombi.cloudrodion.com,32.9559,-96.6959
relay.21pay.org,40.7357,-74.1724
relay.44billion.net,40.7357,-74.1724
relay.agentry.com,42.8864,-78.8784
relay.aidatanorge.no,40.7357,-74.1724
relay.anchorman.app,40.7357,-74.1724
relay.anchorman.lol,40.7357,-74.1724
relay.angor.io,48.1045,11.6004
relay.artiostr.ch,40.7357,-74.1724
relay.asin-hhc.org,45.5341,-122.956
relay.atsocy.com,40.7357,-74.1724
relay.beginningend.com,35.2227,-97.4786
relay.binaryrobot.com,40.7357,-74.1724
relay.bitlyfool.net,32.9559,-96.6959
relay.bitos.space,40.7357,-74.1724
relay.bnos.space,40.7357,-74.1724
relay.bornheimer.app,50.1109,8.68213
relay.bowlafterbowl.com,32.9483,-96.7299
relay.btcforplebs.com,40.7357,-74.1724
relay.budabit.club,49.4543,11.0746
relay.camelus.app,45.5201,-122.99
relay.carlismo.mx,50.1109,8.68213
relay.chatbett.de,40.7128,-74.006
relay.chorus.community,50.1109,8.68213
relay.circum.space,52.2245,8.826
relay.cloistr.xyz,42.337,-77.3178
relay.cobranzas.com,40.7357,-74.1724
relay.coinjoin.nl,40.7357,-74.1724
relay.colombiap2p.com,43.6532,-79.3832
relay.conduit.market,38.7946,-106.535
relay.crovaxon.de,53.0777,7.41516
relay.cyberguy.fyi,52.3676,4.90414
relay.czas.plus,50.1109,8.68213
relay.decentnewsroom.com,50.4754,12.3683
relay.degmods.com,50.4754,12.3683
relay.digitalhowl.ch,40.7357,-74.1724
relay.directsponsor.net,42.8864,-78.8784
relay.ditto.pub,40.7357,-74.1724
relay.dreamith.to,40.7357,-74.1724
relay.duck1123.com,40.7357,-74.1724
relay.dwadziesciajeden.pl,52.2297,21.0122
relay.dyne.org,49.0291,8.35705
relay.earthly.city,43.9843,-121.224
relay.edufeed.org,49.4521,11.0767
relay.elisym.network,39.0438,-77.4874
relay.epochshield.com,19.076,72.8777
relay.famillevital.club,50.6924,3.20113
relay.favillakey.io,-27.4705,153.026
relay.flashapp.me,43.6548,-79.3885
relay.formstr.app,3.13192,101.684
relay.froth.zone,60.1699,24.9384
relay.fundstr.me,42.3601,-71.0589
relay.getsafebox.app,43.6532,-79.3832
relay.gorrdy.cz,50.1109,8.68213
relay.grunq.com,50.3986,8.07958
relay.guggero.org,46.5971,9.59652
relay.gulugulu.moe,40.7357,-74.1724
relay.hazeem.xyz,40.7357,-74.1724
relay.hivescope.xyz,40.4332,-3.62431
relay.hivetalk.org,40.8302,-74.1299
relay.hjkl.zip,40.7357,-74.1724
relay.hybridenterprise.net,52.3676,4.90414
relay.i9.eti.br,40.7357,-74.1724
relay.illuminodes.com,40.7357,-74.1724
relay.islandbitcoin.com,20.3898,78.0903
relay.iyou.me,60.1699,24.9384
relay.keykeeper.world,40.7824,-74.0711
relay.kiawtzin.com,60.1699,24.9384
relay.kilombino.com,40.7357,-74.1724
relay.kizuna-miki.com,35.694,139.754
relay.kobo.plebeian.app,51.5072,-0.127586
relay.lanthings.com,45.4666,11.1817
relay.layer.systems,40.7357,-74.1724
relay.lightning.pub,39.0438,-77.4874
relay.littlebitstudios.com,34.8688,-86.5502
relay.lotek-distro.com,40.7357,-74.1724
relay.loveisbitcoin.com,40.7357,-74.1724
relay.ltgnet.work:8443,51.0511,-114.075
relay.manneken.brussels,49.4543,11.0746
relay.mappingbitcoin.com,40.7357,-74.1724
relay.mccormick.cx,52.3563,4.95714
relay.minibolt.info,40.7357,-74.1724
relay.monero.love,52.2633,21.0283
relay.monostr.com,50.4754,12.3683
relay.mostro.network,40.8302,-74.1299
relay.nearhood.co.uk,51.5134,-0.0890675
relay.nmail.li,50.9871,2.12554
relay.nostr-check.me,40.7357,-74.1724
relay.nostr.black,40.7128,-74.006
relay.nostr.blockhenge.com,39.0438,-77.4874
relay.nostr.com,43.6532,-79.3832
relay.nostr.net,40.7357,-74.1724
relay.nostrasia.net,40.7357,-74.1724
relay.nostrcade.com,41.8833,-87.6324
relay.nostrcheck.me,40.7357,-74.1724
relay.nostrface.co,51.5072,-0.127586
relay.nostrfeed.com,60.1699,24.9384
relay.nostrhub.fr,48.1045,11.6004
relay.nostrian-conquest.com,41.223,-111.974
relay.nostriches.club,40.7357,-74.1724
relay.nostrmap.net,48.8575,2.35138
relay.nostrops.com,32.71,-96.6745
relay.nostrsigil.com,40.7357,-74.1724
relay.nostrverse.net,40.7357,-74.1724
relay.nostx.io,40.7357,-74.1724
relay.notoshi.win,13.7814,100.545
relay.npubhaus.com,40.7357,-74.1724
relay.nuts.cash,52.3676,4.90414
relay.nyxmesh.net,52.3563,4.95714
relay.openmind.travel,40.7357,-74.1724
relay.openresist.com,40.7357,-74.1724
relay.pacsarcade.org,32.7767,-96.797
relay.paulstephenborile.com,49.4543,11.0746
relay.paytaca.com,60.1699,24.9384
relay.phostrich.com,40.55,-74.4758
relay.piazza.today,51.5072,-0.127586
relay.pigeoncoin.net,40.7357,-74.1724
relay.plebchain.club,40.7357,-74.1724
relay.plebeian.market,50.1109,8.68213
relay.pornstr.net,53.3498,-6.26031
relay.pprgb.app,40.7357,-74.1724
relay.primal.net,40.7357,-74.1724
relay.qstr.app,50.1109,8.68213
relay.rebelbase.social,50.7395,3.23603
relay.reckless.plebeian.app,51.5072,-0.127586
relay.ru.ac.th,13.7607,100.627
relay.s-w.art,40.7357,-74.1724
relay.samt.st,40.8302,-74.1299
relay.satlantis.io,39.0438,-77.4874
relay.satsapp.me,50.4754,12.3683
relay.satsmarkt.club,52.6907,4.8181
relay.scuba323.com,40.8218,-74.45
relay.shadowbip.com,54.352,18.6466
relay.sharegap.net,40.7357,-74.1724
relay.shychat.lol,39.8965,-80.1792
relay.sigit.io,50.4754,12.3683
relay.silentmode.st,50.8933,6.05805
relay.sincensura.org,40.7357,-74.1724
relay.snort.social,53.3498,-6.26031
relay.snotr.nl:49999,51.8247,5.87017
relay.solomonstr.com,40.7357,-74.1724
relay.statedmission.com,40.7357,-74.1724
relay.t6x.host,40.8302,-74.1299
relay.tapestry.ninja,40.8054,-74.0241
relay.thunderegg.us,37.3387,-121.885
relay.tnsor.network,40.7357,-74.1724
relay.tortuganet.com,39.0945,-94.5812
relay.trustr.ing,43.6548,-79.3885
relay.underorion.se,50.1109,8.68213
relay.veganostr.com,60.1699,24.9384
relay.vinculum0.net,50.4754,12.3683
relay.vrtmrz.net,40.7357,-74.1724
relay.wasabiwallet.io,40.7357,-74.1724
relay.zone667.com,60.1699,24.9384
relay0.noim.ai,40.7357,-74.1724
relay001.nodusretis.org,50.6924,3.20113
relay002.nodusretis.org,50.6924,3.20113
relay01.lnfi.network,35.6764,139.65
relay1.plor.dev,43.1767,-89.7948
relay1.privkey.io,25.7617,-80.1918
relay2.0xprivacy.online,40.7357,-74.1724
relay2.angor.io,48.1045,11.6004
relay2.nostrface.co,34.0549,-118.243
relay2.orangesync.tech,40.7128,-74.006
relay2.veganostr.com,60.1699,24.9384
relayone.geektank.ai,39.0997,-94.5786
relayone.soundhsa.com,39.0997,-94.5786
relayrs.notoshi.win,40.7357,-74.1724
ribo.eu.nostria.app,40.7357,-74.1724
ribo.nostria.app,40.7357,-74.1724
ribo.us.nostria.app,40.7357,-74.1724
rilo.nostria.app,40.7357,-74.1724
schnorr.me,40.7357,-74.1724
scores.brainstorm.world,39.0997,-94.5786
slick.mjex.me,39.0418,-77.4744
social.amanah.eblessing.co,48.1045,11.6004
soloco.nl,40.7357,-74.1724
spamspamspamspam.rest,40.7357,-74.1724
spurline.safebox.dev,43.6532,-79.3832
staging.yabu.me,35.6096,139.73
strfry-relay.imdev.works,40.7357,-74.1724
strfry.bonsai.com,39.0438,-77.4874
strfry.elswa-dev.online,50.1109,8.68213
strfry.jeannesbryan.my.id,40.7357,-74.1724
strfry.shock.network,39.0438,-77.4874
strfry.throwawayaccount.com,42.8864,-78.8784
support.flotilla.social,47.4748,-122.273
syb.lol,40.7357,-74.1724
temp.iris.to,40.7357,-74.1724
test.relays.nuts.cash,52.3676,4.90414
testnet.samt.st,40.7357,-74.1724
testr.nymble.world,40.8054,-74.0241
top.testrelay.top,40.7357,-74.1724
towarzystwo.czas.live,45.5019,-73.5674
vault.iris.to,40.7357,-74.1724
veil.contact,50.9871,2.12554
wheat.oslim.dev,40.7357,-74.1724
x.kojira.io,40.7357,-74.1724
yabu.me,35.6096,139.73
ynostr.yael.at,60.1699,24.9384
zencrown.relay2aeon.quest,52.3061,4.6907
`;

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

/** glub's default client geofilter ceiling (vetted-directory rank). */
export const GEO_VETTED_RANK_LIMIT = 20;
/** Relays per directory used for outbound geohash chat/reactions. */
export const GEO_PUBLISH_CLOSE_COUNT = 5;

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
  const out: GeoRelayEntry[] = [];
  const seen = new Set<string>();
  const rad = Math.PI / 180;
  for (const line of lines.slice(1)) {
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length !== 3) continue;
    const [host, latRaw, lonRaw] = parts;
    const lat = Number(latRaw);
    const lon = Number(lonRaw);
    if (!host || !/^[a-z0-9.-]+(?::[0-9]{1,5})?$/i.test(host)) continue;
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) continue;
    if (seen.has(host)) continue;
    seen.add(host);
    const lr = lat * rad;
    const nr = lon * rad;
    const cl = Math.cos(lr);
    out.push({ host, lat, lon, ux: cl * Math.cos(nr), uy: cl * Math.sin(nr), uz: Math.sin(lr) });
  }
  return out;
}

/** Full vetted directory in its original CSV order. */
export const GEO_RELAYS: GeoRelayEntry[] = parseDirectory(VETTED_GEO_RELAY_CSV);
/** Full upstream/georelays directory in its original CSV order. */
export const UPSTREAM_GEO_RELAYS: GeoRelayEntry[] = parseDirectory(UPSTREAM_GEO_RELAY_CSV);

function candidateVettedRelays(): GeoRelayEntry[] {
  // Only the first five hosts per co-located group (host tie-break, iOS/NYM order)
  // can enter a vetted top-five slice; the others would only waste sockets in the
  // global Home collector. This preserves the original 210-entry subscription set.
  const groups = new Map<string, GeoRelayEntry[]>();
  for (const entry of GEO_RELAYS) {
    const key = `${entry.lat},${entry.lon}`;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(entry);
  }
  const out: GeoRelayEntry[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
    out.push(...group.slice(0, GEO_PUBLISH_CLOSE_COUNT));
  }
  return out;
}

/** Every bundled top-five-eligible vetted relay URL, used by the global Home collector. */
export const ALL_GEO_RELAY_URLS: string[] = candidateVettedRelays().map((r) => `wss://${r.host}`);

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

type TieMode = 'host' | 'index';

interface RankedEntry {
  entry: GeoRelayEntry;
  score: number;
  index: number;
}

function rankEntries(entries: GeoRelayEntry[], geohash: string, tie: TieMode): RankedEntry[] {
  const center = decodeGeohashCenter(geohash);
  if (!center || !entries.length) return [];
  const rad = Math.PI / 180;
  const lat1 = center.lat * rad;
  const lon1 = center.lon * rad;
  const cosLat = Math.cos(lat1);
  const qx = cosLat * Math.cos(lon1);
  const qy = cosLat * Math.sin(lon1);
  const qz = Math.sin(lat1);
  const ranked: RankedEntry[] = entries.map((entry, index) => ({
    entry,
    score: 1 - (qx * entry.ux + qy * entry.uy + qz * entry.uz),
    index,
  }));
  ranked.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    if (tie === 'host') return a.entry.host < b.entry.host ? -1 : a.entry.host > b.entry.host ? 1 : 0;
    return a.index - b.index;
  });
  return ranked;
}

function urlsOf(ranked: RankedEntry[], count: number): string[] {
  const n = Math.max(0, Math.min(Math.floor(count), ranked.length));
  return ranked.slice(0, n).map((r) => `wss://${r.entry.host}`);
}

/** Up to `count` wss:// relay URLs closest to the geohash center in the vetted directory (host tie-break). */
export function closestGeoRelays(geohash: string, count = 5): string[] {
  if (count <= 0) return [];
  return urlsOf(rankEntries(GEO_RELAYS, geohash, 'host'), count);
}

/** Vetted-directory closest relays using glub's CSV-order tie-break. */
export function closestGlubGeoRelays(geohash: string, count = 5): string[] {
  if (count <= 0) return [];
  return urlsOf(rankEntries(GEO_RELAYS, geohash, 'index'), count);
}

/** Upstream/georelays closest relays using Android/NYM's CSV-order tie-break. */
export function closestUpstreamGeoRelays(geohash: string, count = 5): string[] {
  if (count <= 0) return [];
  return urlsOf(rankEntries(UPSTREAM_GEO_RELAYS, geohash, 'index'), count);
}

/** Receive/subscribe relay set for an open channel (near vetted/glub/upstream plus built-ins). */
export function channelGeoRelays(geohash: string, fallback: string[]): string[] {
  return [
    ...new Set([
      ...closestGeoRelays(geohash, 15),
      ...closestGlubGeoRelays(geohash, 5),
      ...closestUpstreamGeoRelays(geohash, 5),
      ...fallback,
    ]),
  ];
}

const publishCache = new Map<string, string[]>();

/**
 * Outbound relays for geohash chat messages/reactions.
 *
 * Every URL is either in NYM's geohash origin allow-list (union of host-tie-broken
 * vetted top five and upstream top five) or one of glub/iOS's vetted CSV-order top
 * five, and every vetted relay included ranks within glub's default rank ceiling
 * (20). Far built-in relays are deliberately excluded: NYM's proxy drops kind
 * 20000/20001 frames from outside its allow-list, and glub drops copies sourced from
 * vetted relays ranked worse than 20.
 */
export function geohashPublishRelays(geohash: string): string[] {
  const g = normalizeGeohashForGeo(geohash);
  if (!g) return [];
  const cached = publishCache.get(g);
  if (cached) return [...cached];

  const glubOrder = rankEntries(GEO_RELAYS, g, 'index');
  const nymVettedOrder = rankEntries(GEO_RELAYS, g, 'host');
  const upstreamOrder = rankEntries(UPSTREAM_GEO_RELAYS, g, 'index');
  if (!glubOrder.length && !upstreamOrder.length) return [];
  const glubRank = new Map<string, number>();
  for (let i = 0; i < glubOrder.length; i++) glubRank.set(glubOrder[i]!.entry.host, i + 1);
  const vettedHosts = new Set(GEO_RELAYS.map((e) => e.host));

  const out: string[] = [];
  const added = new Set<string>();
  const addHost = (host: string): void => {
    if (added.has(host)) return;
    added.add(host);
    out.push(`wss://${host}`);
  };

  // glub-only and iOS/glub shared top five (all within glub rank 1..5).
  for (const r of glubOrder.slice(0, GEO_PUBLISH_CLOSE_COUNT)) addHost(r.entry.host);

  let nymAllowIncluded = false;
  const addNymAllowed = (r: RankedEntry): void => {
    const host = r.entry.host;
    const rank = glubRank.get(host);
    // Upstream-only relays are not monitored by glub's vetted server, so their
    // absence from the vetted ranking cannot trip its geofilter.
    if (rank !== undefined && rank > GEO_VETTED_RANK_LIMIT) return;
    if (!added.has(host)) nymAllowIncluded = true;
    addHost(host);
  };
  // NYM's vetted allow-list slice (also iOS host-order top five).
  for (const r of nymVettedOrder.slice(0, GEO_PUBLISH_CLOSE_COUNT)) addNymAllowed(r);
  // Android/Bitchat upstream top five, also in NYM's allow-list.
  for (const r of upstreamOrder.slice(0, GEO_PUBLISH_CLOSE_COUNT)) addNymAllowed(r);

  // Always keep at least one NYM-allowed relay: if every allowed candidate fell
  // beyond glub's ceiling (only plausible for degenerate all-co-located cells),
  // pick the best-ranked allowed one rather than silently failing NYM delivery.
  if (!nymAllowIncluded) {
    const fallback = nymVettedOrder[0] ?? upstreamOrder[0];
    if (fallback) addHost(fallback.entry.host);
  }
  void vettedHosts;

  if (publishCache.size >= 256) publishCache.delete(publishCache.keys().next().value as string);
  publishCache.set(g, [...out]);
  return out;
}
