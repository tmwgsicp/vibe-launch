// Cloudflare 域名管理：查看记录、把域名指向某台服务器（A 记录）、删除记录。
// 令牌：环境变量 CLOUDFLARE_API_TOKEN 优先，否则读 ~/.vibe-launch/cloudflare-token.json（{ "token": "..." }）。
// 令牌只需「Zone:Read + DNS:Edit」。令牌不回显、不进操作日志。
// 换服务器时只改 A 记录内容：域名开了 Cloudflare 代理（橙色云朵）时切换即时生效，改回旧 IP 即回滚。
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { isIP } from "node:net";
import type { Config } from "./types.js";
import { recordOp } from "./oplog.js";

const TOKEN_PATH = join(homedir(), ".vibe-launch", "cloudflare-token.json");
const API = "https://api.cloudflare.com/client/v4";

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
  ttl: number;
}

export interface Zone {
  id: string;
  name: string;
  status: string;
}

export interface DnsChange {
  success: boolean;
  name: string;
  action: "create" | "update" | "unchanged" | "delete";
  before?: { content: string; proxied: boolean };
  after?: { content: string; proxied: boolean };
  dryRun?: boolean;
  error?: string;
}

export function getCloudflareToken(): string | undefined {
  const env = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (env) return env;
  try {
    const t = JSON.parse(readFileSync(TOKEN_PATH, "utf8"))?.token;
    return typeof t === "string" && t.trim() ? t.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function saveCloudflareToken(token: string): void {
  mkdirSync(dirname(TOKEN_PATH), { recursive: true });
  writeFileSync(TOKEN_PATH, JSON.stringify({ token: token.trim() }, null, 2), { mode: 0o600 });
}

function requireToken(): string {
  const t = getCloudflareToken();
  if (!t) throw new Error(`没有 Cloudflare 令牌：先 vl dns token <令牌>（存到 ${TOKEN_PATH}），或设环境变量 CLOUDFLARE_API_TOKEN`);
  return t;
}

async function cf<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${requireToken()}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data: { success?: boolean; result?: T; errors?: { code: number; message: string }[] };
  try {
    data = (await res.json()) as typeof data;
  } catch {
    throw new Error(`Cloudflare 返回非 JSON（HTTP ${res.status}）`);
  }
  if (!res.ok || !data.success) {
    const msg = (data.errors || []).map((e) => `${e.code} ${e.message}`).join("; ") || `HTTP ${res.status}`;
    throw new Error(`Cloudflare ${method} ${path.split("?")[0]} 失败：${msg}`);
  }
  return data.result as T;
}

export async function listZones(): Promise<Zone[]> {
  const zs = await cf<Zone[]>("GET", "/zones?per_page=50");
  return zs.map((z) => ({ id: z.id, name: z.name, status: z.status }));
}

/** 按最长后缀匹配找域名所属的 zone（a.b.example.com → example.com） */
export function pickZone(zones: Zone[], name: string): Zone | undefined {
  const n = name.toLowerCase().replace(/\.$/, "");
  return zones
    .filter((z) => n === z.name || n.endsWith("." + z.name))
    .sort((a, b) => b.name.length - a.name.length)[0];
}

async function zoneFor(name: string): Promise<Zone> {
  const zones = await listZones();
  const z = pickZone(zones, name);
  if (!z) throw new Error(`${name} 不属于这个令牌能管理的任何域名（${zones.map((x) => x.name).join(", ") || "无"}）`);
  return z;
}

export async function listRecords(zoneName: string): Promise<DnsRecord[]> {
  const zones = await listZones();
  const z = zones.find((x) => x.name === zoneName.toLowerCase());
  if (!z) throw new Error(`找不到域名 ${zoneName}（令牌可管理：${zones.map((x) => x.name).join(", ") || "无"}）`);
  const recs = await cf<DnsRecord[]>("GET", `/zones/${z.id}/dns_records?per_page=500`);
  return recs.map(({ id, type, name, content, proxied, ttl }) => ({ id, type, name, content, proxied, ttl }));
}

/** 目标可以是 IPv4，或清单里的服务器别名（取其 host，必须是 IPv4） */
export function resolveTarget(config: Config, target: string): string {
  if (isIP(target) === 4) return target;
  const s = config.servers[target];
  if (!s) throw new Error(`"${target}" 既不是 IPv4 也不是已登记的服务器（已登记：${Object.keys(config.servers).join(", ") || "无"}）`);
  if (isIP(s.host) !== 4) throw new Error(`服务器 ${target} 的 host（${s.host}）不是 IPv4，A 记录只能指向 IPv4`);
  return s.host;
}

/** 把域名的 A 记录指向目标。已有则改内容，没有则新建；同名 CNAME / 多条 A 记录时拒绝，避免改错。 */
export async function pointRecord(
  config: Config,
  name: string,
  target: string,
  opts: { proxied?: boolean; dryRun?: boolean } = {}
): Promise<DnsChange> {
  const fqdn = name.toLowerCase().replace(/\.$/, "");
  try {
    const ip = resolveTarget(config, target);
    const proxied = opts.proxied ?? true;
    const z = await zoneFor(fqdn);
    const recs = await cf<DnsRecord[]>("GET", `/zones/${z.id}/dns_records?name=${encodeURIComponent(fqdn)}&per_page=50`);
    const conflict = recs.find((r) => r.type === "CNAME" || r.type === "AAAA");
    if (conflict) throw new Error(`${fqdn} 已有 ${conflict.type} 记录（${conflict.content}），先手动处理再改 A 记录`);
    const as = recs.filter((r) => r.type === "A");
    if (as.length > 1) throw new Error(`${fqdn} 有 ${as.length} 条 A 记录（${as.map((r) => r.content).join(", ")}），不确定改哪条，先手动合并`);
    const after = { content: ip, proxied };
    const cur = as[0];
    if (cur && cur.content === ip && cur.proxied === proxied) {
      return { success: true, name: fqdn, action: "unchanged", before: after, after };
    }
    const result: DnsChange = {
      success: true,
      name: fqdn,
      action: cur ? "update" : "create",
      before: cur ? { content: cur.content, proxied: cur.proxied } : undefined,
      after,
      dryRun: opts.dryRun || undefined,
    };
    if (opts.dryRun) return result;
    if (cur) {
      await cf("PATCH", `/zones/${z.id}/dns_records/${cur.id}`, { content: ip, proxied });
    } else {
      await cf("POST", `/zones/${z.id}/dns_records`, { type: "A", name: fqdn, content: ip, proxied, ttl: 1 });
    }
    recordOp("dns-point", fqdn, true, `${result.before ? `${result.before.content}${result.before.proxied ? "(代理)" : ""}` : "新建"} → ${ip}${proxied ? "(代理)" : ""}`);
    return result;
  } catch (e) {
    const error = (e as Error).message;
    if (!opts.dryRun) recordOp("dns-point", fqdn, false, error);
    return { success: false, name: fqdn, action: "update", error };
  }
}

/** 删除域名的 A 记录（只删 A，且只有一条时才删） */
export async function removeRecord(name: string, opts: { dryRun?: boolean } = {}): Promise<DnsChange> {
  const fqdn = name.toLowerCase().replace(/\.$/, "");
  try {
    const z = await zoneFor(fqdn);
    const recs = await cf<DnsRecord[]>("GET", `/zones/${z.id}/dns_records?type=A&name=${encodeURIComponent(fqdn)}&per_page=50`);
    if (recs.length === 0) throw new Error(`${fqdn} 没有 A 记录`);
    if (recs.length > 1) throw new Error(`${fqdn} 有 ${recs.length} 条 A 记录，不确定删哪条，先到 Cloudflare 后台处理`);
    const r = recs[0];
    const result: DnsChange = { success: true, name: fqdn, action: "delete", before: { content: r.content, proxied: r.proxied }, dryRun: opts.dryRun || undefined };
    if (opts.dryRun) return result;
    await cf("DELETE", `/zones/${z.id}/dns_records/${r.id}`);
    recordOp("dns-rm", fqdn, true, `删除 A ${r.content}`);
    return result;
  } catch (e) {
    const error = (e as Error).message;
    if (!opts.dryRun) recordOp("dns-rm", fqdn, false, error);
    return { success: false, name: fqdn, action: "delete", error };
  }
}
