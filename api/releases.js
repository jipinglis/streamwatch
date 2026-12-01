/**
 * StreamWatch backend — Vercel Serverless Function.
 * Route: /api/releases  (Vercel maps the file path api/releases.js to this URL)
 *
 * Reads secrets from the Vercel project's Environment Variables:
 *   - WATCHMODE_API_KEY   (primary release source; required)
 *   - TMDB_API_KEY        (plot, cast, image, score; required)
 *   - OMDB_API_KEY        (optional image fallback)
 */

const SERVICE_MATCHERS = [
  { id: "apple", test: (n) => n.includes("apple tv") },
  { id: "prime", test: (n) => n.includes("prime video") || n === "amazon prime" },
  { id: "hbo", test: (n) => n === "max" || n.includes("hbo max") },
  { id: "hulu", test: (n) => n === "hulu" },
  { id: "netflix", test: (n) => n === "netflix" },
  { id: "paramount", test: (n) => n.includes("paramount+") || n.includes("paramount plus") },
];

const PER_GROUP_CAP = 8;
const SERVICE_IDS = ["apple", "prime", "hbo", "hulu", "netflix", "paramount"];

function iso(d) { return d.toISOString().slice(0, 10); }
function compact(isoDate) { return isoDate.replace(/-/g, ""); }
function humanDate(isoDate) {
  if (!isoDate) return "TBA";
  const d = new Date(isoDate + "T00:00:00Z");
  if (isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}
function normKey(s) {
  return (s || "").toLowerCase().replace(/\s*\([^)]*\)\s*$/g, "").replace(/\s+/g, " ").trim();
}
async function getJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error("HTTP " + res.status + " for " + url.split("?")[0]);
  return res.json();
}

async function resolveSources(wmKey) {
  const sources = await getJson("https://api.watchmode.com/v1/sources/?apiKey=" + encodeURIComponent(wmKey));
  const byService = {};
  for (const s of sources) {
    if (s.type !== "sub") continue;
    if (Array.isArray(s.regions) && s.regions.length && !s.regions.includes("US")) continue;
    const name = (s.name || "").toLowerCase().trim();
    const match = SERVICE_MATCHERS.find((m) => m.test(name));
    if (!match) continue;
    (byService[match.id] = byService[match.id] || []).push(s.id);
  }
  return byService;
}

async function tmdbEnrich(kind, id, tmdbKey) {
  try {
    const j = await getJson(
      "https://api.themoviedb.org/3/" + kind + "/" + id +
      "?api_key=" + encodeURIComponent(tmdbKey) + "&append_to_response=credits",
    );
    const cast = (j.credits && j.credits.cast ? j.credits.cast : [])
      .slice(0, 3).map((c) => c.name).join(", ");
    const image = j.backdrop_path ? "https://image.tmdb.org/t/p/w780" + j.backdrop_path
      : j.poster_path ? "https://image.tmdb.org/t/p/w500" + j.poster_path : null;
    const score = (j.vote_count || 0) > 0 && typeof j.vote_average === "number"
      ? Math.round(j.vote_average * 10) : null;
    return { overview: (j.overview || "").trim(), tagline: (j.tagline || "").trim() || null,
      stars: cast || "Cast TBA", image, score };
  } catch (e) { return null; }
}

