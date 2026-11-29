/* 캔바 공개 보기 링크 → 페이지 수·크기, 페이지 그림 (예전 Supabase 함수 server/canva-pages 를 Worker 로 옮김)
   GET /api/canva?id=<디자인 ID>&tk=<공유 토큰>          →  { pages, w, h, thumbs }
   GET /api/canva?id=…&tk=…&page=<1부터>                 →  그 페이지 그림(PNG) */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function parse(html: string, id: string) {
  const m = html.match(/window\['bootstrap'\]\s*=\s*JSON\.parse\('((?:[^'\\]|\\.)*)'\)/);
  if (!m) return null;
  const json = '"' + m[1].replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|.)|"/g, (_all: string, e?: string) => {
    if (!e) return '\\"';
    if (e[0] === 'x') return '\\u00' + e.slice(1);
    if (e[0] === 'u') return '\\' + e;
    if (e === "'") return "'";
    if ('"\\/bfnrt'.includes(e)) return '\\' + e;
    return e;
  }) + '"';
  const boot = JSON.parse(JSON.parse(json));
  const doc = boot?.page?.C;
  if (!doc || doc.A !== id) return null;
  const d = doc.D?.A;
  const pages = Array.isArray(d?.A) ? d.A.length : 0;
  if (!pages) return null;
  const w = Number(d?.C?.A) || 0, h = Number(d?.C?.B) || 0;
  const imgs = Array.isArray(doc.G?.images) ? doc.G.images : [];
  const thumbs: Record<number, string> = {};
  for (const im of imgs) if (im && im.page && typeof im.url === 'string') thumbs[im.page] = im.url;
  return { pages, w, h, thumbs };
}

export async function canva(url: URL): Promise<Response> {
  const send = (body: unknown, status = 200, cache = 'no-store') =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': cache } });
  const q = url.searchParams;
  const id = q.get('id') || '', tk = q.get('tk') || '';
  if (!/^[\w-]{6,20}$/.test(id) || !/^[\w-]{6,40}$/.test(tk)) return send({ error: 'bad-link' }, 400);
  try {
    const r = await fetch(`https://www.canva.com/design/${id}/${tk}/view?embed`, { headers: { 'User-Agent': UA, 'Accept': 'text/html', 'Accept-Language': 'en' }, redirect: 'follow' });
    if (!r.ok) return send({ error: 'canva-' + r.status }, 502);
    const info = parse(await r.text(), id);
    if (!info) return send({ error: 'not-public' }, 404);
    const page = Number(q.get('page') || 0);
    if (page) {
      const u = info.thumbs[page];
      if (!u || !/^https:\/\/media\.canva\.com\//.test(u)) return send({ error: 'no-thumb' }, 404);
      const im = await fetch(u, { headers: { 'User-Agent': UA } });
      if (!im.ok) return send({ error: 'thumb-' + im.status }, 502);
      return new Response(im.body, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=300' } });
    }
    return send({ pages: info.pages, w: info.w, h: info.h, thumbs: Object.keys(info.thumbs).length }, 200, 'public, max-age=60');
  } catch (e) {
    return send({ error: 'fetch-failed', detail: String(e).slice(0, 120) }, 502);
  }
}
