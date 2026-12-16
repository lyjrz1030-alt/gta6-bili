// Netlify Function - Bilibili proxy v3
const CDN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const QN_LADDER = [80, 64, 32, 16];
const QN_NAME = { 80: "1080p", 64: "720p", 32: "480p", 16: "360p" };
const CHUNK = 2 * 1024 * 1024;
async function getJson(url, referer, buvid) {
  const headers = { Accept: "application/json, text/plain, */*", "Accept-Language": "zh-CN,zh;q=0.9", Origin: "https://www.bilibili.com" };
  if (referer) headers.Referer = referer;
  if (buvid) headers.Cookie = "buvid3=" + buvid;
  const r = await fetch(url, { headers, redirect: "follow" });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}
async function getBuvid() {
  try {
    const r = await fetch("https://api.bilibili.com/x/frontend/finger/spi", { headers: { Accept: "application/json", Origin: "https://www.bilibili.com" } });
    if (!r.ok) return null;
    const d = await r.json();
    return d && d.data && d.data.b_3;
  } catch { return null; }
}
async function getCid(bvid, p, buvid) {
  try {
    const data = await getJson("https://api.bilibili.com/x/web-interface/view?bvid=" + bvid, "https://www.bilibili.com/video/" + bvid, buvid);
    if (data.code !== 0) throw new Error("view code=" + data.code);
    const pages = (data.data && data.data.pages) || [];
    const idx = pages.length ? Math.max(0, Math.min(p - 1, pages.length - 1)) : 0;
    return pages.length ? pages[idx].cid : data.data.cid;
  } catch (e) {
    const pl = await getJson("https://api.bilibili.com/x/player/pagelist?bvid=" + bvid, "https://www.bilibili.com/video/" + bvid, buvid);
    if (pl.code !== 0) throw e;
    const pages = pl.data || [];
    const idx = pages.length ? Math.max(0, Math.min(p - 1, pages.length - 1)) : 0;
    return pages.length ? pages[idx].cid : null;
  }
}
async function resolve(bvid, p, qnWant, buvid) {
  const cid = await getCid(bvid, p, buvid);
  const ladder = QN_LADDER.filter((q) => q <= qnWant);
  if (!ladder.length) ladder.push(16);
  for (const qn of ladder) {
    const url = "https://api.bilibili.com/x/player/playurl?bvid=" + bvid + "&cid=" + cid + "&qn=" + qn + "&fnval=1&fnver=0&fourk=1";
    let data;
    try { data = await getJson(url, "https://www.bilibili.com/video/" + bvid, buvid); } catch { continue; }
    if (data.code !== 0) continue;
    const durl = (data.data || {}).durl || [];
    if (!durl.length) continue;
    return { url: durl[0].url, backups: durl[0].backup_url || [], quality: data.data.quality };
  }
  throw new Error("no playable stream");
}
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS", "Access-Control-Allow-Headers": "Range, Content-Type" };
const json = (statusCode, obj) => ({ statusCode, headers: { ...CORS, "Content-Type": "application/json" }, body: JSON.stringify(obj) });
function isAkamai(host) { return /akamai/i.test(host); }
exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: CORS, body: "" };
  const q = event.queryStringParameters || {};
  const { op, bvid, p = "1", qn = "64" } = q;
  if (op === "health") return json(200, { ok: true });
  if (!/^BV[0-9A-Za-z]{10}$/.test(bvid || "")) return json(400, { ok: false, error: "bad bvid" });
  const buvid = await getBuvid();
  try {
    const r = await resolve(bvid, parseInt(p) || 1, parseInt(qn) || 64, buvid);
    if (op === "ping") return json(200, { ok: true, bvid, qn_served: r.quality, quality: r.quality, quality_name: QN_NAME[r.quality] || String(r.quality), upstream_host: new URL(r.url).hostname });
    if (op === "stream") {
      const all = [r.url, ...r.backups];
      for (const u of all) {
        if (isAkamai(new URL(u).hostname)) {
          return { statusCode: 302, headers: { Location: u, "Cache-Control": "no-store", ...CORS }, body: "" };
        }
      }
      const referer = "https://www.bilibili.com/video/" + bvid;
      let range = (event.headers && (event.headers.range || event.headers.Range)) || null;
      const m = range && /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = parseInt(m[1], 10);
        const end = m[2] ? parseInt(m[2], 10) : start + CHUNK - 1;
        if (!m[2] || end - start + 1 > CHUNK) range = "bytes=" + start + "-" + (start + CHUNK - 1);
      } else {
        range = "bytes=0-" + (CHUNK - 1);
      }
      for (const u of all) {
        for (const ref of [null, referer]) {
          const headers = { "User-Agent": CDN_UA };
          if (ref) headers.Referer = ref;
          if (range) headers.Range = range;
          const up = await fetch(u, { headers, redirect: "follow" });
          if (up.ok || up.status === 206) {
            const buf = Buffer.from(await up.arrayBuffer());
            const out = { "Content-Type": "video/mp4", "Accept-Ranges": "bytes", ...CORS };
            up.headers.forEach((v, k) => { const lk = k.toLowerCase(); if (!["content-length", "content-encoding", "content-type"].includes(lk)) out[k] = v; });
            return { statusCode: up.status, headers: out, body: buf.toString("base64"), isBase64Encoded: true };
          }
        }
      }
      return json(502, { ok: false, error: "upstream failed" });
    }
    return json(404, { ok: false, error: "not found" });
  } catch (e) {
    return json(502, { ok: false, error: String(e.message || e) });
  }
};
