/* 쎈스 디렉터 Worker — director.wsns.studio
   - 정적 화면: dist/ (index.html, assets/) — 빌드 스크립트가 복사
   - /api/*  : WSNS 통합 계정(Supabase Auth) 로그인 확인, 프로젝트·폴더 동기화, 클라이언트 요청, R2 업로드·재생, 캔바 페이지
   - 표: Supabase WSNS 프로젝트의 dr_* (secret 키로만), 파일: R2 sense-director-files
   - Cron: 30일 지난 최종본, 하루 넘게 끝나지 않은 업로드 정리 */
import { Db, getUserId } from "./db";
import { sign, verify, sha256hex } from "./crypto";
import { PLANS, GB, MB, planFor, monthStart, type PlanId } from "./plans";
import { mergeItems } from "./merge";
import { canva } from "./canva";

export interface Env {
  ASSETS: Fetcher;
  BUCKET: R2Bucket;
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  SUPABASE_SECRET_KEY: string;
  SESSION_SECRET?: string;
  PUBLIC_URL: string;
  ALLOW_ORIGINS?: string;
}

const PART_SIZE = 32 * MB;            // 멀티파트 한 조각 (R2: 5MB~5GB, 마지막 조각 제외 같은 크기)
const SINGLE_MAX = 64 * MB;           // 이보다 크면 멀티파트
const CLIENT_TTL = 30 * 24 * 3600;    // 클라이언트 입장 토큰 30일
const FILE_URL_TTL = 6 * 3600;        // 재생 주소 6시간
const KEEP_DAYS = 30;                 // 최종본

const idOk = (s: unknown): s is string => typeof s === "string" && /^[\w-]{4,40}$/.test(s);
const secretOf = (env: Env) => env.SESSION_SECRET || env.SUPABASE_SECRET_KEY || "dev";

function cors(env: Env, req: Request): Record<string, string> {
  const o = req.headers.get("Origin") || "";
  const allow = (env.ALLOW_ORIGINS || "https://director.wsns.studio,https://osense.github.io").split(",");
  const ok = allow.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
  return ok ? { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Credentials": "true", Vary: "Origin" } : {};
}
const json = (data: unknown, status = 200, head: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { ...head, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/f/")) {
      const head = cors(env, req);
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...head, "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS", "Access-Control-Allow-Headers": "authorization,content-type,x-client-token,range", "Access-Control-Max-Age": "86400" } });
      try {
        const res = url.pathname.startsWith("/f/") ? await serveFile(req, env, url) : await api(req, env, url, ctx);
        const h = new Headers(res.headers);
        for (const [k, v] of Object.entries(head)) h.set(k, v);
        return new Response(res.body, { status: res.status, headers: h });
      } catch (e) {
        console.error(e);
        return json({ error: "server", message: "잠시 뒤 다시 해 주세요." }, 500, head);
      }
    }
    return env.ASSETS.fetch(req);
  },

  async scheduled(_c: ScheduledController, env: Env): Promise<void> {
    const db = new Db(env);
    for (const f of await db.expiredFiles(100)) {
      await env.BUCKET.delete(f.key);
      await db.deleteFile(f.key);
    }
    for (const f of await db.staleUploads(100)) {
      if (f.upload_id) await env.BUCKET.resumeMultipartUpload(f.key, f.upload_id).abort().catch(() => {});
      await env.BUCKET.delete(f.key);
      await db.deleteFile(f.key);
    }
  },
};

const fail = (status: number, message: string, error = "fail") => json({ error, message }, status);

