import http from "node:http";
import crypto from "node:crypto";

const PORT = Number(process.env.PORT || 3000);
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TELEGRAM_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || "").trim();
const IMGBB_API_KEY = (process.env.IMGBB_API_KEY || "").trim();

const OTP_TTL_MS = 3 * 60 * 1000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With",
  "Access-Control-Max-Age": "86400",
  "Content-Type": "application/json; charset=utf-8",
};

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, corsHeaders);
  res.end(JSON.stringify(payload));
}

const appRegisteredPhones = new Map();
let latestAppPhone = "";
const activeOtps = new Map();
let lastUpdateId = 0;

function normalizePhone(phone = "") {
  const digits = String(phone).replace(/\D/g, "");
  if (digits.startsWith("251") && digits.length === 12) return `+${digits}`;
  if (digits.startsWith("0") && digits.length === 10) return `+251${digits.slice(1)}`;
  if (digits.length === 9) return `+251${digits}`;
  return digits ? `+${digits}` : "";
}

function generateOtpCode() {
  return String(crypto.randomInt(100000, 999999));
}

async function readJsonBody(req, maxBytes = 15 * 1024 * 1024) {
  let size = 0;
  let raw = "";
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("Payload too large");
    raw += chunk;
  }
  return raw ? JSON.parse(raw) : {};
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function telegramApi(method, payload) {
  if (!TELEGRAM_BOT_TOKEN) return { ok: false, error: "TELEGRAM_BOT_TOKEN is not set" };
  const url = `https://api.telegram.org/bot${encodeURIComponent(TELEGRAM_BOT_TOKEN)}/${method}`;
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    return { ok: false, error: data.description || `Telegram error (${res.status})`, data };
  }
  return { ok: true, data };
}

