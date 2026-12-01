import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EpisodeState } from "@ys/pipeline/light";
import { publishDeps, publishEpisode, publishPlan, type PublishDeps } from "../src/publish.ts";

/** Ağa çıkılmaz: sahte fetch istekleri kaydeder ve sıradaki yanıtı verir. Video ve küçük resim geçici dosyalardır. */
const dir = mkdtempSync(join(tmpdir(), "ys-publish-"));
const video = join(dir, "e1.mp4");
const short = join(dir, "e1.short.mp4");
const thumb = join(dir, "e1.jpg");
for (const f of [video, short, thumb]) writeFileSync(f, "sahte");

const base = (over: Partial<EpisodeState> = {}): EpisodeState =>
  ({
    id: "e1",
    createdAt: "t",
    input: { topic: "Fatih", lang: "tr", targetSec: 180, tier: "economy", aiClipRatio: 0, budgetUsd: 10, width: 1920, height: 1080, fps: 30 },
    done: {},
    agentCostUsd: 0,
    render: { path: video, at: "r1", thumbnail: thumb },
    short: { path: short, title: "Kısa başlık", scenes: ["s1"], sec: 40, at: "s1" },
    package: { title: "Ana başlık", thumbnailText: "x", description: "Açıklama\n\n0:00 Giriş\n\n#tarih", tags: ["tarih", "osmanlı"], at: "p" },
    ...over,
  }) as EpisodeState;

type Reply = Response | Error;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function harness(replies: Reply[], env: PublishDeps["env"] = { UPLOAD_POST_API_KEY: "test-key", UPLOAD_POST_USER: "kanal" }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const out: string[] = [];
  const sleeps: number[] = [];
  const deps: PublishDeps = {
    env,
    fetch: (async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      const r = replies.shift() ?? json(404, { status: "not_found" });
      if (r instanceof Error) throw r;
      return r;
    }) as typeof fetch,
    print: (l) => void out.push(l),
    sleep: async (ms) => void sleeps.push(ms),
  };
  const uploads = () => calls.filter((c) => c.init.method === "POST");
  return { deps, calls, out, sleeps, uploads, form: () => uploads()[0]!.init.body as FormData };
}

afterEach(() => {
  vi.restoreAllMocks();
  // Gönderim kaydı testler arasında taşınmaz.
  for (const f of [video, short]) rmSync(`${f}.upload-post.json`, { force: true });
});
const ledger = (f = video) => JSON.parse(readFileSync(`${f}.upload-post.json`, "utf8")) as { key: string; requestId: string; outcome: string; jobId?: string }[];