async function omdbPoster(title, year, omdbKey) {
  try {
    const y = year ? "&y=" + year : "";
    const j = await getJson("https://www.omdbapi.com/?apikey=" + encodeURIComponent(omdbKey) +
      "&t=" + encodeURIComponent(title) + y);
    if (j && j.Poster && j.Poster !== "N/A" && /^https?:\/\//i.test(j.Poster)) return j.Poster;
  } catch (e) { /* ignore */ }
  return null;
}

async function buildServiceTitles(serviceId, releases, todayIso, tmdbKey, omdbKey) {
  const buckets = { released: [], upcoming: [] };
  const seen = new Set();
  for (const r of releases) {
    const date = r.source_release_date || "";
    if (!date) continue;
    const group = date <= todayIso ? "released" : "upcoming";
    const key = group + "::" + (r.tmdb_id || normKey(r.title));
    if (seen.has(key)) continue;
    seen.add(key);
    buckets[group].push(r);
  }
  buckets.released.sort((a, b) => (b.source_release_date || "").localeCompare(a.source_release_date || ""));
  buckets.upcoming.sort((a, b) => (a.source_release_date || "").localeCompare(b.source_release_date || ""));

  const out = [];
  for (const group of ["released", "upcoming"]) {
    const top = buckets[group].slice(0, PER_GROUP_CAP);
    const mapped = await Promise.all(top.map(async (r) => {
      const kind = r.tmdb_type === "movie" || r.type === "movie" ? "movie" : "tv";
      const name = r.title || "Untitled";
      const date = r.source_release_date || "";
      const year = date ? date.slice(0, 4) : undefined;
      let plot = (r.plot_overview || "").trim() || "No synopsis available yet.";
      let stars = "Cast TBA";
      let tagline = null;
      let imageUrl = r.poster_url || null;
      let score = null;
      if (r.tmdb_id) {
        const enr = await tmdbEnrich(kind, r.tmdb_id, tmdbKey);
        if (enr) {
          if (enr.overview) plot = enr.overview;
          stars = enr.stars;
          tagline = enr.tagline;
          if (enr.image) imageUrl = enr.image;
          score = enr.score;
        }
      }
      if (!imageUrl && omdbKey) imageUrl = await omdbPoster(name, year, omdbKey);
      return { service: serviceId, group, title: name, type: kind === "movie" ? "Movie" : "Series",
        releaseDate: humanDate(date), plot, tagline, stars, imageUrl, score };
    }));
    out.push(...mapped);
  }
  const releasedKeys = new Set(out.filter((t) => t.group === "released").map((t) => normKey(t.title)));
  return out.filter((t) => t.group === "released" || !releasedKeys.has(normKey(t.title)));
}

async function computeReleases() {
  const wmKey = process.env.WATCHMODE_API_KEY;
  const tmdbKey = process.env.TMDB_API_KEY;
  const omdbKey = process.env.OMDB_API_KEY;
  if (!wmKey || !tmdbKey) {
    return { ok: false, reason: "Missing WATCHMODE_API_KEY or TMDB_API_KEY",
      fetchedAt: new Date().toISOString(), titles: [] };
  }
  const now = new Date();
  const start = iso(new Date(now.getTime() - 30 * 86400000));
  const end = iso(new Date(now.getTime() + 30 * 86400000));
  const todayIso = iso(now);
  const byService = await resolveSources(wmKey);

  const perService = await Promise.all(SERVICE_IDS.map(async (sid) => {
    const ids = byService[sid];
    if (!ids || !ids.length) return [];
    const url = "https://api.watchmode.com/v1/releases/?apiKey=" + encodeURIComponent(wmKey) +
      "&source_ids=" + ids.join(",") + "&start_date=" + compact(start) + "&end_date=" + compact(end) +
      "&types=movie,tv_series&regions=US&limit=250";
    let releases = [];
    try {
      const j = await getJson(url);
      releases = (j.releases || []).filter((r) => r.source_id == null || ids.includes(r.source_id));
    } catch (e) { return []; }
    try { return await buildServiceTitles(sid, releases, todayIso, tmdbKey, omdbKey); }
    catch (e) { return []; }
  }));

  return { ok: true, source: "watchmode+tmdb", fetchedAt: new Date().toISOString(),
    titles: perService.flat() };
}

export default async function handler(req, res) {
  let payload;
  try { payload = await computeReleases(); }
  catch (e) {
    payload = { ok: false, reason: String(e && e.message ? e.message : e),
      fetchedAt: new Date().toISOString(), titles: [] };
  }
  const ok = payload.ok && payload.titles.length > 0;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", ok ? "public, s-maxage=43200, stale-while-revalidate=86400" : "no-store");
  res.status(200).send(JSON.stringify(payload));
}