async function api(req: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  const db = new Db(env);
  const path = url.pathname.replace(/\/+$/, "");
  const M = req.method;
  let m: RegExpExecArray | null;

  if (path === "/api/config") return json({ plans: PLANS, partSize: PART_SIZE, singleMax: SINGLE_MAX, keepDays: KEEP_DAYS });

  // 캔바 공개 보기 링크 → 페이지 수·페이지 그림 (예전 Supabase 함수 canva-pages 를 옮김)
  if (path === "/api/canva" && M === "GET") return canva(url);

  /* ---------- 클라이언트 (로그인 없음: 핀 번호 → 입장 토큰) ---------- */
  if ((m = /^\/api\/c\/([\w-]+)\/open$/.exec(path)) && M === "POST") {
    const p = await db.project(m[1]);
    if (!p || !p.pin_hash) return fail(404, "링크가 닫혔거나 없어요.", "gone");
    const body = (await req.json().catch(() => ({}))) as { pin?: string };
    if (typeof body.pin !== "string" || (await sha256hex((p.salt || "") + body.pin)) !== p.pin_hash) return fail(403, "핀 번호가 맞지 않아요.", "pin");
    const token = await sign(secretOf(env), { c: p.id, h: p.pin_hash.slice(0, 12) }, CLIENT_TTL);
    return json({ token });
  }
  if ((m = /^\/api\/c\/([\w-]+)(\/requests)?$/.exec(path))) {
    const p = await db.project(m[1]);
    if (!p) return fail(404, "링크가 닫혔거나 없어요.", "gone");
    const tok = await verify(secretOf(env), req.headers.get("X-Client-Token") || "");
    // 핀을 바꾸면 예전 토큰은 더는 열리지 않는다
    if (!tok || tok.c !== p.id || tok.h !== (p.pin_hash || "").slice(0, 12)) return fail(401, "핀 번호를 다시 넣어 주세요.", "pin");
    if (!m[2] && M === "GET") {
      const reqs = await db.requests(p.id);
      return json({ project: await clientView(env, p), requests: reqs.map(r => ({ rid: r.id, from: r.from_name, at: Date.parse(r.created_at), items: r.items })) });
    }
    if (m[2] && M === "POST") {
      const body = (await req.json().catch(() => null)) as { rid?: string; from?: string; at?: number; items?: unknown[] } | null;
      if (!body || !idOk(body.rid) || !Array.isArray(body.items)) return fail(400, "요청 형식이 올바르지 않아요.");
      if (JSON.stringify(body.items).length > 12 * MB) return fail(413, "장면 사진이 너무 많아요. 나눠서 보내 주세요.");
      const old = await db.request(body.rid);
      if (old && old.project_id !== p.id) return fail(409, "다른 프로젝트의 요청이에요.");
      const items = mergeItems((old?.items as any[]) || [], body.items as any[]);
      if (!old && !items.length) return json({ ok: true });
      await db.upsertRequest({ id: body.rid, project_id: p.id, from_name: String(body.from || "").slice(0, 60), items, ...(old ? {} : { created_at: new Date(body.at || Date.now()).toISOString() }) });
      return json({ ok: true });
    }
    return fail(405, "지원하지 않는 요청이에요.");
  }

  /* ---------- 여기부터 디렉터(로그인 필요) ---------- */
  const uid = await getUserId(env, req);
  if (!uid) return fail(401, "로그인이 필요해요.", "auth");

  if (path === "/api/me" && M === "GET") {
    const plan = await planFor(db, uid);
    return json({ plan: plan.id, extraGb: plan.extraGb, usedBytes: await db.monthBytes(uid, monthStart()), limitBytes: plan.limitBytes, fileBytes: plan.fileBytes, projects: plan.projects });
  }

  // 전체 받기 (처음 열 때 · 다른 기기에서 바뀐 뒤)
  if (path === "/api/sync" && M === "GET") {
    const [folders, projects] = await Promise.all([db.folders(uid), db.projects(uid)]);
    return json({ folders, projects: await Promise.all(projects.map(x => projectOut(env, x))) });
  }

  if (path === "/api/folders" && M === "PUT") {
    const list = (await req.json().catch(() => null)) as any[] | null;
    if (!Array.isArray(list) || list.length > 300) return fail(400, "폴더 목록이 올바르지 않아요.");
    const rows = list.filter(f => idOk(f.id) && typeof f.name === "string").map(f => ({ id: f.id, owner_id: uid, parent_id: idOk(f.parentId) ? f.parentId : null, name: f.name.slice(0, 80) || "폴더", sort: Number(f.sort) || 0, updated_at: new Date().toISOString() }));
    await db.replaceFolders(uid, rows);
    return json({ ok: true });
  }

  if ((m = /^\/api\/projects\/([\w-]+)$/.exec(path))) {
    const id = m[1];
    const cur = await db.project(id);
    if (cur && cur.owner_id !== uid) return fail(404, "프로젝트가 없어요.");
    if (M === "PUT") {
      const p = (await req.json().catch(() => null)) as Record<string, any> | null;
      if (!p || p.id !== id) return fail(400, "프로젝트 형식이 올바르지 않아요.");
      if (!cur) {
        const plan = await planFor(db, uid);
        const n = await db.activeCount(uid);
        if (n >= plan.projects) return fail(402, `지금 요금제는 진행 중인 프로젝트 ${plan.projects}개까지예요.`, "plan");
      }
      const { id: _i, folderId, sort, done, title, pinHash, salt, createdAt, updatedAt, inbox: _x, ...data } = p;
      stripUrls(data); // 서명 주소는 저장하지 않는다(만료됨)
      if (JSON.stringify(data).length > 8 * MB) return fail(413, "프로젝트 내용이 너무 커요.");
      await db.upsertProject({ id, owner_id: uid, folder_id: idOk(folderId) ? folderId : null, sort: Number(sort) || 0, done: !!done, title: String(title || "").slice(0, 200), pin_hash: pinHash || null, salt: salt || null, data, updated_at: new Date().toISOString(), ...(cur ? {} : { created_at: new Date(createdAt || Date.now()).toISOString() }) });
      return json({ ok: true });
    }
    if (M === "DELETE") {
      if (!cur) return json({ ok: true });
      const files = await db.projectFiles(id);
      ctx.waitUntil(Promise.all(files.map(f => env.BUCKET.delete(f.key))).then(() => db.deleteFiles(files.map(f => f.key))));
      await db.deleteProject(id);
      return json({ ok: true });
    }
  }

  // 받은 요청 (디렉터: 보기 · 상태/댓글 저장)
  if ((m = /^\/api\/projects\/([\w-]+)\/inbox$/.exec(path))) {
    const p = await db.project(m[1]);
    if (!p || p.owner_id !== uid) return fail(404, "프로젝트가 없어요.");
    if (M === "GET") return json((await db.requests(p.id)).map(r => ({ rid: r.id, from: r.from_name, at: Date.parse(r.created_at), items: r.items })));
    if (M === "PUT") {
      const list = (await req.json().catch(() => null)) as { rid: string; items: any[] }[] | null;
      if (!Array.isArray(list)) return fail(400, "형식이 올바르지 않아요.");
      for (const r of list) {
        if (!idOk(r.rid) || !Array.isArray(r.items)) continue;
        const old = await db.request(r.rid);
        if (!old || old.project_id !== p.id) continue;
        // 디렉터 쪽 저장: 상태는 디렉터 값이 이긴다
        const items = mergeItems(old.items as any[], r.items, true, true);
        await db.upsertRequest({ id: r.rid, project_id: p.id, from_name: old.from_name, items });
      }
      return json({ ok: true });
    }
  }

  /* ---------- R2 업로드 ---------- */
  if (path === "/api/uploads" && M === "POST") {
    const b = (await req.json().catch(() => null)) as { projectId?: string; name?: string; size?: number; type?: string; kind?: "source" | "final" } | null;
    if (!b || !idOk(b.projectId) || typeof b.name !== "string" || !(Number(b.size) > 0)) return fail(400, "파일 정보가 올바르지 않아요.");
    const p = await db.project(b.projectId);
    if (!p || p.owner_id !== uid) return fail(404, "프로젝트가 없어요.");
    const plan = await planFor(db, uid);
    const size = Number(b.size);
    if (!plan.fileBytes) return fail(402, "무료 요금제는 파일을 올릴 수 없어요. 유튜브·비메오·캔바 링크로 검수해 주세요.", "plan");
    if (size > plan.fileBytes) return fail(413, `파일 하나는 ${plan.fileBytes / GB}GB까지 올릴 수 있어요.`, "file-size");
    const used = await db.monthBytes(uid, monthStart());
    if (used + size > plan.limitBytes) return fail(402, "이번 달 업로드 용량이 모자라요. 추가 용량을 사거나 다음 달에 올려 주세요.", "quota");
    const ext = (/\.([\w]{1,8})$/.exec(b.name)?.[1] || "bin").toLowerCase();
    const key = `u/${uid}/${p.id}/${crypto.randomUUID()}.${ext}`;
    const mime = typeof b.type === "string" && b.type ? b.type.slice(0, 100) : "application/octet-stream";
    const kind = b.kind === "final" ? "final" : "source";
    let uploadId: string | null = null;
    if (size > SINGLE_MAX) uploadId = (await env.BUCKET.createMultipartUpload(key, { httpMetadata: { contentType: mime } })).uploadId;
    await db.insertFile({ key, owner_id: uid, project_id: p.id, kind, name: b.name.slice(0, 200), size, mime, status: "uploading", upload_id: uploadId, expires_at: kind === "final" ? new Date(Date.now() + KEEP_DAYS * 864e5).toISOString() : null });
    return json({ key, multipart: !!uploadId, partSize: PART_SIZE, parts: uploadId ? Math.ceil(size / PART_SIZE) : 1 });
  }
  if ((m = /^\/api\/uploads\/(.+?)(\/part\/(\d+)|\/complete)?$/.exec(path))) {
    const key = decodeURIComponent(m[1]);
    const f = await db.file(key);
    if (!f || f.owner_id !== uid) return fail(404, "업로드가 없어요.");
    if (!m[2] && M === "PUT") {
      if (f.upload_id) return fail(400, "조각으로 올려야 하는 파일이에요.");
      const n = Number(req.headers.get("Content-Length") || 0);
      if (n !== Number(f.size)) return fail(400, "파일 크기가 처음 알려 준 것과 달라요.");
      await env.BUCKET.put(key, req.body, { httpMetadata: { contentType: f.mime } });
      await db.updateFile(key, { status: "ready" });
      return json({ ok: true, url: await fileUrl(env, key) });
    }
    if (m[3] && M === "PUT") {
      if (!f.upload_id) return fail(400, "한 번에 올리는 파일이에요.");
      const part = await env.BUCKET.resumeMultipartUpload(key, f.upload_id).uploadPart(Number(m[3]), req.body!);
      return json({ partNumber: part.partNumber, etag: part.etag });
    }
    if (m[2] === "/complete" && M === "POST") {
      if (!f.upload_id) return fail(400, "한 번에 올리는 파일이에요.");
      const b = (await req.json().catch(() => null)) as { parts?: { partNumber: number; etag: string }[] } | null;
      if (!b || !Array.isArray(b.parts)) return fail(400, "조각 목록이 없어요.");
      await env.BUCKET.resumeMultipartUpload(key, f.upload_id).complete(b.parts);
      await db.updateFile(key, { status: "ready", upload_id: null });
      return json({ ok: true, url: await fileUrl(env, key) });
    }
    if (!m[2] && M === "DELETE") {
      if (f.upload_id) await env.BUCKET.resumeMultipartUpload(key, f.upload_id).abort().catch(() => {});
      await env.BUCKET.delete(key);
      await db.deleteFile(key);
      return json({ ok: true });
    }
  }
  // 재생 주소 새로 받기 (6시간짜리 서명 주소)
  if ((m = /^\/api\/files\/(.+)\/url$/.exec(path)) && M === "GET") {
    const key = decodeURIComponent(m[1]);
    const f = await db.file(key);
    if (!f || f.owner_id !== uid || f.status !== "ready") return fail(404, "파일이 없어요.");
    return json({ url: await fileUrl(env, key) });
  }

  return fail(404, "없는 주소예요.");
}