describe("publishPlan", () => {
  it("defaults to the main video on YouTube, private, with the package texts and thumbnail", () => {
    const plan = publishPlan(base(), {}, {});
    expect(plan).toMatchObject({ platforms: ["youtube"], video, title: "Ana başlık", description: "Açıklama\n\n0:00 Giriş\n\n#tarih", tags: ["tarih", "osmanlı"], thumbnail: thumb, privacy: "private" });
    expect(plan.requestId).toMatch(/^ys-[0-9a-f]{32}$/);
    // Aynı istek aynı kimliği verir (çift gönderi yok); metin ya da platform değişince yeni kimlik.
    expect(publishPlan(base(), {}, {}).requestId).toBe(plan.requestId);
    expect(publishPlan(base(), { platform: "youtube,tiktok" }, {}).requestId).not.toBe(plan.requestId);
  });

  it("publishes the Short with its own title and no description or thumbnail", () => {
    expect(publishPlan(base(), { short: true, platform: " TikTok , youtube,tiktok," }, {})).toMatchObject({ platforms: ["tiktok", "youtube"], video: short, title: "Kısa başlık", description: undefined, thumbnail: undefined });
  });

  it("falls back to the topic without a package, skips a missing thumbnail and reads the privacy default from the env", () => {
    const plan = publishPlan(base({ package: undefined, render: { path: video, at: "r", thumbnail: join(dir, "yok.jpg") } }), {}, { UPLOAD_POST_PRIVACY: "unlisted" });
    expect(plan).toMatchObject({ title: "Fatih", description: undefined, tags: [], thumbnail: undefined, privacy: "unlisted" });
    expect(publishPlan(base(), { platform: "tiktok", privacy: "public" }, {}).thumbnail).toBeUndefined();
    expect(publishPlan(base(), { schedule: "2026-12-05T18:00", timezone: "Europe/Istanbul" }, {})).toMatchObject({ schedule: "2026-12-05T18:00", timezone: "Europe/Istanbul" });
    expect(publishPlan(base(), { timezone: "Europe/Istanbul" }, {}).timezone).toBeUndefined();
  });

  it("labels only generated episodes as AI by default; the flags override it and --no-ai-label wins", () => {
    const footage = base({ input: { ...base().input, footage: { sources: [], narration: true, transcribe: true, texts: [] } } as EpisodeState["input"] });
    const fromYoutube = base({ input: { ...base().input, fromYoutube: { analysis: "a1", candidate: "c1", url: "https://youtu.be/x" } } as EpisodeState["input"] });
    const film = base({ input: { ...base().input, motion: { colors: [], images: [], narration: false } } as EpisodeState["input"] });
    expect([base(), film, footage, fromYoutube].map((s) => publishPlan(s, {}, {}).aiLabel)).toEqual([true, true, false, false]);
    expect(publishPlan(footage, { aiLabel: true }, {}).aiLabel).toBe(true);
    expect(publishPlan(base(), { noAiLabel: true }, {}).aiLabel).toBe(false);
    expect(publishPlan(footage, { aiLabel: true, noAiLabel: true }, {}).aiLabel).toBe(false);
    // Etiket değişince gönderi de değişir: yeni request_id.
    expect(publishPlan(base(), { noAiLabel: true }, {}).requestId).not.toBe(publishPlan(base(), {}, {}).requestId);
  });

  it("keys the request on the profile and every published field, and keeps identical retries stable", () => {
    const env = { UPLOAD_POST_USER: "kanal" };
    const id = (s = base(), e: PublishDeps["env"] = env) => publishPlan(s, {}, e).requestId;
    const first = id();
    expect(id(base(), { UPLOAD_POST_USER: " kanal " })).toBe(first);
    expect(id(base(), { UPLOAD_POST_USER: "ikinci" })).not.toBe(first);
    expect(id(base({ package: { ...base().package!, description: "Yeni açıklama" } }))).not.toBe(first);
    expect(id(base({ package: { ...base().package!, tags: ["tarih"] } }))).not.toBe(first);
    const t = join(dir, "e2.jpg");
    writeFileSync(t, "kapak");
    const withThumb = base({ render: { path: video, at: "r1", thumbnail: t } });
    const before = id(withThumb);
    expect(id(withThumb)).toBe(before);
    utimesSync(t, new Date(0), new Date(1_000_000));
    expect(id(withThumb)).not.toBe(before);
  });

  it("rejects bad options and missing files before any request", () => {
    expect(() => publishPlan(base(), { platform: "youtube,myspace" }, {})).toThrow("--platform youtube,tiktok,instagram");
    expect(() => publishPlan(base(), { platform: " , " }, {})).toThrow("--platform");
    expect(() => publishPlan(base(), { privacy: "secret" }, {})).toThrow("--privacy private|unlisted|public");
    expect(() => publishPlan(base(), { platform: "instagram" }, {})).toThrow("Instagram'da gizli paylaşım yok");
    expect(publishPlan(base(), { platform: "instagram", privacy: "public" }, {}).platforms).toEqual(["instagram"]);
    // Ortamdaki public varsayılanı Instagram için açık onay sayılmaz; diğer platformlarda geçerli.
    expect(() => publishPlan(base(), { platform: "instagram" }, { UPLOAD_POST_PRIVACY: "public" })).toThrow("komutta --privacy public");
    expect(publishPlan(base(), { platform: "tiktok" }, { UPLOAD_POST_PRIVACY: "public" }).privacy).toBe("public");
    expect(() => publishPlan(base(), { schedule: "yarın" }, {})).toThrow("--schedule ISO-8601");
    expect(() => publishPlan(base({ render: undefined }), {}, {})).toThrow("render edilmedi");
    expect(() => publishPlan(base({ short: undefined }), { short: true }, {})).toThrow("Short'u yok");
    expect(() => publishPlan(base({ render: { path: join(dir, "yok.mp4"), at: "r" } }), {}, {})).toThrow("Video dosyası bulunamadı");
  });
});

