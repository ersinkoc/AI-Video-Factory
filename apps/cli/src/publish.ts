import { createHash } from "node:crypto";
import { existsSync, openAsBlob, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import type { EpisodeState } from "@ys/pipeline";

/**
 * İsteğe bağlı yayın: bitmiş bölümü ya da Short'unu, paket aşamasının başlık, açıklama, etiket ve küçük resmiyle
 * Upload-Post API'si üzerinden YouTube, TikTok ve Instagram'a gönderir. Yalnız `episode publish` ile çalışır; render,
 * kuyruk ya da Stüdyo kendiliğinden yayınlamaz. UPLOAD_POST_API_KEY yoksa başka hiçbir şey değişmez.
 * Alanlar: https://docs.upload-post.com/api/upload-video · durum: https://docs.upload-post.com/api/upload-status
 */

const API = "https://api.upload-post.com/api";
export const PLATFORMS = ["youtube", "tiktok", "instagram"] as const;
type Platform = (typeof PLATFORMS)[number];
const PRIVACY = ["private", "unlisted", "public"] as const;
type Privacy = (typeof PRIVACY)[number];
/** Kesin ret: istek olduğu gibi tekrar gönderilse de geçmez. Diğer hatalarda yükleme gitmiş olabilir. */
const REJECTED = new Set([400, 401, 403, 422]);
const FINAL = new Set(["completed", "failed"]);
/** Durum sorgusu ~10 sn arayla (API önerisi): kabul edilen yükleme en çok 15 dk, yanıtı belirsiz olan 1 dk izlenir. */
const POLL_MS = 10_000;
const POLLS = 90;
const UNSURE_POLLS = 6;

export interface PublishArgs {
  short?: boolean;
  /** Virgüllü: youtube,tiktok,instagram (varsayılan youtube). */
  platform?: string;
  privacy?: string;
  schedule?: string;
  timezone?: string;
  dryRun?: boolean;
  /** YZ etiketi: varsayılan yalnız üretilmiş bölümlerde (konu, film) açık; bayraklar ezer, --no-ai-label kazanır. */
  aiLabel?: boolean;
  noAiLabel?: boolean;
  /** Daha önce gönderilmiş aynı içerik için bilerek yeni bir gönderi açar (yeni request_id). */
  forceNew?: boolean;
}

export interface PublishDeps {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  print: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
}

export const publishDeps = (): PublishDeps => ({
  env: process.env,
  fetch: globalThis.fetch,
  print: (line) => console.log(line),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});

export interface PublishPlan {
  platforms: Platform[];
  video: string;
  title: string;
  description?: string;
  tags: string[];
  thumbnail?: string;
  privacy: Privacy;
  schedule?: string;
  timezone?: string;
  /** is_ai_generated: kullanıcının kendi videosundan (footage, YouTube adayı) kesilen Short'ta varsayılan kapalı. */
  aiLabel: boolean;
  /** Aynı video, profil, metin, küçük resim, platform ve zaman için hep aynı: tekrar çalıştırmak ikinci gönderi açmaz (Idempotency-Key). */
  requestId: string;
}

/**
 * Gönderim kaydı: videonun yanında `<video>.upload-post.json`. Upload-Post idempotency anahtarını 24 saat tutar; kayıt
 * sayesinde aynı komut günler sonra da ikinci gönderi açmaz. `key` içeriğin kimliği, `requestId` gönderilen kimliktir.
 */
interface Attempt {
  key: string;
  requestId: string;
  at: string;
  outcome: string;
  jobId?: string;
}
const ledgerPath = (video: string) => `${video}.upload-post.json`;
function readLedger(video: string): Attempt[] {
  const path = ledgerPath(video);
  if (!existsSync(path)) return [];
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  return Array.isArray(data) ? (data as Attempt[]) : [];
}
const writeLedger = (video: string, attempts: Attempt[]) => writeFileSync(ledgerPath(video), `${JSON.stringify(attempts, null, 2)}\n`);
/** Hiçbir şey yayınlanmamış sonuçlar: aynı içerik --force-new olmadan yeniden gönderilebilir. */
const RETRYABLE = new Set(["rejected", "failed"]);

type Body = Record<string, unknown>;
interface Status {
  status: string;
  message?: string;
  results?: { platform?: string; success?: boolean; message?: string; post_url?: string }[];
}

/** Ne yayınlanacağı: ağa çıkmadan, bölüm kaydından ve paketten. */
export function publishPlan(state: EpisodeState, args: PublishArgs, env: PublishDeps["env"]): PublishPlan {
  const platforms = [...new Set((args.platform ?? "youtube").split(",").map((p) => p.trim().toLowerCase()).filter(Boolean))];
  const unknown = platforms.filter((p) => !(PLATFORMS as readonly string[]).includes(p));
  if (!platforms.length || unknown.length) throw new Error(`--platform ${PLATFORMS.join(",")} (virgüllü)`);
  const privacy = args.privacy ?? env.UPLOAD_POST_PRIVACY ?? "private";
  if (!(PRIVACY as readonly string[]).includes(privacy)) throw new Error(`--privacy ${PRIVACY.join("|")}`);
  // Instagram'da gizli ya da liste dışı gönderi yok: komutta açıkça --privacy public istenmeli (UPLOAD_POST_PRIVACY yetmez).
  if (platforms.includes("instagram") && args.privacy !== "public") throw new Error("Instagram'da gizli paylaşım yok: Instagram için komutta --privacy public verin.");
  if (args.schedule !== undefined && Number.isNaN(Date.parse(args.schedule))) throw new Error("--schedule ISO-8601 tarih olmalı (ör. 2026-12-05T18:00)");
  const out = args.short ? state.short : state.render;
  if (!out) throw new Error(args.short ? "Bu bölümün Short'u yok (dikey bölüm --short olmadan yayınlanır)." : "Bölüm henüz render edilmedi.");
  if (!existsSync(out.path)) throw new Error(`Video dosyası bulunamadı: ${out.path}`);
  const pkg = state.package;
  // Short'un başlığı short aşamasında paketten seçilir; ana videonun açıklaması bölüm satırları ve hashtag'leri içerir.
  const title = args.short ? state.short!.title : (pkg?.title ?? state.input.topic);
  const wanted = args.short || !platforms.includes("youtube") ? undefined : state.render?.thumbnail;
  const thumbnail = wanted && existsSync(wanted) ? wanted : undefined;
  const description = args.short ? undefined : pkg?.description;
  const tags = pkg?.tags ?? [];
  const own = Boolean(state.input.footage || state.input.fromYoutube);
  const aiLabel = args.noAiLabel ? false : args.aiLabel || !own;
  // Profil ve gönderilen her alan kimliğe girer: biri değişince yeni gönderi, aynı komut aynı kimlik.
  const thumb = thumbnail && statSync(thumbnail);
  const user = env.UPLOAD_POST_USER?.trim() ?? "";
  const requestId = createHash("sha256")
    .update(JSON.stringify([state.id, user, out.path, out.at, platforms, title, description, tags, thumb && [thumbnail, thumb.size, thumb.mtimeMs], privacy, args.schedule, args.timezone, aiLabel]))
    .digest("hex")
    .slice(0, 32);
  return {
    platforms: platforms as Platform[],
    video: out.path,
    title,
    description,
    tags,
    thumbnail,
    privacy: privacy as Privacy,
    schedule: args.schedule,
    timezone: args.schedule ? args.timezone : undefined,
    aiLabel,
    requestId: `ys-${requestId}`,
  };
}

export async function publishEpisode(state: EpisodeState, args: PublishArgs, deps: PublishDeps): Promise<void> {
  const plan = publishPlan(state, args, deps.env);
  const key = deps.env.UPLOAD_POST_API_KEY?.trim();
  const user = deps.env.UPLOAD_POST_USER?.trim();
  const { print } = deps;
  // Göndermeden önce ne yayınlanacağı hep yazılır.
  print(`Upload-Post yayını: ${state.id} (${args.short ? "Short" : "ana video"})`);
  print(`  Dosya:       ${plan.video}`);
  print(`  Platformlar: ${plan.platforms.join(", ")}`);
  print(`  Profil:      ${user || "(UPLOAD_POST_USER tanımlı değil)"}`);
  print(`  Başlık:      ${plan.title}`);
  print(`  Gizlilik:    ${plan.privacy}`);
  print(`  Zaman:       ${plan.schedule ? `${plan.schedule}${plan.timezone ? ` (${plan.timezone})` : " (UTC)"}` : "hemen"}`);
  print(`  Küçük resim: ${plan.thumbnail ?? "yok"}`);
  print(`  Etiketler:   ${plan.tags.join(", ") || "yok"}`);
  print(`  YZ etiketi:  ${plan.aiLabel ? "açık" : "kapalı"} (is_ai_generated)`);
  const attempts = readLedger(plan.video);
  const prior = attempts.findLast((a) => a.key === plan.requestId);
  if (prior) print(`  Önceki:      ${prior.at} ${prior.outcome} (request_id=${prior.requestId})`);
  if (args.dryRun) {
    print("Deneme (--dry-run): hiçbir şey gönderilmedi.");
    return;
  }
  if (!key || !user) throw new Error("Yayın için .env'de UPLOAD_POST_API_KEY ve UPLOAD_POST_USER (Upload-Post profil adı) gerekli.");

  const auth = { Authorization: `Apikey ${key}` };
  if (prior && !RETRYABLE.has(prior.outcome) && !args.forceNew) {
    // Aynı içerik daha önce gönderildi: yeniden yüklemek yerine son durumu sorgulanır ve kayda yazılır.
    const now = prior.outcome === "scheduled" ? undefined : await poll(prior.requestId, auth, deps, 1);
    if (now && now.status !== prior.outcome) {
      prior.outcome = now.status;
      writeLedger(plan.video, attempts);
    }
    if (!now || !RETRYABLE.has(now.status)) {
      throw new Error(`Bu içerik ${prior.at} tarihinde gönderildi (request_id=${prior.requestId}, durum: ${now?.status ?? prior.outcome}). İkinci bir gönderi açmak için --force-new verin.`);
    }
  }
  // Buraya önceki bir denemeyle gelindiyse ya o yayınlanmadı ya da --force-new verildi: yeni request_id, yoksa sunucu eskisini tekrar oynatır.
  const sent = prior ? `ys-${createHash("sha256").update(`${plan.requestId}#${attempts.length}`).digest("hex").slice(0, 32)}` : plan.requestId;
  // Form gönderimden önce hazırlanır: yerel dosya hatası "sonuç bilinmiyor" sayılmaz, doğrudan yükselir.
  const form = await uploadForm(plan, user, state.id, sent);
  const attempt: Attempt = { key: plan.requestId, requestId: sent, at: new Date().toISOString(), outcome: "sending" };
  attempts.push(attempt);
  writeLedger(plan.video, attempts);
  const record = (outcome: string, jobId?: string) => {
    Object.assign(attempt, { outcome }, jobId ? { jobId } : {});
    writeLedger(plan.video, attempts);
  };
  let res: Response | undefined;
  try {
    res = await deps.fetch(`${API}/upload`, { method: "POST", headers: { ...auth, "Idempotency-Key": sent }, body: form });
  } catch {
    // Bağlantı koptu: yükleme sunucuya ulaşmış olabilir, aşağıda durumuna bakılır.
  }
  const body = res && (await readJson(res));
  const refuse = (message: string) => {
    record("rejected");
    return new Error(message);
  };
  if (res && REJECTED.has(res.status)) throw refuse(`Upload-Post isteği reddetti (${res.status}): ${reason(body)}`);
  if (res?.status === 429) throw refuse(`Upload-Post plan sınırı (429): ${reason(body)}`);
  if (res?.ok && body?.success === false) throw refuse(`Upload-Post isteği reddetti: ${reason(body)}`);
  // Zamansız eşzamansız yükleme de job_id döndürür: yalnız tarih istendiyse "zamanlandı" sayılır, yoksa request_id izlenir.
  if (res?.ok && plan.schedule && typeof body?.job_id === "string") {
    record("scheduled", body.job_id);
    print(`Zamanlandı: job_id=${body.job_id}. Durum: Upload-Post panelinde ya da /api/uploadposts/status?job_id=${body.job_id}`);
    return;
  }
  // Kabul edildi ya da sonuç belirsiz (5xx, kesinti, okunamayan yanıt): yeniden gönderilmez, aynı request_id sorgulanır.
  const sure = res?.ok === true && body !== undefined;
  const status = await poll(sent, auth, deps, sure ? POLLS : UNSURE_POLLS);
  record(status?.status ?? "unknown");
  if (!status) {
    throw new Error(`Sonuç bilinmiyor (request_id=${sent}). Yeniden yayınlamayın; önce Upload-Post panelinden durumu kontrol edin.`);
  }
  for (const r of status.results ?? []) print(`  ${r.platform}: ${r.success ? "✓" : "✗"} ${r.post_url ?? r.message ?? ""}`);
  if (status.status === "failed") throw new Error(`Yayın başarısız: ${status.message ?? "ayrıntılar yukarıda"}`);
  if (status.status === "completed") print("Yayınlandı.");
  else print(`Hâlâ işleniyor (${status.status}). Yeniden yayınlamayın; request_id=${sent} ile durumu sorgulayın.`);
}

async function uploadForm(plan: PublishPlan, user: string, episodeId: string, requestId: string): Promise<FormData> {
  const form = new FormData();
  form.append("user", user);
  for (const p of plan.platforms) form.append("platform[]", p);
  // Dosya belleğe okunmaz: uzun bölümler yüzlerce MB olabilir.
  form.append("video", await openAsBlob(plan.video, { type: "video/mp4" }), basename(plan.video));
  form.append("title", plan.title);
  if (plan.description) form.append("description", plan.description);
  for (const t of plan.tags) form.append("tags[]", t);
  if (plan.thumbnail) form.append("thumbnail", await openAsBlob(plan.thumbnail, { type: "image/jpeg" }), basename(plan.thumbnail));
  form.append("privacyStatus", plan.privacy);
  if (plan.platforms.includes("tiktok")) form.append("privacy_level", plan.privacy === "public" ? "PUBLIC_TO_EVERYONE" : "SELF_ONLY");
  // Yapay zekâyla üretilmiş içerik: YouTube containsSyntheticMedia, TikTok AIGC ve Instagram "AI info" etiketi.
  form.append("is_ai_generated", String(plan.aiLabel));
  form.append("async_upload", "true");
  form.append("request_id", requestId);
  form.append("external_id", episodeId);
  if (plan.schedule) form.append("scheduled_date", plan.schedule);
  if (plan.timezone) form.append("timezone", plan.timezone);
  return form;
}

/** Durum gelene kadar sorgular; bitmiş durumda erken döner. Hiç okunamazsa undefined (bilinmiyor). */
async function poll(requestId: string, auth: Record<string, string>, deps: PublishDeps, times: number): Promise<Status | undefined> {
  let last: Status | undefined;
  for (let i = 0; i < times; i++) {
    if (i) await deps.sleep(POLL_MS);
    const res = await deps.fetch(`${API}/uploadposts/status?request_id=${encodeURIComponent(requestId)}`, { headers: auth }).catch(() => undefined);
    const body = res?.ok ? await readJson(res) : undefined;
    if (typeof body?.status !== "string") continue;
    last = body as unknown as Status;
    if (FINAL.has(last.status)) return last;
  }
  return last;
}

async function readJson(res: Response): Promise<Body | undefined> {
  const body: unknown = await res.json().catch(() => undefined);
  return body && typeof body === "object" ? (body as Body) : undefined;
}

const reason = (body: Body | undefined) => String(body?.message ?? body?.error ?? "yanıt okunamadı");
