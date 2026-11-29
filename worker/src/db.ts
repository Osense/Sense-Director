/* Supabase WSNS 프로젝트의 dr_* 표 — PostgREST 를 secret 키로 부른다 (쎈스드롭 worker/src/db.ts 와 같은 방식) */
import type { Env } from "./index";

export interface ProjectRow { id: string; owner_id: string; folder_id: string | null; title: string; sort: number; done: boolean; pin_hash: string | null; salt: string | null; data: any; created_at: string; updated_at: string }
export interface RequestRow { id: string; project_id: string; from_name: string; items: unknown[]; created_at: string; updated_at?: string }
export interface FileRow { key: string; owner_id: string; project_id: string | null; kind: "source" | "final"; name: string; size: number; mime: string; status: "uploading" | "ready"; upload_id: string | null; expires_at: string | null; created_at?: string }

const q = encodeURIComponent;

export class Db {
  constructor(private env: Env) {}

  private async req(path: string, init: RequestInit = {}): Promise<Response> {
    const key = this.env.SUPABASE_SECRET_KEY;
    const headers = new Headers(init.headers);
    headers.set("apikey", key);
    if (key.startsWith("eyJ")) headers.set("Authorization", `Bearer ${key}`); // 예전 service_role JWT 키
    if (init.body) headers.set("Content-Type", "application/json");
    const res = await fetch(`${this.env.SUPABASE_URL}/rest/v1/${path}`, { ...init, headers });
    if (!res.ok) throw new Error(`DB ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res;
  }
  private async rows<T>(path: string): Promise<T[]> { return (await this.req(path)).json() as Promise<T[]>; }
  private upsert(table: string, row: unknown) {
    return this.req(table, { method: "POST", body: JSON.stringify(row), headers: { Prefer: "resolution=merge-duplicates,return=minimal" } });
  }

  /* 프로젝트 */
  async project(id: string) { return (await this.rows<ProjectRow>(`dr_projects?id=eq.${q(id)}&limit=1`))[0] || null; }
  projects(owner: string) { return this.rows<ProjectRow>(`dr_projects?owner_id=eq.${q(owner)}&order=sort.asc,created_at.desc`); }
  async activeCount(owner: string) {
    const r = await this.req(`dr_projects?owner_id=eq.${q(owner)}&done=eq.false&select=id`, { method: "HEAD", headers: { Prefer: "count=exact" } });
    return Number((r.headers.get("content-range") || "*/0").split("/")[1]) || 0;
  }
  upsertProject(row: Partial<ProjectRow>) { return this.upsert("dr_projects", row); }
  deleteProject(id: string) { return this.req(`dr_projects?id=eq.${q(id)}`, { method: "DELETE" }); }

  /* 폴더: 회원의 목록을 통째로 바꾼다 (지운 폴더는 지움) */
  folders(owner: string) { return this.rows<any>(`dr_folders?owner_id=eq.${q(owner)}&order=sort.asc`).then(l => l.map(f => ({ id: f.id, name: f.name, parentId: f.parent_id, sort: f.sort, createdAt: Date.parse(f.created_at), updatedAt: Date.parse(f.updated_at) }))); }
  async replaceFolders(owner: string, rows: { id: string; parent_id: string | null }[]) {
    // 부모가 먼저 들어가야 외래 키가 맞는다
    const ids = new Set(rows.map(r => r.id)), done = new Set<string>(), ordered: typeof rows = [];
    let guard = 0;
    while (ordered.length < rows.length && guard++ < 10) for (const r of rows) if (!done.has(r.id) && (!r.parent_id || !ids.has(r.parent_id) || done.has(r.parent_id))) { ordered.push(r); done.add(r.id); }
    if (ordered.length) await this.upsert("dr_folders", ordered.map(r => ({ ...r, parent_id: r.parent_id && ids.has(r.parent_id) ? r.parent_id : null })));
    const keep = [...ids].map(i => `"${i.replace(/"/g, "")}"`).join(",");
    await this.req(`dr_folders?owner_id=eq.${q(owner)}${keep ? `&id=not.in.(${q(keep)})` : ""}`, { method: "DELETE" });
  }

  /* 수정요청 */
  requests(projectId: string) { return this.rows<RequestRow>(`dr_requests?project_id=eq.${q(projectId)}&order=created_at.asc`); }
  async request(id: string) { return (await this.rows<RequestRow>(`dr_requests?id=eq.${q(id)}&limit=1`))[0] || null; }
  upsertRequest(row: Partial<RequestRow>) { return this.upsert("dr_requests", { ...row, updated_at: new Date().toISOString() }); }

  /* 파일 */
  async file(key: string) { return (await this.rows<FileRow>(`dr_files?key=eq.${q(key)}&limit=1`))[0] || null; }
  insertFile(row: FileRow) { return this.req("dr_files", { method: "POST", body: JSON.stringify(row), headers: { Prefer: "return=minimal" } }); }
  updateFile(key: string, patch: Partial<FileRow>) { return this.req(`dr_files?key=eq.${q(key)}`, { method: "PATCH", body: JSON.stringify(patch), headers: { Prefer: "return=minimal" } }); }
  deleteFile(key: string) { return this.req(`dr_files?key=eq.${q(key)}`, { method: "DELETE" }); }
  async deleteFiles(keys: string[]) { for (const k of keys) await this.deleteFile(k); }
  projectFiles(projectId: string) { return this.rows<FileRow>(`dr_files?project_id=eq.${q(projectId)}&select=key`); }
  async monthBytes(owner: string, since: string) {
    const l = await this.rows<{ size: number }>(`dr_files?owner_id=eq.${q(owner)}&created_at=gte.${q(since)}&select=size`);
    return l.reduce((n, f) => n + Number(f.size), 0); // 올리는 중인 것도 자리를 잡아 둔다
  }
  expiredFiles(limit: number) { return this.rows<FileRow>(`dr_files?expires_at=lt.${q(new Date().toISOString())}&limit=${limit}`); }
  staleUploads(limit: number) { return this.rows<FileRow>(`dr_files?status=eq.uploading&created_at=lt.${q(new Date(Date.now() - 864e5).toISOString())}&limit=${limit}`); }

  /* 요금제 */
  async plan(user: string) { return (await this.rows<{ plan: string; extra_gb: number; expires_at: string | null }>(`dr_plans?user_id=eq.${q(user)}&limit=1`))[0] || null; }
}

/** Authorization: Bearer <WSNS 계정 access token> → 회원 id */
export async function getUserId(env: Env, req: Request): Promise<string | null> {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("Authorization") || "");
  if (!m) return null;
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${m[1]}` } });
  if (!res.ok) return null;
  const u = (await res.json()) as { id?: string };
  return u.id ?? null;
}