describe("publishEpisode", () => {
  it("prints the plan and sends nothing on --dry-run, even without a key", async () => {
    const h = harness([], {});
    await publishEpisode(base(), { dryRun: true, schedule: "2026-12-05T18:00" }, h.deps);
    expect(h.calls).toEqual([]);
    expect(h.out).toContain("  Profil:      (UPLOAD_POST_USER tanımlı değil)");
    expect(h.out).toContain("  Zaman:       2026-12-05T18:00 (UTC)");
    expect(h.out).toContain("  Küçük resim: " + thumb);
    expect(h.out).toContain("  YZ etiketi:  açık (is_ai_generated)");
    expect(h.out.at(-1)).toBe("Deneme (--dry-run): hiçbir şey gönderilmedi.");
    const p = harness([]);
    await publishEpisode(base({ package: undefined }), { dryRun: true, short: true, schedule: "2026-12-05T18:00", timezone: "Europe/Istanbul" }, p.deps);
    expect(p.out).toEqual(expect.arrayContaining(["Upload-Post yayını: e1 (Short)", "  Profil:      kanal", "  Zaman:       2026-12-05T18:00 (Europe/Istanbul)", "  Küçük resim: yok", "  Etiketler:   yok"]));
  });

  it("needs both the key and the profile name, and calls nothing without them", async () => {
    for (const env of [{ UPLOAD_POST_USER: "kanal" }, { UPLOAD_POST_API_KEY: "test-key", UPLOAD_POST_USER: " " }]) {
      const h = harness([], env);
      await expect(publishEpisode(base(), {}, h.deps)).rejects.toThrow("UPLOAD_POST_API_KEY ve UPLOAD_POST_USER");
      expect(h.calls).toEqual([]);
    }
  });

  it("sends one multipart upload with the Apikey header and the package, then polls the same request_id", async () => {
    const h = harness([
      json(200, { success: true, request_id: "x" }),
      json(200, { status: "in_progress" }),
      json(200, { status: "completed", results: [{ platform: "youtube", success: true, post_url: "https://youtu.be/v" }, { platform: "tiktok", success: true, message: "Uploaded" }, { platform: "x", success: false }] }),
    ]);
    await publishEpisode(base(), { platform: "youtube,tiktok" }, h.deps);
    const plan = publishPlan(base(), { platform: "youtube,tiktok" }, h.deps.env);
    const [upload, ...polls] = h.calls;
    expect(upload!.url).toBe("https://api.upload-post.com/api/upload");
    expect(upload!.init.headers).toEqual({ Authorization: "Apikey test-key", "Idempotency-Key": plan.requestId });
    const f = h.form();
    expect(f.get("user")).toBe("kanal");
    expect(f.getAll("platform[]")).toEqual(["youtube", "tiktok"]);
    expect((f.get("video") as File).name).toBe("e1.mp4");
    expect((f.get("thumbnail") as File).name).toBe("e1.jpg");
    expect(f.get("title")).toBe("Ana başlık");
    expect(f.get("description")).toContain("0:00 Giriş");
    expect(f.getAll("tags[]")).toEqual(["tarih", "osmanlı"]);
    expect(Object.fromEntries(["privacyStatus", "privacy_level", "is_ai_generated", "async_upload", "request_id", "external_id"].map((k) => [k, f.get(k)]))).toEqual({
      privacyStatus: "private",
      privacy_level: "SELF_ONLY",
      is_ai_generated: "true",
      async_upload: "true",
      request_id: plan.requestId,
      external_id: "e1",
    });
    expect(f.has("scheduled_date")).toBe(false);
    expect(polls.map((c) => [c.url, c.init.headers])).toEqual(
      Array(2).fill([`https://api.upload-post.com/api/uploadposts/status?request_id=${plan.requestId}`, { Authorization: "Apikey test-key" }]),
    );
    expect(h.sleeps).toEqual([10_000]);
    expect(h.out.slice(-4)).toEqual(["  youtube: ✓ https://youtu.be/v", "  tiktok: ✓ Uploaded", "  x: ✗ ", "Yayınlandı."]);
  });

  it("schedules a public post and reports the job without polling", async () => {
    const h = harness([json(202, { success: true, job_id: "job-1" })]);
    await publishEpisode(base(), { short: true, platform: "tiktok,instagram", privacy: "public", schedule: "2026-12-05T18:00", timezone: "Europe/Istanbul", noAiLabel: true }, h.deps);
    expect(h.out).toContain("  YZ etiketi:  kapalı (is_ai_generated)");
    const f = h.form();
    expect([f.get("privacyStatus"), f.get("privacy_level"), f.get("scheduled_date"), f.get("timezone")]).toEqual(["public", "PUBLIC_TO_EVERYONE", "2026-12-05T18:00", "Europe/Istanbul"]);
    expect([f.has("description"), f.has("thumbnail"), f.get("title"), f.get("is_ai_generated")]).toEqual([false, false, "Kısa başlık", "false"]);
    expect(h.calls).toHaveLength(1);
    expect(h.out.at(-1)).toContain("Zamanlandı: job_id=job-1");
  });

  it("does not treat the job_id of an immediate async upload as scheduled and keeps polling the request_id", async () => {
    const h = harness([json(200, { success: true, request_id: "x", job_id: "job-async" }), json(200, { status: "completed", results: [] })]);
    await publishEpisode(base(), {}, h.deps);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.url).toContain("/uploadposts/status?request_id=ys-");
    expect(h.out.some((l) => l.startsWith("Zamanlandı"))).toBe(false);
    expect(h.out.at(-1)).toBe("Yayınlandı.");
  });

  it("treats 400/401/403/422 as a final rejection and does not poll", async () => {
    for (const [status, body, text] of [
      [400, { success: false, message: "title too long" }, "reddetti (400): title too long"],
      [401, { error: "Invalid API key" }, "reddetti (401): Invalid API key"],
      [403, "yasak", "reddetti (403): yanıt okunamadı"],
      [422, {}, "reddetti (422): yanıt okunamadı"],
    ] as const) {
      const h = harness([json(status, body)]);
      await expect(publishEpisode(base(), {}, h.deps)).rejects.toThrow(text);
      expect(h.calls).toHaveLength(1);
    }
    const plain = harness([new Response("<html>", { status: 403 })]);
    await expect(publishEpisode(base(), {}, plain.deps)).rejects.toThrow("reddetti (403): yanıt okunamadı");
  });

  it("shows the plan limit on 429 and a 2xx refusal without polling", async () => {
    const h = harness([json(429, { message: "Monthly limit reached" })]);
    await expect(publishEpisode(base(), {}, h.deps)).rejects.toThrow("plan sınırı (429): Monthly limit reached");
    const refused = harness([json(200, { success: false, message: "Profile not found" })]);
    await expect(publishEpisode(base(), {}, refused.deps)).rejects.toThrow("reddetti: Profile not found");
    expect([h.calls.length, refused.calls.length]).toEqual([1, 1]);
  });

  it("on a 5xx checks the status instead of re-uploading and ends as unknown", async () => {
    const h = harness([json(502, { message: "Bad gateway" })]);
    await expect(publishEpisode(base(), {}, h.deps)).rejects.toThrow(/Sonuç bilinmiyor \(request_id=ys-[0-9a-f]{32}\)\. Yeniden yayınlamayın/);
    expect(h.uploads()).toHaveLength(1);
    expect(h.calls.slice(1).every((c) => c.url.includes("/uploadposts/status?request_id=ys-"))).toBe(true);
    expect(h.calls).toHaveLength(7);
    expect(h.sleeps).toHaveLength(5);
  });

  it("after a dropped connection finds the upload by request_id", async () => {
    const h = harness([new TypeError("fetch failed"), json(200, { status: "completed", results: [] })]);
    await publishEpisode(base(), {}, h.deps);
    expect(h.uploads()).toHaveLength(1);
    expect(h.out.at(-1)).toBe("Yayınlandı.");
  });

  it("after an unreadable 2xx keeps the last known status and says it is still running", async () => {
    const h = harness([new Response("ok", { status: 200 }), new TypeError("fetch failed"), new Response("x", { status: 200 }), json(200, {}), json(200, { status: "processing" }), json(500, {}), json(200, { status: "processing" })]);
    await publishEpisode(base(), {}, h.deps);
    expect(h.uploads()).toHaveLength(1);
    expect(h.calls).toHaveLength(7);
    expect(h.out.at(-1)).toMatch(/^Hâlâ işleniyor \(processing\)\. Yeniden yayınlamayın; request_id=ys-/);
  });

  it("reports a failed upload as an error", async () => {
    const h = harness([json(200, { success: true }), json(200, { status: "failed", message: "Video too long", results: [{ platform: "youtube", success: false, message: "Video too long" }] })]);
    await expect(publishEpisode(base(), {}, h.deps)).rejects.toThrow("Yayın başarısız: Video too long");
    expect(h.out.at(-1)).toBe("  youtube: ✗ Video too long");
    const bare = harness([json(200, { success: true }), json(200, { status: "failed" })]);
    await expect(publishEpisode(base(), {}, bare.deps)).rejects.toThrow("Yayın başarısız: ayrıntılar yukarıda");
  });
});