/* R2 에 올린 파일(src.k === "r2")에는 그때그때 6시간짜리 재생 주소를 붙여 보낸다. 저장할 때는 key 만 남는다 */
async function signSrc(env: Env, src: any) {
  if (!src || src.k !== "r2" || typeof src.key !== "string") return src;
  return { ...src, url: await fileUrl(env, src.key) };
}
async function signData(env: Env, d: any) {
  const out = { ...d, src: await signSrc(env, d.src) };
  if (Array.isArray(d.vers)) out.vers = await Promise.all(d.vers.map(async (v: any) => ({ ...v, src: await signSrc(env, v.src) })));
  if (d.delivery && d.delivery.key && !d.delivery.gone) out.delivery = { ...d.delivery, url: await fileUrl(env, d.delivery.key, d.delivery.name || "final") };
  return out;
}
function stripUrls(d: any) {
  const strip = (s: any) => { if (s && s.k === "r2") delete s.url; };
  strip(d.src);
  if (Array.isArray(d.vers)) d.vers.forEach((v: any) => strip(v.src));
  if (d.delivery) delete d.delivery.url;
}
/* 클라이언트에게 보여 줄 것만 (핀 번호 원문·디렉터 메모 제외) */
async function clientView(env: Env, p: any) {
  const d = await signData(env, p.data || {});
  return { id: p.id, title: p.title, notice: d.notice || "", due: d.due || "", src: d.src || null, ar: d.ar, fps: d.fps, fpsHow: d.fpsHow || "", poster: d.poster || "", by: d.by || "", vers: d.vers || undefined, notes: (d.notes || []).map((n: any) => ({ ...n, by: "d" })), delivery: d.delivery && !d.delivery.gone ? d.delivery : null };
}
async function projectOut(env: Env, p: any) {
  return { ...(await signData(env, p.data || {})), id: p.id, title: p.title, folderId: p.folder_id, sort: p.sort, done: p.done, pinHash: p.pin_hash, salt: p.salt, createdAt: Date.parse(p.created_at), updatedAt: Date.parse(p.updated_at) };
}

