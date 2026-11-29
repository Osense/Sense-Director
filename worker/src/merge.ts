/* 수정요청 항목 합치기 — assets/js/store.js 의 mergeItems · mergeReplies 와 같은 규칙
   클라이언트가 다시 보내면 클라이언트 내용은 새것으로, 디렉터가 정한 상태·댓글은 지킨다.
   디렉터가 저장할 때(directorWins)는 상태를 디렉터 값으로. 댓글은 (보낸 쪽, 처음 시각)마다 더 최근 것이 이긴다. */
type Reply = { by?: string; at: number; ed?: number; del?: boolean; [k: string]: unknown };
type Item = { id: string; t: number; del?: boolean; th?: string; st?: string; rp?: Reply[]; [k: string]: unknown };

const replyKey = (r: Reply) => (r.by || "") + ":" + r.at;
export function mergeReplies(a: Reply[] = [], b: Reply[] = []) {
  const m = new Map<string, Reply>();
  for (const r of [...(a || []), ...(b || [])]) {
    const k = replyKey(r), o = m.get(k);
    if (!o || (r.ed || r.at) >= (o.ed || o.at)) m.set(k, r);
  }
  return [...m.values()].sort((x, y) => x.at - y.at);
}
export function mergeItems(oldItems: Item[] = [], newItems: Item[] = [], keepThumb = false, directorWins = false) {
  const map = new Map(oldItems.map(it => [it.id, it]));
  for (const it of newItems) {
    if (!it || typeof it.id !== "string") continue;
    if (it.del) { if (!directorWins) map.delete(it.id); continue; }
    const o = map.get(it.id);
    if (!o) { if (!directorWins) map.set(it.id, it); continue; }
    map.set(it.id, directorWins
      ? { ...o, st: it.st || o.st, rp: mergeReplies(o.rp, it.rp), th: o.th || it.th }
      : { ...o, ...it, th: it.th || (keepThumb ? o.th : o.th), st: o.st || it.st, rp: mergeReplies(o.rp, it.rp) });
  }
  return [...map.values()].sort((a, b) => a.t - b.t);
}