async function sendStartContactRequest(chatId) {
  const text =
    "👋 ሰላም! የ Grage መለያዎን ለማረጋገጥ፡-\n\n" +
    "👇 ከታች በስልክዎ ግርጌ ያለውን ቁልፍ ይንኩ፡-\n" +
    "[ 📱 ስልክ ቁጥር ያጋሩ (Share Contact) ]\n\n" +
    "💡 ቁልፉ ከስር ካልታየዎት፡- ከታች በመልዕክት መጻፊያው (Message bar) በቀኝ በኩል ያለውን የአራት ካሬዎች ምልክት [ 田 ] ይንኩ!";

  return telegramApi("sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: {
      keyboard: [[{ text: "📱 እባክዎን ስልክ ቁጥርዎን ያጋሩ (Share Contact)", request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  });
}

async function processTelegramUpdate(update) {
  if (typeof update.update_id === "number" && update.update_id >= lastUpdateId) {
    lastUpdateId = update.update_id + 1;
  }

  const msg = update.message;
  if (!msg || !msg.chat?.id) return;

  const chatId = String(msg.chat.id);
  const text = String(msg.text || "").trim();

  if (text === "/start" || text.startsWith("/start ")) {
    await sendStartContactRequest(chatId);
    return;
  }

  if (msg.contact?.phone_number) {
    const sharedPhone = normalizePhone(msg.contact.phone_number);
    const expectedAppPhone = latestAppPhone;

    if (!expectedAppPhone || !sharedPhone || sharedPhone !== expectedAppPhone) {
      await telegramApi("sendMessage", {
        chat_id: chatId,
        text: "❌ እባክዎን በአፑ ላይ ትክክለኛ ስልክ ቁጥርዎን ያስገቡ፤ ይህ ስህተት ነው።",
      });
      return;
    }

    const otpCode = generateOtpCode();
    const expiresAt = Date.now() + OTP_TTL_MS;
    activeOtps.set(sharedPhone, { code: otpCode, expiresAt, chatId });
    appRegisteredPhones.set(sharedPhone, { registeredAt: Date.now(), chatId });

    await telegramApi("sendMessage", {
      chat_id: chatId,
      text:
        `🔐 Grage የማረጋገጫ ኮድ (OTP):-\n\n` +
        `የእርስዎ ኮድ: ${otpCode}\n` +
        `ስልክ: ${sharedPhone}\n\n` +
        `⏰ ይህ ኮድ ለ 3 ደቂቃ ብቻ ያገለግላል።`,
    });
  }
}

async function pollTelegramUpdatesOnce() {
  if (!TELEGRAM_BOT_TOKEN) return;
  try {
    const params = new URLSearchParams({
      timeout: "0",
      allowed_updates: JSON.stringify(["message"]),
    });
    if (lastUpdateId > 0) params.set("offset", String(lastUpdateId));

    const url = `https://api.telegram.org/bot${encodeURIComponent(
      TELEGRAM_BOT_TOKEN
    )}/getUpdates?${params.toString()}`;
    const res = await fetchWithTimeout(url, {}, 10000);
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok && Array.isArray(data.result)) {
      for (const update of data.result) {
        await processTelegramUpdate(update);
      }
    }
  } catch (err) {
    console.warn("[telegram-poll]", err?.message || err);
  }
}

async function handleRegisterPhone(req, res) {
  const { phone = "", appPhone = "" } = await readJsonBody(req);
  const normalized = normalizePhone(phone || appPhone);

  if (!normalized) {
    sendJson(res, 400, {
      ok: false,
      error: "እባክዎን በአፑ ላይ ትክክለኛ ስልክ ቁጥርዎን ያስገቡ፤ ይህ ስህተት ነው።",
    });
    return;
  }

  latestAppPhone = normalized;
  appRegisteredPhones.set(normalized, { registeredAt: Date.now(), chatId: "" });

  sendJson(res, 200, {
    ok: true,
    phone: normalized,
    message: "ስልክ ቁጥሩ በGrage ተመዝግቧል። አሁን በTelegram ቦቱ /start ብለው ስልክ ቁጥርዎን ያጋሩ።",
  });
}

async function handleVerifyOtp(req, res) {
  const { phone = "", appPhone = "", otp = "", code = "" } = await readJsonBody(req);
  const normalized = normalizePhone(phone || appPhone);
  const inputOtp = String(otp || code || "").trim();

  const record = activeOtps.get(normalized);
  if (!record || Date.now() > record.expiresAt) {
    activeOtps.delete(normalized);
    sendJson(res, 400, {
      ok: false,
      error: "የይለፍ ቃሉ ጊዜው አልፎበታል (ከ3 ደቂቃ በላይ ሆኗል) ወይም አልተገኘም። እንደገና ይሞክሩ።",
    });
    return;
  }

  if (record.code !== inputOtp) {
    sendJson(res, 400, {
      ok: false,
      error: "የገቡት የይለፍ ቃል (OTP) ትክክል አይደለም።",
    });
    return;
  }

  activeOtps.delete(normalized);
  sendJson(res, 200, {
    ok: true,
    verified: true,
    phone: normalized,
    message: "በተሳካ ሁኔታ ተረጋግጧል።",
  });
}

async function handleSendOtp(req, res) {
  await pollTelegramUpdatesOnce();

  const { appPhone = "", sharedPhone = "" } = await readJsonBody(req);
  const normalizedApp = normalizePhone(appPhone || latestAppPhone);
  const normalizedShared = normalizePhone(sharedPhone);

  if (!normalizedApp || !normalizedShared || normalizedApp !== normalizedShared) {
    sendJson(res, 400, {
      ok: false,
      matched: false,
      error: "እባክዎን በአፑ ላይ ትክክለኛ ስልክ ቁጥርዎን ያስገቡ፤ ይህ ስህተት ነው።",
    });
    return;
  }

  const entry = appRegisteredPhones.get(normalizedApp);
  const targetChatId = entry?.chatId || TELEGRAM_CHAT_ID;
  if (!targetChatId) {
    sendJson(res, 400, {
      ok: false,
      matched: false,
      error: "በመጀመሪያ በTelegram ቦቱ ስልክ ቁጥርዎን ያጋሩ።",
    });
    return;
  }

  const otpCode = generateOtpCode();
  const expiresAt = Date.now() + OTP_TTL_MS;
  activeOtps.set(normalizedApp, { code: otpCode, expiresAt, chatId: targetChatId });

  const tgRes = await telegramApi("sendMessage", {
    chat_id: targetChatId,
    text:
      `🔐 Grage የማረጋገጫ ኮድ (OTP):-\n\n` +
      `የእርስዎ ኮድ: ${otpCode}\n` +
      `ስልክ: ${normalizedApp}\n\n` +
      `⏰ ይህ ኮድ ለ 3 ደቂቃ ብቻ ያገለግላል።`,
  });

  if (!tgRes.ok) {
    sendJson(res, 500, {
      ok: false,
      matched: true,
      error: `የTelegram መልዕክት መላክ አልተቻለም: ${tgRes.error}`,
    });
    return;
  }

  sendJson(res, 200, {
    ok: true,
    matched: true,
    phone: normalizedApp,
    otp: otpCode,
    expiresInSeconds: 180,
    message: "የይለፍ ቃል (OTP) ለ3 ደቂቃ የሚቆይ ወደ Telegram ተልኳል።",
  });
}

async function handleAi(req, res) {
  if (!GEMINI_API_KEY) {
    sendJson(res, 500, { ok: false, error: "GEMINI_API_KEY is not set" });
    return;
  }

  const { message } = await readJsonBody(req);
  if (!message || !String(message).trim()) {
    sendJson(res, 400, { ok: false, error: "Missing message" });
    return;
  }

  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  const apiRes = await fetchWithTimeout(geminiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: String(message) }] }],
    }),
  });

  const data = await apiRes.json().catch(() => ({}));
  const reply =
    data?.candidates?.[0]?.content?.parts?.[0]?.text ??
    data?.error?.message ??
    "ምንም ምላሽ አልተገኘም";

  sendJson(res, apiRes.ok ? 200 : 500, { ok: apiRes.ok, reply });
}

