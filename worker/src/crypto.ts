/* 서명 토큰 (클라이언트 입장) · sha256 */
const enc = new TextEncoder();
const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));

export async function sha256hex(s: string) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function hmac(secret: string) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
export async function sign(secret: string, payload: Record<string, unknown>, ttlSec: number) {
  const body = b64u(enc.encode(JSON.stringify({ ...payload, x: Math.floor(Date.now() / 1000) + ttlSec })));
  const sig = b64u(await crypto.subtle.sign("HMAC", await hmac(secret), enc.encode(body)));
  return body + "." + sig;
}
export async function verify(secret: string, token: string): Promise<Record<string, any> | null> {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  try {
    if (!(await crypto.subtle.verify("HMAC", await hmac(secret), unb64u(sig), enc.encode(body)))) return null;
    const p = JSON.parse(new TextDecoder().decode(unb64u(body)));
    return p.x > Date.now() / 1000 ? p : null;
  } catch { return null; }
}