describe("publishEpisode attempt record", () => {
  it("records the attempt and, run again, checks its status instead of uploading", async () => {
    const h = harness([json(200, { success: true }), json(200, { status: "completed", results: [] })]);
    await publishEpisode(base(), {}, h.deps);
    const plan = publishPlan(base(), {}, h.deps.env);
    expect(ledger()).toMatchObject([{ key: plan.requestId, requestId: plan.requestId, outcome: "completed" }]);
    const again = harness([json(200, { status: "completed" })]);
    await expect(publishEpisode(base(), {}, again.deps)).rejects.toThrow(`request_id=${plan.requestId}, durum: completed). İkinci bir gönderi açmak için --force-new`);
    expect(again.uploads()).toHaveLength(0);
    expect(again.calls.map((c) => c.url)).toEqual([`https://api.upload-post.com/api/uploadposts/status?request_id=${plan.requestId}`]);
    const dry = harness([]);
    await publishEpisode(base(), { dryRun: true }, dry.deps);
    expect(dry.out).toContainEqual(expect.stringMatching(/^  Önceki: .* completed \(request_id=ys-/));
  });

  it("refuses again while the earlier result is unknown or scheduled, and --force-new opens a new post", async () => {
    const lost = harness([json(502, {})]);
    await expect(publishEpisode(base(), {}, lost.deps)).rejects.toThrow("Sonuç bilinmiyor");
    expect(ledger()[0]!.outcome).toBe("unknown");
    const still = harness([json(404, {})]);
    await expect(publishEpisode(base(), {}, still.deps)).rejects.toThrow("durum: unknown). İkinci bir gönderi açmak için --force-new");
    expect(still.uploads()).toHaveLength(0);
    const forced = harness([json(200, { success: true }), json(200, { status: "completed", results: [] })]);
    await publishEpisode(base(), { forceNew: true }, forced.deps);
    const sent = forced.form().get("request_id");
    expect(sent).toMatch(/^ys-[0-9a-f]{32}$/);
    expect(sent).not.toBe(ledger()[0]!.requestId);
    expect(forced.uploads()[0]!.init.headers).toMatchObject({ "Idempotency-Key": sent });
    expect(ledger().map((a) => a.outcome)).toEqual(["unknown", "completed"]);

    const args = { short: true, platform: "tiktok", schedule: "2026-12-05T18:00" };
    await publishEpisode(base(), args, harness([json(200, { success: true, job_id: "job-9" })]).deps);
    expect(ledger(short)).toMatchObject([{ outcome: "scheduled", jobId: "job-9" }]);
    const twice = harness([]);
    await expect(publishEpisode(base(), args, twice.deps)).rejects.toThrow("durum: scheduled)");
    expect(twice.calls).toHaveLength(0);
  });

  it("sends again with a new request_id when the earlier attempt was rejected or failed", async () => {
    await expect(publishEpisode(base(), {}, harness([json(400, { message: "bad" })]).deps)).rejects.toThrow("reddetti (400)");
    expect(ledger()[0]!.outcome).toBe("rejected");
    const retry = harness([json(200, { success: true }), json(200, { status: "failed", message: "x" })]);
    await expect(publishEpisode(base(), {}, retry.deps)).rejects.toThrow("Yayın başarısız");
    expect(retry.uploads()).toHaveLength(1);
    const third = harness([json(200, { success: true }), json(200, { status: "completed", results: [] })]);
    await publishEpisode(base(), {}, third.deps);
    const ids = ledger().map((a) => a.requestId);
    expect(new Set(ids).size).toBe(3);
    expect(ledger().map((a) => a.outcome)).toEqual(["rejected", "failed", "completed"]);
  });

  it("uploads again when an attempt with an unknown result turns out to have failed, and ignores an unreadable record", async () => {
    await expect(publishEpisode(base(), {}, harness([json(503, {})]).deps)).rejects.toThrow("Sonuç bilinmiyor");
    const later = harness([json(200, { status: "failed" }), json(200, { success: true }), json(200, { status: "completed", results: [] })]);
    await publishEpisode(base(), {}, later.deps);
    expect(later.uploads()).toHaveLength(1);
    expect(ledger().map((a) => a.outcome)).toEqual(["failed", "completed"]);
    writeFileSync(`${video}.upload-post.json`, "{}");
    const fresh = harness([json(200, { success: true }), json(200, { status: "completed", results: [] })]);
    await publishEpisode(base(), {}, fresh.deps);
    expect(fresh.form().get("request_id")).toBe(publishPlan(base(), {}, fresh.deps.env).requestId);
  });

  it("reports a thumbnail removed after planning as a local error, before sending or recording anything", async () => {
    const t = join(dir, "gider.jpg");
    writeFileSync(t, "kapak");
    const h = harness([]);
    const print = h.deps.print;
    // Plan yazıldıktan sonra, form hazırlanmadan önce dosya silinir.
    h.deps.print = (l) => {
      print(l);
      if (l.startsWith("  YZ etiketi:") && existsSync(t)) unlinkSync(t);
    };
    await expect(publishEpisode(base({ render: { path: video, at: "r1", thumbnail: t } }), {}, h.deps)).rejects.toThrow(/ENOENT|Unable to open file/);
    expect(h.calls).toHaveLength(0);
    expect(existsSync(`${video}.upload-post.json`)).toBe(false);
  });
});

it("publishDeps uses the process env, console and real timers", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const deps = publishDeps();
  expect(deps.env).toBe(process.env);
  expect(deps.fetch).toBe(globalThis.fetch);
  deps.print("satır");
  expect(log).toHaveBeenCalledWith("satır");
  await expect(deps.sleep(1)).resolves.toBeUndefined();
});