async function handleNotify(req, res) {
  const { title = "ማሳወቂያ", body = "", target = "all", meta = {} } = await readJsonBody(req);
  if (!body && !title) {
    sendJson(res, 400, { ok: false, error: "Missing notification content" });
    return;
  }

  const notification = {
    id: `notif_${Date.now()}`,
    title,
    body,
    target,
    meta,
    createdAt: new Date().toISOString(),
  };

  const deliveredVia = ["server-queue"];
  const telegramStatus = {
    configured: Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID),
    sent: false,
    error: null,
  };

  if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
    const text = `🔔 ${title}\n${body}\nTarget: ${target}`;
    const tgRes = await telegramApi("sendMessage", {
      chat_id: TELEGRAM_CHAT_ID,
      text,
    });
    if (tgRes.ok) {
      deliveredVia.push("telegram");
      telegramStatus.sent = true;
      telegramStatus.messageId = tgRes.data?.result?.message_id || null;
    } else {
      telegramStatus.error = tgRes.error;
    }
  } else {
    telegramStatus.error = "TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set";
  }

  sendJson(res, 200, {
    ok: true,
    deliveredVia,
    telegram: telegramStatus,
    notification,
  });
}

async function handleUpload(req, res) {
  const { fileName = "photo.jpg", mimeType = "image/jpeg", base64 = "" } = await readJsonBody(req);
  if (!base64 || typeof base64 !== "string") {
    sendJson(res, 400, { ok: false, error: "Missing base64 image data" });
    return;
  }

  const cleanBase64 = base64.includes(",") ? base64.split(",")[1] : base64;
  const buffer = Buffer.from(cleanBase64, "base64");
  if (!buffer.length) {
    sendJson(res, 400, { ok: false, error: "Invalid image data" });
    return;
  }

  const safeName = String(fileName).replace(/[^a-zA-Z0-9._-]/g, "_");
  const storagePath = `seniya-pos7/${Date.now()}-${safeName}`;

  if (!IMGBB_API_KEY) {
    console.error("[upload] IMGBB_API_KEY is missing");
    sendJson(res, 500, { ok: false, error: "IMGBB_API_KEY is not configured on server" });
    return;
  }

  console.log(`[upload] start file=${safeName} bytes=${buffer.length}`);

  const form = new URLSearchParams();
  form.append("key", IMGBB_API_KEY);
  form.append("image", cleanBase64);
  form.append("name", safeName);

  const imgbbRes = await fetchWithTimeout(
    "https://api.imgbb.com/1/upload",
    {
      method: "POST",
      body: form,
    },
    30000
  );

  const imgbbData = await imgbbRes.json().catch(() => ({}));
  if (!imgbbRes.ok || !imgbbData?.success) {
    const errMsg = imgbbData?.error?.message || `ImgBB upload failed (${imgbbRes.status})`;
    console.error(`[upload] failed file=${safeName} reason=${errMsg}`);
    sendJson(res, 502, {
      ok: false,
      error: errMsg,
    });
    return;
  }

  const imageUrl = imgbbData?.data?.display_url || imgbbData?.data?.url || "";
  if (!imageUrl) {
    console.error(`[upload] no url returned file=${safeName}`);
    sendJson(res, 502, { ok: false, error: "ImgBB returned no image URL" });
    return;
  }

  console.log(`[upload] ok file=${safeName} url=${imageUrl}`);

  sendJson(res, 200, {
    ok: true,
    storage: "imgbb",
    fileName: safeName,
    path: storagePath,
    mimeType,
    sizeBytes: buffer.length,
    url: imageUrl,
    imageUrl,
    deleteUrl: imgbbData?.data?.delete_url || null,
    uploadedAt: new Date().toISOString(),
  });
}

