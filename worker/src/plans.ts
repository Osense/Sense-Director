/* 요금제 — 화면의 assets/js/plans.js 와 같은 값 */
import type { Db } from "./db";

export const MB = 1024 * 1024;
export const GB = 1024 * MB;
export type PlanId = "free" | "p1" | "p2";
export const PLANS: Record<PlanId, { price: number; projects: number; uploadGb: number; fileGb: number }> = {
  free: { price: 0, projects: 2, uploadGb: 0, fileGb: 0 },
  p1: { price: 9900, projects: 10, uploadGb: 50, fileGb: 10 },
  p2: { price: 29900, projects: 100000, uploadGb: 100, fileGb: 30 },
};

export const monthStart = () => { const d = new Date(Date.now() + 9 * 3600e3); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - 9 * 3600e3).toISOString(); }; // 한국 시간 1일 0시

export async function planFor(db: Db, user: string) {
  const row = await db.plan(user).catch(() => null);
  const live = row && (!row.expires_at || Date.parse(row.expires_at) > Date.now());
  const id = (live && row!.plan in PLANS ? row!.plan : "free") as PlanId;
  const p = PLANS[id], extraGb = live ? row!.extra_gb || 0 : 0;
  return { id, extraGb, projects: p.projects, limitBytes: (p.uploadGb + extraGb) * GB, fileBytes: p.fileGb * GB };
}