/* ---------- 파일 재생 · 내려받기: /f/<키>?e=<만료>&s=<서명> — <video src> 에 바로 넣을 수 있게 ---------- */
async function fileUrl(env: Env, key: string, download?: string) {
  const e = Math.floor(Date.now() / 1000) + FILE_URL_TTL;
  const s = await sha256hex(secretOf(env) + "|" + key + "|" + e);
  return `${env.PUBLIC_URL}/f/${encodeURIComponent(key)}?e=${e}&s=${s.slice(0, 32)}${download ? "&dl=" + encodeURIComponent(download) : ""}`;
}
async function serveFile(req: Request, env: Env, url: URL): Promise<Response> {
  const key = decodeURIComponent(url.pathname.slice(3));
  const e = Number(url.searchParams.get("e") || 0), s = url.searchParams.get("s") || "";
  if (!e || e < Date.now() / 1000 || (await sha256hex(secretOf(env) + "|" + key + "|" + e)).slice(0, 32) !== s) return new Response("주소가 만료됐어요. 화면을 새로 고쳐 주세요.", { status: 403 });
  const range = req.headers.get("Range");
  const obj = await env.BUCKET.get(key, range ? { range: req.headers } : {});
  if (!obj) return new Response("파일이 없어요.", { status: 404 });
  const h = new Headers();
  obj.writeHttpMetadata(h);
  h.set("Accept-Ranges", "bytes");
  h.set("Cache-Control", "private, max-age=3600");
  h.set("etag", obj.httpEtag);
  const dl = url.searchParams.get("dl");
  if (dl) h.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(dl)}`);
  if (range && "range" in obj && obj.range) {
    const r = obj.range as { offset?: number; length?: number };
    const start = r.offset ?? 0, len = r.length ?? obj.size - start;
    h.set("Content-Range", `bytes ${start}-${start + len - 1}/${obj.size}`);
    h.set("Content-Length", String(len));
    return new Response((obj as R2ObjectBody).body, { status: 206, headers: h });
  }
  h.set("Content-Length", String(obj.size));
  return new Response((obj as R2ObjectBody).body, { headers: h });
}

export type { PlanId };
