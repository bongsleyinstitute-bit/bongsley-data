/* Friendly card and set names for the Discord bot's data file (data/faded-cards.json).
   Keep in step with the same lists in the site's assets/js/tools-common.js. */
export const SETS = {
  seriestwomis: "Series 2 Misprints", seriestwopro: "Series 2 Promos", seriestremis: "Series 3 Misprints", seriestrepro: "Series 3 Promos",
  series4mis: "Series 4 Misprints", series4pro: "Series 4 Promos", series5mis: "Series 5 Misprints", series5pro: "Series 5 Promos",
  hybridmis: "Hybrid Misprints", hybridpro: "Hybrid Promos", firstedition: "First Edition", neongenone: "Neon Gen One", gildedgenone: "Gilded Gen One",
  christmaspro: "Christmas Promos", halloweenpro: "Halloween Promos", easterpro: "Easter Promos", valentinepro: "Valentine's Promos", "4thofjulypro": "4th of July Promos",
  collabpromos: "Collab Promos", fadedclothes: "Faded Clothes", fadedmusic: "Faded Music", flats: "Flats", gardenboosty: "Garden Boosts", characters: "Characters",
  whitelist: "Whitelist", packs: "Packs", seriesonepac: "Series 1 Packs",
  s1mis: "Series 1 Misprints", s1pro: "Series 1 Promos", fmlogoblend: "Logo Blend", umfadedpromo: "Upland Promo", fadedmonsuta: 'Faded Logo "misprint"', fmlogo: "Faded Monsuta Logo", unidickdrip: "UniDick PFPs"
};
export const SERIES1 = new Set(["ajshatterswo", "bilbobongin", "cheddahdan", "dubesmagee", "eldertreetok", "hypnozong", "senseistarby", "waxykathypro"]);
export const OVERRIDES = { 228558: { name: 'Faded Logo "misprint"', max: 100 }, 326180: { set: "fmlogo" }, 791354: { name: "UniDick PFPs" } };
export function setOf(t) {
  const o = OVERRIDES[t.id] || {};
  return o.set || (SERIES1.has(t.schema) ? (Number(t.max) > 0 ? "s1mis" : "s1pro") : t.schema);
}
export const setName = s => SETS[s] || s;
export const cardName = t => (OVERRIDES[t.id] && OVERRIDES[t.id].name) || t.name || "Template #" + t.id;