/* ===================== MARKETING AGENT ENDPOINTS =====================
   Secrets live ONLY in environment variables on this server. The app never sends or stores tokens.
   Live sends are OFF unless MKT_LIVE_ENABLED=true. Every endpoint supports dryRun (default: true). */
const MKT_LIVE_ENABLED = String(process.env.MKT_LIVE_ENABLED || "").trim().toLowerCase() === "true";
const MKT_TELEGRAM_CHAT_ID = (process.env.MKT_TELEGRAM_CHAT_ID || TELEGRAM_CHAT_ID || "").trim();
const WHATSAPP_TOKEN = (process.env.WHATSAPP_TOKEN || "").trim();
const WHATSAPP_PHONE_ID = (process.env.WHATSAPP_PHONE_ID || "").trim();
const WHATSAPP_TO = (process.env.WHATSAPP_TO || "").trim();
const FACEBOOK_PAGE_ID = (process.env.FACEBOOK_PAGE_ID || "").trim();
const FACEBOOK_PAGE_TOKEN = (process.env.FACEBOOK_PAGE_TOKEN || "").trim();
const MKT_CHANNELS = ["telegram", "whatsapp", "tiktok", "instagram", "facebook"];
/* Optional automation webhooks (Make / Zapier / n8n). Needed for TikTok & Instagram (media/app-review). */
function mktWebhook(ch) {
  /* per-channel URL wins; otherwise one shared Make scenario URL (payload carries "channel" so Make can route) */
  const u = (process.env[`MKT_WEBHOOK_${ch.toUpperCase()}`] || process.env.MKT_MAKE_WEBHOOK || "").trim();
  return /^https:\/\//i.test(u) ? u : "";
}
const CANON_STORE = "store_251989806725";
const RETIRED_STORE = "store_251977214748";
function mktStoreId(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s || s === RETIRED_STORE) return CANON_STORE; /* retired id is never echoed or used */
  return /^[a-z0-9_]{3,60}$/.test(s) ? s : CANON_STORE;
}
const mktDone = new Map(); /* postId -> { at, result }  (idempotency: never double-send) */
const mktLiveHits = [];
function mktRateOk() {
  const now = Date.now();
  while (mktLiveHits.length && now - mktLiveHits[0] > 60000) mktLiveHits.shift();
  if (mktLiveHits.length >= 10) return false;
  mktLiveHits.push(now);
  return true;
}
function mktConfigured(ch) {
  if (mktWebhook(ch)) return { ok: true, via: "webhook" };
  if (ch === "telegram") return TELEGRAM_BOT_TOKEN && MKT_TELEGRAM_CHAT_ID ? { ok: true, via: "api" } : { ok: false, why: "TELEGRAM_BOT_TOKEN ወይም MKT_TELEGRAM_CHAT_ID አልተዘጋጀም" };
  if (ch === "whatsapp") return WHATSAPP_TOKEN && WHATSAPP_PHONE_ID && WHATSAPP_TO ? { ok: true, via: "api" } : { ok: false, why: "የ WhatsApp ቅንብር (WHATSAPP_TOKEN/PHONE_ID/TO) አልተዘጋጀም" };
  if (ch === "facebook") return FACEBOOK_PAGE_ID && FACEBOOK_PAGE_TOKEN ? { ok: true, via: "api" } : { ok: false, why: "የ Facebook ቅንብር (FACEBOOK_PAGE_ID/TOKEN) አልተዘጋጀም" };
  return { ok: false, why: `ለ ${ch} በ MKT_WEBHOOK_${ch.toUpperCase()} (https) በኩል ብቻ ይሠራል — አልተዘጋጀም` };
}
async function mktVerify(ch) {
  const c = mktConfigured(ch);
  if (!c.ok) return { connected: false, message: c.why };
  try {
    if (c.via === "webhook") return { connected: true, message: "በ webhook የተዘጋጀ" };
    if (ch === "telegram") {
      const r = await telegramApi("getMe", {});
      return r.ok ? { connected: true, message: "" } : { connected: false, message: `Telegram፦ ${r.error}` };
    }
    if (ch === "facebook") {
      const r = await fetchWithTimeout(`https://graph.facebook.com/v19.0/${encodeURIComponent(FACEBOOK_PAGE_ID)}?fields=id&access_token=${encodeURIComponent(FACEBOOK_PAGE_TOKEN)}`, {}, 12000);
      return r.ok ? { connected: true, message: "" } : { connected: false, message: `Facebook ስህተት (${r.status})` };
    }
    if (ch === "whatsapp") {
      const r = await fetchWithTimeout(`https://graph.facebook.com/v19.0/${encodeURIComponent(WHATSAPP_PHONE_ID)}`, { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` } }, 12000);
      return r.ok ? { connected: true, message: "" } : { connected: false, message: `WhatsApp ስህተት (${r.status})` };
    }
  } catch (e) {
    return { connected: false, message: e?.name === "AbortError" ? "ጊዜው አልፏል" : "ግንኙነት አልተሳካም" };
  }
  return { connected: false, message: "" };
}
async function mktSend(ch, text, ctx) {
  const wh = mktWebhook(ch);
  if (wh) {
    const r = await fetchWithTimeout(wh, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "marketing_post", channel: ch, text, postId: ctx.postId, storeId: ctx.storeId, dryRun: false, sentAt: new Date().toISOString() }) }, 20000);
    return r.ok ? { ok: true } : { ok: false, error: `Webhook ስህተት (${r.status})` };
  }
  if (ch === "telegram") {
    const r = await telegramApi("sendMessage", { chat_id: MKT_TELEGRAM_CHAT_ID, text });
    return r.ok ? { ok: true, id: r.data?.result?.message_id || null } : { ok: false, error: `Telegram፦ ${r.error}` };
  }
  if (ch === "facebook") {
    const body = new URLSearchParams({ message: text, access_token: FACEBOOK_PAGE_TOKEN });
    const r = await fetchWithTimeout(`https://graph.facebook.com/v19.0/${encodeURIComponent(FACEBOOK_PAGE_ID)}/feed`, { method: "POST", body }, 20000);
    const d = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, id: d.id || null } : { ok: false, error: `Facebook ስህተት (${r.status})` };
  }
  if (ch === "whatsapp") {
    const r = await fetchWithTimeout(`https://graph.facebook.com/v19.0/${encodeURIComponent(WHATSAPP_PHONE_ID)}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", to: WHATSAPP_TO, type: "text", text: { body: text } }),
    }, 20000);
    return r.ok ? { ok: true } : { ok: false, error: `WhatsApp ስህተት (${r.status})` };
  }
  return { ok: false, error: "ይህ ቻናል በ webhook በኩል ብቻ ይሠራል" };
}
async function handleMktChannels(req, res) {
  const body = await readJsonBody(req);
  const out = {};
  await Promise.all(MKT_CHANNELS.map(async (ch) => { out[ch] = await mktVerify(ch); }));
  sendJson(res, 200, { ok: true, storeId: mktStoreId(body.storeId), liveEnabled: MKT_LIVE_ENABLED, channels: out });
}
async function handleMktTest(req, res) {
  const b = await readJsonBody(req);
  const ch = String(b.channel || "").toLowerCase();
  if (!MKT_CHANNELS.includes(ch)) { sendJson(res, 400, { ok: false, error: "ያልታወቀ ቻናል" }); return; }
  /* test never posts anything: it only verifies configuration/credentials */
  const v = await mktVerify(ch);
  if (!v.connected) { sendJson(res, 502, { ok: false, channel: ch, error: v.message || "ቻናሉ አልተገናኘም" }); return; }
  sendJson(res, 200, { ok: true, channel: ch, dryRun: true, connected: true, message: "ግንኙነቱ ትክክል ነው — ምንም አልተላከም" });
}
async function handleMktPublish(req, res) {
  const b = await readJsonBody(req);
  const ch = String(b.channel || "tiktok").toLowerCase();
  const text = String(b.text || "").trim();
  const postId = String(b.postId || "").slice(0, 60);
  const storeId = mktStoreId(b.storeId);
  const dryRun = b.dryRun !== false; /* anything but an explicit false is a dry run */
  if (!MKT_CHANNELS.includes(ch)) { sendJson(res, 400, { ok: false, error: "ያልታወቀ ቻናል" }); return; }
  if (!text) { sendJson(res, 400, { ok: false, error: "ጽሑፉ ባዶ ነው" }); return; }
  if (text.length > 4000) { sendJson(res, 400, { ok: false, error: "ጽሑፉ ከ4000 ፊደል በላይ ነው" }); return; }
  if (!postId) { sendJson(res, 400, { ok: false, error: "የልጥፍ መለያ (postId) ይጎድላል" }); return; }
  const c = mktConfigured(ch);
  if (dryRun) {
    if (!c.ok) { sendJson(res, 502, { ok: false, dryRun: true, error: c.why }); return; }
    sendJson(res, 200, { ok: true, dryRun: true, channel: ch, storeId, via: c.via, length: text.length, message: "ሙከራ ተሳክቷል — ምንም አልተላከም" });
    return;
  }
  if (!MKT_LIVE_ENABLED) { sendJson(res, 403, { ok: false, error: "እውነተኛ መላክ በሰርቨሩ ላይ ጠፍቷል (MKT_LIVE_ENABLED=true ያስፈልጋል)" }); return; }
  if (!c.ok) { sendJson(res, 502, { ok: false, error: c.why }); return; }
  const prev = mktDone.get(`${ch}:${postId}`);
  if (prev) { sendJson(res, 200, { ok: true, duplicate: true, message: "ይህ ልጥፍ ቀድሞ ተልኳል — ደግመን አልላክነውም" }); return; }
  if (!mktRateOk()) { sendJson(res, 429, { ok: false, error: "ብዙ ልጥፎች በአንድ ደቂቃ ተልከዋል — ጥቂት ቆይተው ይሞክሩ" }); return; }
  const r = await mktSend(ch, text, { postId, storeId });
  if (!r.ok) { console.error(`[mkt] publish failed ch=${ch} post=${postId}`); sendJson(res, 502, { ok: false, error: r.error || "መላክ አልተሳካም" }); return; }
  mktDone.set(`${ch}:${postId}`, { at: Date.now() });
  if (mktDone.size > 2000) mktDone.delete(mktDone.keys().next().value);
  console.log(`[mkt] published ch=${ch} post=${postId} store=${storeId}`);
  sendJson(res, 200, { ok: true, dryRun: false, channel: ch, id: r.id || null, message: "ተልኳል" });
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  console.log(`[req] ${req.method} ${urlPath}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  if (req.method === "GET" && (urlPath === "/" || urlPath === "/health")) {
    sendJson(res, 200, {
      ok: true,
      service: "seniya-server",
      appName: "Grage",
      model: GEMINI_MODEL,
      imgbbConfigured: Boolean(IMGBB_API_KEY),
      telegramConfigured: Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID),
      corsEnabled: true,
      endpoints: [
        "POST /",
        "POST /api/ai",
        "POST /api/notify",
        "POST /api/upload",
        "POST /api/register-phone",
        "POST /api/send-otp",
        "POST /api/verify-otp",
        "POST /api/marketing/channels",
        "POST /api/marketing/test",
        "POST /api/marketing/publish",
      ],
    });
    return;
  }

  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "Use POST" });
    return;
  }

  try {
    if (urlPath === "/" || urlPath === "/api/ai") {
      await handleAi(req, res);
      return;
    }
    if (urlPath === "/api/marketing/channels") {
      await handleMktChannels(req, res);
      return;
    }
    if (urlPath === "/api/marketing/test") {
      await handleMktTest(req, res);
      return;
    }
    if (urlPath === "/api/marketing/publish") {
      await handleMktPublish(req, res);
      return;
    }
    if (urlPath === "/api/notify") {
      await handleNotify(req, res);
      return;
    }
    if (urlPath === "/api/upload") {
      await handleUpload(req, res);
      return;
    }
    if (urlPath === "/api/register-phone") {
      await handleRegisterPhone(req, res);
      return;
    }
    if (urlPath === "/api/send-otp") {
      await handleSendOtp(req, res);
      return;
    }
    if (urlPath === "/api/verify-otp") {
      await handleVerifyOtp(req, res);
      return;
    }

    sendJson(res, 404, { ok: false, error: "Endpoint not found" });
  } catch (err) {
    const message = err?.name === "AbortError" ? "Upstream request timed out" : err?.message || "Server error";
    console.error(`[err] ${req.method} ${urlPath} -> ${message}`);
    sendJson(res, 500, { ok: false, error: message });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on http://localhost:${PORT}`);
  pollTelegramUpdatesOnce();
  setInterval(pollTelegramUpdatesOnce, 5000);
});
