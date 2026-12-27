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

/* ===================== ብልሁ ረዳት — MULTI-TENANT MARKETING AGENT (Telegram per user) =====================
   • Each user brings their OWN Telegram bot. The bot token is AES-256-GCM encrypted (TOKEN_ENC_SECRET) and kept only in
     Firestore `user_telegram_configs/{userId}` (iv:tag:cipher). It is never sent to the AI, never logged, never returned.
   • All agent Firestore access is server-side (service account). Clients can never read/write these collections (see rules file).
   • Draft state machine (HITL): pending -> approved -> publishing -> published | failed ; rejected. Every transition is a Firestore transaction.
   • No third-party automation hook: nothing is dispatched anywhere except the user's own Telegram bot. */
const TOKEN_ENC_SECRET = (process.env.TOKEN_ENC_SECRET || "").trim();
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
const FIREBASE_SA_RAW = (process.env.FIREBASE_SERVICE_ACCOUNT || "").trim();
const GEMINI_IMAGE_MODEL = (process.env.GEMINI_IMAGE_MODEL || "").trim();
const TG_BASE = (process.env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/+$/, "");
const FS_BASE = (process.env.FIRESTORE_BASE || "https://firestore.googleapis.com/v1").replace(/\/+$/, "");
const GOOGLE_TOKEN_URL = process.env.GOOGLE_TOKEN_URL || "https://oauth2.googleapis.com/token";
const GEMINI_BASE = (process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
const IMGBB_BASE = (process.env.IMGBB_BASE || "https://api.imgbb.com").replace(/\/+$/, "");
const CANON_STORE = "store_251989806725";
const RETIRED_STORE = "store_251977214748";
let FIREBASE_SA = null;
try {
  if (FIREBASE_SA_RAW) FIREBASE_SA = JSON.parse(FIREBASE_SA_RAW.startsWith("{") ? FIREBASE_SA_RAW : Buffer.from(FIREBASE_SA_RAW, "base64").toString("utf8"));
} catch { FIREBASE_SA = null; }
const FIREBASE_PROJECT = (process.env.FIREBASE_PROJECT_ID || FIREBASE_SA?.project_id || "seniy-624d6").trim();

/* ---------- log redaction: secrets can never reach logs ---------- */
function redact(v) {
  return String(v ?? "")
    .replace(/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, "[bot-token]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, "$1[redacted]")
    .replace(/([?&](?:key|access_token|token)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/[a-f0-9]{32,}/gi, "[hex]");
}
function alog(...a) { console.log("[agent]", ...a.map(redact)); }
function aerr(...a) { console.error("[agent]", ...a.map(redact)); }
const TOKEN_RE = /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/;
function scrubText(t, max = 2000) { return String(t ?? "").replace(new RegExp(TOKEN_RE.source, "g"), "[ቁልፍ ተወግዷል]").slice(0, max); }
/* secret routing: credentials are split off the request BEFORE anything is assembled into a prompt */
function splitSecrets(body) {
  const { botToken, clientKey, ...clean } = body || {};
  return { secrets: { botToken: String(botToken || "").trim(), clientKey: String(clientKey || "").trim() }, clean };
}

/* ---------- AES-256-GCM  (iv:tag:cipher, hex) ---------- */
function encKey() { return crypto.createHash("sha256").update(TOKEN_ENC_SECRET).digest(); }
function encryptToken(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", encKey(), iv);
  const ct = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return `${iv.toString("hex")}:${c.getAuthTag().toString("hex")}:${ct.toString("hex")}`;
}
function decryptToken(blob) {
  const [iv, tag, ct] = String(blob || "").split(":");
  if (!iv || !tag || !ct) throw new Error("bad token blob");
  const d = crypto.createDecipheriv("aes-256-gcm", encKey(), Buffer.from(iv, "hex"));
  d.setAuthTag(Buffer.from(tag, "hex"));
  return Buffer.concat([d.update(Buffer.from(ct, "hex")), d.final()]).toString("utf8");
}
const hmac = (s, n = 32) => crypto.createHmac("sha256", encKey()).update(String(s)).digest("hex").slice(0, n);
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/* ---------- Firestore REST (service account) ---------- */
let fsTok = { v: "", exp: 0 };
async function fsAccessToken() {
  if (fsTok.v && Date.now() < fsTok.exp - 60000) return fsTok.v;
  if (!FIREBASE_SA?.private_key || !FIREBASE_SA?.client_email) throw new Error("FIREBASE_SERVICE_ACCOUNT is not set");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "RS256", typ: "JWT" });
  const claim = b64({ iss: FIREBASE_SA.client_email, scope: "https://www.googleapis.com/auth/datastore", aud: GOOGLE_TOKEN_URL, iat: now, exp: now + 3600 });
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${claim}`), FIREBASE_SA.private_key).toString("base64url");
  const r = await fetchWithTimeout(GOOGLE_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claim}.${sig}` }) }, 15000);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`firestore auth failed (${r.status})`);
  fsTok = { v: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return fsTok.v;
}
function fsEnc(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(fsEnc) } };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === "object") return { mapValue: { fields: Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, fsEnc(x)])) } };
  return { stringValue: String(v) };
}
function fsDec(v) {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return Date.parse(v.timestampValue) || 0;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fsDec);
  if ("mapValue" in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, fsDec(x)]));
  return null;
}
const fsFields = (o) => Object.fromEntries(Object.entries(o).filter(([, x]) => x !== undefined).map(([k, x]) => [k, fsEnc(x)]));
const fsObj = (d) => (d && d.fields ? Object.fromEntries(Object.entries(d.fields).map(([k, x]) => [k, fsDec(x)])) : {});
const fsRoot = () => `projects/${FIREBASE_PROJECT}/databases/(default)/documents`;
/* the retired store id can NEVER appear in a path we write */
function fsGuard(path) {
  if (String(path).toLowerCase().includes(RETIRED_STORE)) throw new Error("blocked: retired store id");
  return path;
}
async function fsCall(method, url, body) {
  const t = await fsAccessToken();
  const r = await fetchWithTimeout(url, { method, headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }, 20000);
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ok: r.ok, j };
}
async function fsGet(path) {
  const r = await fsCall("GET", `${FS_BASE}/${fsRoot()}/${path}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`firestore get ${r.status}`);
  return fsObj(r.j);
}
async function fsSet(path, obj) {
  fsGuard(path);
  const r = await fsCall("PATCH", `${FS_BASE}/${fsRoot()}/${path}`, { fields: fsFields(obj) });
  if (!r.ok) throw new Error(`firestore set ${r.status}`);
}
async function fsCreate(path, obj) {
  fsGuard(path);
  const r = await fsCall("PATCH", `${FS_BASE}/${fsRoot()}/${path}?currentDocument.exists=false`, { fields: fsFields(obj) });
  if (r.status === 409 || r.status === 400 && /already exists/i.test(JSON.stringify(r.j))) return false;
  if (!r.ok) throw new Error(`firestore create ${r.status}`);
  return true;
}
async function fsDelete(path) {
  fsGuard(path);
  const r = await fsCall("DELETE", `${FS_BASE}/${fsRoot()}/${path}`);
  if (!r.ok && r.status !== 404) throw new Error(`firestore delete ${r.status}`);
}
/* simple "field == value" query over a collection (optionally under a parent doc) */
async function fsQuery(collectionId, filters, limit = 100, parentPath = "") {
  const where = !filters.length ? undefined : filters.length === 1 ? { fieldFilter: { field: { fieldPath: filters[0][0] }, op: "EQUAL", value: fsEnc(filters[0][1]) } }
    : { compositeFilter: { op: "AND", filters: filters.map(([f, v]) => ({ fieldFilter: { field: { fieldPath: f }, op: "EQUAL", value: fsEnc(v) } })) } };
  const url = `${FS_BASE}/${fsRoot()}${parentPath ? "/" + parentPath : ""}:runQuery`;
  const r = await fsCall("POST", url, { structuredQuery: { from: [{ collectionId }], ...(where ? { where } : {}), limit } });
  if (!r.ok) throw new Error(`firestore query ${r.status}`);
  return (Array.isArray(r.j) ? r.j : []).filter((x) => x.document).map((x) => ({ id: String(x.document.name).split("/").pop(), ...fsObj(x.document) }));
}
/* read-modify-write inside a Firestore transaction. fn(cur) returns the new object, or null to abort (returns {aborted:true,cur}) */
async function fsTransact(path, fn) {
  fsGuard(path);
  for (let attempt = 0; attempt < 3; attempt++) {
    const b = await fsCall("POST", `${FS_BASE}/${fsRoot()}:beginTransaction`, { options: { readWrite: {} } });
    if (!b.ok) throw new Error(`firestore txn ${b.status}`);
    const tx = b.j.transaction;
    const g = await fsCall("GET", `${FS_BASE}/${fsRoot()}/${path}?transaction=${encodeURIComponent(tx)}`);
    const cur = g.status === 404 ? null : fsObj(g.j);
    if (g.status !== 404 && !g.ok) throw new Error(`firestore txn get ${g.status}`);
    const next = fn(cur);
    if (!next) {
      await fsCall("POST", `${FS_BASE}/${fsRoot()}:rollback`, { transaction: tx });
      return { aborted: true, cur };
    }
    const c = await fsCall("POST", `${FS_BASE}/${fsRoot()}:commit`, { transaction: tx, writes: [{ update: { name: `${fsRoot()}/${path}`, fields: fsFields(next) } }] });
    if (c.ok) return { aborted: false, cur: next };
    if (c.status !== 409 && c.status !== 10 && c.j?.error?.status !== "ABORTED") throw new Error(`firestore commit ${c.status}`);
  }
  throw new Error("firestore txn contention");
}

/* ---------- Telegram (per-user token) ---------- */
async function tg(token, method, payload) {
  const r = await fetchWithTimeout(`${TG_BASE}/bot${token}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload || {}) }, 20000);
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.ok) return { ok: false, error: redact(d.description || `Telegram error (${r.status})`), code: r.status };
  return { ok: true, result: d.result };
}

/* ---------- rate limiting ---------- */
const rlMap = new Map();
function rateOk(key, limit, windowMs = 60000) {
  const now = Date.now();
  const a = (rlMap.get(key) || []).filter((t) => now - t < windowMs);
  if (a.length >= limit) { rlMap.set(key, a); return false; }
  a.push(now); rlMap.set(key, a);
  if (rlMap.size > 5000) rlMap.delete(rlMap.keys().next().value);
  return true;
}

/* ---------- tenant identity ---------- */
const USER_RE = /^u[0-9a-z]{6,30}$/;
const cfgPath = (userId) => `user_telegram_configs/${userId}`;
function canonStore(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s || s === RETIRED_STORE) return CANON_STORE; /* the retired id is never used, never written */
  return /^store_[0-9a-z]{3,40}$/.test(s) ? s : CANON_STORE;
}
/* a phone-derived store id (store_251 + 9 digits) can only be used by the user whose id is u + the same 9 digits */
function storeBelongs(userId, storeId) {
  const m = /^store_251(\d{9})$/.exec(storeId);
  return m ? userId === `u${m[1]}` : true;
}
class HttpErr extends Error { constructor(status, msg) { super(msg); this.status = status; } }
async function authUser(body) {
  const { secrets, clean } = splitSecrets(body);
  const userId = String(clean.userId || "").trim();
  if (!USER_RE.test(userId)) throw new HttpErr(400, "የተጠቃሚ መለያ ትክክል አይደለም");
  if (!TOKEN_ENC_SECRET || !FIREBASE_SA) throw new HttpErr(503, "ሰርቨሩ ገና አልተዘጋጀም (TOKEN_ENC_SECRET / FIREBASE_SERVICE_ACCOUNT)");
  const cfg = await fsGet(cfgPath(userId));
  if (!cfg) throw new HttpErr(404, "ቴሌግራም ገና አልተገናኘም — መጀመሪያ በ«ቅንብሮች» ያገናኙ");
  if (!secrets.clientKey || !safeEq(sha256(secrets.clientKey), cfg.keyHash || "")) throw new HttpErr(401, "ፈቃድ የለም — ይህ መሣሪያ ከዚህ መለያ ጋር አልተገናኘም");
  return { userId, cfg, clean, secrets };
}

/* ---------- Gemini ---------- */
async function geminiJson(prompt) {
  if (!GEMINI_API_KEY) throw new HttpErr(503, "GEMINI_API_KEY አልተዘጋጀም");
  const url = `${GEMINI_BASE}/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;
  const r = await fetchWithTimeout(url, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY }, body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json" } }) }, 40000);
  const d = await r.json().catch(() => ({}));
  const t = d?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!r.ok || !t) throw new HttpErr(502, "ረዳቱ ምላሽ መስጠት አልቻለም — እንደገና ይሞክሩ");
  try { return JSON.parse(t); } catch {
    const m = /\{[\s\S]*\}/.exec(t);
    if (m) { try { return JSON.parse(m[0]); } catch { /* fallthrough */ } }
    throw new HttpErr(502, "የረዳቱ ምላሽ ሊነበብ አልቻለም — እንደገና ይሞክሩ");
  }
}
async function geminiImage(prompt) {
  if (!GEMINI_IMAGE_MODEL || !GEMINI_API_KEY) return null;
  try {
    const r = await fetchWithTimeout(`${GEMINI_BASE}/v1beta/models/${encodeURIComponent(GEMINI_IMAGE_MODEL)}:generateContent`, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY }, body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ["IMAGE", "TEXT"] } }) }, 45000);
    const d = await r.json().catch(() => ({}));
    const p = (d?.candidates?.[0]?.content?.parts || []).find((x) => x.inlineData?.data || x.inline_data?.data);
    return p ? (p.inlineData?.data || p.inline_data?.data) : null;
  } catch { return null; }
}
/* uploads to ImgBB and returns ONLY the URL (base64 never goes to Firestore) */
async function imgbbUrl(b64) {
  if (!IMGBB_API_KEY || !b64) return "";
  try {
    const form = new URLSearchParams(); form.append("key", IMGBB_API_KEY); form.append("image", b64);
    const r = await fetchWithTimeout(`${IMGBB_BASE}/1/upload`, { method: "POST", body: form }, 30000);
    const d = await r.json().catch(() => ({}));
    return r.ok && d?.success ? String(d.data?.display_url || d.data?.url || "") : "";
  } catch { return ""; }
}

/* ---------- drafts ---------- */
const draftPath = (id) => `telegram_drafts/${id}`;
const newId = (p) => p + crypto.randomBytes(9).toString("base64url");
const cbSig = (draftId) => hmac(`cb:${draftId}`, 8);
function approvalKeyboard(draftId) {
  const s = cbSig(draftId);
  return { inline_keyboard: [[{ text: "✅ ፍቀድ", callback_data: `a:${draftId}:${s}` }, { text: "❌ ተወው", callback_data: `r:${draftId}:${s}` }]] };
}
async function sendApproval(token, cfg, d) {
  const head = `📝 ረቂቅ${d.title ? ` — ${d.title}` : ""}\n\n`;
  const body = (head + d.text).slice(0, 3800) + "\n\n(ፍቀድ ካሉ ወደ ቻናሉ ይለጠፋል)";
  if (d.imageUrl) {
    const r = await tg(token, "sendPhoto", { chat_id: cfg.adminChatId, photo: d.imageUrl, caption: body.slice(0, 1000), reply_markup: approvalKeyboard(d.id) });
    if (r.ok) return r;
  }
  return tg(token, "sendMessage", { chat_id: cfg.adminChatId, text: body, reply_markup: approvalKeyboard(d.id) });
}
async function publishDraft(token, cfg, d) {
  const cap = d.text.length <= 1000 ? d.text : null;
  if (d.videoFileId) {
    const r = await tg(token, "sendVideo", { chat_id: cfg.channelId, video: d.videoFileId, ...(cap ? { caption: cap } : {}) });
    if (r.ok && !cap) await tg(token, "sendMessage", { chat_id: cfg.channelId, text: d.text.slice(0, 4000) });
    return r;
  }
  if (d.imageUrl) {
    const r = await tg(token, "sendPhoto", { chat_id: cfg.channelId, photo: d.imageUrl, ...(cap ? { caption: cap } : {}) });
    if (r.ok) { if (!cap) await tg(token, "sendMessage", { chat_id: cfg.channelId, text: d.text.slice(0, 4000) }); return r; }
  }
  return tg(token, "sendMessage", { chat_id: cfg.channelId, text: d.text.slice(0, 4000) });
}
/* the whole decision: idempotent, transactional, publishes only when approved */
async function decideDraft(userId, cfg, draftId, decision) {
  const t = await fsTransact(draftPath(draftId), (cur) => {
    if (!cur || cur.userId !== userId) return null;
    if (cur.status !== "pending") return null; /* already decided -> no double action */
    return { ...cur, status: decision === "approve" ? "approved" : "rejected", decidedAt: Date.now() };
  });
  if (t.aborted) {
    const c = t.cur;
    if (!c || c.userId !== userId) return { ok: false, code: 404, msg: "ረቂቁ አልተገኘም" };
    return { ok: true, already: !0, status: c.status, msg: c.status === "published" ? "ቀድሞ ተለጥፏል" : c.status === "rejected" ? "ቀድሞ ተትቷል" : "ቀድሞ ተወስኗል" };
  }
  const stats = { ...(cfg.stats || {}) };
  stats[decision === "approve" ? "approved" : "rejected"] = (Number(stats[decision === "approve" ? "approved" : "rejected"]) || 0) + 1;
  await fsSet(cfgPath(userId), { ...cfg, stats, updatedAt: Date.now() }).catch(() => {});
  if (decision !== "approve") return { ok: true, status: "rejected", msg: "ተትቷል" };
  /* approved -> publishing (lock) -> published | failed */
  const lock = await fsTransact(draftPath(draftId), (cur) => (cur && cur.userId === userId && (cur.status === "approved" || cur.status === "failed") ? { ...cur, status: "publishing", publishStartedAt: Date.now() } : null));
  if (lock.aborted) return { ok: true, already: !0, status: lock.cur?.status || "approved", msg: "በሂደት ላይ ነው" };
  const draft = lock.cur;
  let token;
  try { token = decryptToken(cfg.tokenEnc); } catch { await fsSet(draftPath(draftId), { ...draft, status: "failed", error: "token" }); return { ok: false, code: 500, msg: "የቦት ቁልፍ ሊነበብ አልቻለም — እንደገና ያገናኙ" }; }
  const pr = await publishDraft(token, cfg, draft);
  if (!pr.ok) {
    await fsSet(draftPath(draftId), { ...draft, status: "failed", error: String(pr.error).slice(0, 200), failedAt: Date.now() });
    return { ok: false, code: 502, status: "failed", msg: `መለጠፍ አልተቻለም — ${pr.error}` };
  }
  await fsSet(draftPath(draftId), { ...draft, status: "published", messageId: pr.result?.message_id || null, publishedAt: Date.now() });
  const st2 = { ...stats, published: (Number(stats.published) || 0) + 1 };
  await fsSet(cfgPath(userId), { ...cfg, stats: st2, updatedAt: Date.now() }).catch(() => {});
  return { ok: true, status: "published", msg: "ተለጥፏል ✅" };
}

/* ---------- handlers ---------- */
const CHANNEL_RE = /^(-?\d{5,20}|@[A-Za-z0-9_]{5,32})$/;
const BOTTOK_RE = /^\d{6,12}:[A-Za-z0-9_-]{30,}$/;
async function agConnect(req, res) {
  const raw = await readJsonBody(req, 200000);
  const { secrets, clean } = splitSecrets(raw);
  const userId = String(clean.userId || "").trim();
  if (!USER_RE.test(userId)) throw new HttpErr(400, "የተጠቃሚ መለያ ትክክል አይደለም");
  if (!TOKEN_ENC_SECRET || !FIREBASE_SA || !PUBLIC_BASE_URL) throw new HttpErr(503, "ሰርቨሩ ገና አልተዘጋጀም (TOKEN_ENC_SECRET / FIREBASE_SERVICE_ACCOUNT / PUBLIC_BASE_URL)");
  if (!rateOk(`conn:${userId}`, 5)) throw new HttpErr(429, "ብዙ ጥያቄ ተልኳል — ጥቂት ቆይተው ይሞክሩ");
  const channelId = String(clean.channelId || "").trim(), adminChatId = String(clean.adminChatId || "").trim();
  if (!BOTTOK_RE.test(secrets.botToken)) throw new HttpErr(400, "የቦት ቁልፍ (token) ትክክል አይመስልም — ከ @BotFather የተሰጠውን ሙሉ ያስገቡ");
  if (!CHANNEL_RE.test(channelId)) throw new HttpErr(400, "የቻናል መለያ ትክክል አይደለም (ምሳሌ @mychannel ወይም -100…)");
  if (!/^-?\d{4,20}$/.test(adminChatId)) throw new HttpErr(400, "የአድሚን ቻት ቁጥር ትክክል አይደለም (ቁጥር ብቻ)");
  const prev = await fsGet(cfgPath(userId));
  if (prev && !(secrets.clientKey && safeEq(sha256(secrets.clientKey), prev.keyHash || ""))) throw new HttpErr(401, "ይህ መለያ ቀድሞ ተገናኝቷል — ፈቃድ የለም");
  const me = await tg(secrets.botToken, "getMe", {});
  if (!me.ok) throw new HttpErr(400, `ቦቱ አልተረጋገጠም — ${me.error}`);
  const ping = await tg(secrets.botToken, "sendMessage", { chat_id: adminChatId, text: "✅ ብልሁ ረዳት ተገናኝቷል። ረቂቆች ሲዘጋጁ ማጽደቂያ እዚህ ይመጣል።" });
  if (!ping.ok) throw new HttpErr(400, `ወደ አድሚን ቻቱ መላክ አልተቻለም — መጀመሪያ ቦቱን ከፍተው /start ይበሉ። (${ping.error})`);
  const hook = await tg(secrets.botToken, "setWebhook", { url: `${PUBLIC_BASE_URL}/api/user/telegram/webhook/${userId}`, secret_token: hmac(`wh:${userId}`, 40), allowed_updates: ["message", "callback_query"], drop_pending_updates: true });
  if (!hook.ok) throw new HttpErr(502, `webhook መመዝገብ አልተቻለም — ${hook.error}`);
  const issuedKey = prev ? "" : crypto.randomBytes(24).toString("hex");
  const keyHash = prev ? prev.keyHash : sha256(issuedKey);
  await fsSet(cfgPath(userId), { userId, tokenEnc: encryptToken(secrets.botToken), channelId, adminChatId, botUsername: me.result?.username || "", keyHash, webhook: true, stats: prev?.stats || { approved: 0, rejected: 0, published: 0 }, createdAt: prev?.createdAt || Date.now(), updatedAt: Date.now() });
  alog("connected", userId);
  sendJson(res, 200, { ok: true, botUsername: me.result?.username || "", ...(issuedKey ? { clientKey: issuedKey } : {}), message: "ተገናኝቷል" });
}
async function agStatus(req, res) {
  const { userId, cfg } = await authUser(await readJsonBody(req, 100000));
  let webhookOk = false;
  try { const wi = await tg(decryptToken(cfg.tokenEnc), "getWebhookInfo", {}); webhookOk = !!(wi.ok && String(wi.result?.url || "").endsWith(`/api/user/telegram/webhook/${userId}`)); } catch { /* ignore */ }
  sendJson(res, 200, { ok: true, connected: true, botUsername: cfg.botUsername, channelId: cfg.channelId, adminChatId: cfg.adminChatId, webhookOk, stats: cfg.stats || {} });
}
async function agDisconnect(req, res) {
  const { userId, cfg } = await authUser(await readJsonBody(req, 100000));
  try { await tg(decryptToken(cfg.tokenEnc), "deleteWebhook", { drop_pending_updates: true }); } catch { /* token may already be revoked */ }
  const pend = await fsQuery("telegram_drafts", [["userId", userId], ["status", "pending"]], 100).catch(() => []);
  for (const d of pend) await fsSet(draftPath(d.id), { ...d, id: undefined, status: "cancelled", cancelledAt: Date.now() }).catch(() => {});
  await fsDelete(cfgPath(userId));
  alog("disconnected", userId);
  sendJson(res, 200, { ok: true, message: "ተቋርጧል — የቦት ቁልፉ ከሰርቨሩ ተሰርዟል። ለደህንነት በ @BotFather /revoke ያድርጉ።" });
}
/* Telegram -> us. Verified by Telegram's secret_token header AND by the admin chat id AND by a per-draft signature. */
async function agWebhook(req, res, userId) {
  const upd = await readJsonBody(req, 1000000);
  if (!USER_RE.test(userId)) { sendJson(res, 404, { ok: false }); return; }
  const hdr = String(req.headers["x-telegram-bot-api-secret-token"] || "");
  if (!safeEq(hdr, hmac(`wh:${userId}`, 40))) { sendJson(res, 401, { ok: false }); return; }
  const cfg = await fsGet(cfgPath(userId));
  if (!cfg) { sendJson(res, 200, { ok: true }); return; }
  let token; try { token = decryptToken(cfg.tokenEnc); } catch { sendJson(res, 200, { ok: true }); return; }
  try {
    const cq = upd.callback_query;
    if (cq) {
      const fromChat = String(cq.message?.chat?.id ?? cq.from?.id ?? "");
      const [act, draftId, sig] = String(cq.data || "").split(":");
      if (fromChat !== String(cfg.adminChatId) && String(cq.from?.id) !== String(cfg.adminChatId)) { await tg(token, "answerCallbackQuery", { callback_query_id: cq.id, text: "ፈቃድ የለም" }); sendJson(res, 200, { ok: true }); return; }
      if (!draftId || !sig || !safeEq(sig, cbSig(draftId)) || (act !== "a" && act !== "r")) { await tg(token, "answerCallbackQuery", { callback_query_id: cq.id, text: "ልክ ያልሆነ ጥያቄ" }); sendJson(res, 200, { ok: true }); return; }
      if (!rateOk(`cb:${userId}`, 30)) { await tg(token, "answerCallbackQuery", { callback_query_id: cq.id, text: "ጥቂት ቆይተው ይሞክሩ" }); sendJson(res, 200, { ok: true }); return; }
      const out = await decideDraft(userId, cfg, draftId, act === "a" ? "approve" : "reject");
      await tg(token, "answerCallbackQuery", { callback_query_id: cq.id, text: out.msg || "ተሰርቷል" });
      if (cq.message?.message_id) await tg(token, "editMessageReplyMarkup", { chat_id: cq.message.chat.id, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [[{ text: out.ok ? (out.status === "published" ? "✅ ተለጥፏል" : out.status === "rejected" ? "❌ ተትቷል" : "ℹ️ " + (out.msg || "")) : "⚠️ " + (out.msg || "አልተሳካም"), callback_data: "noop" }]] } });
    } else if (upd.message) {
      const m = upd.message;
      if (String(m.chat?.id) === String(cfg.adminChatId)) {
        const vid = m.video?.file_id || m.video_note?.file_id || (m.document?.mime_type?.startsWith("video/") ? m.document.file_id : "");
        if (vid) {
          const mine = (await fsQuery("telegram_drafts", [["userId", userId]], 50)).filter((d) => d.status === "pending" || d.status === "approved").sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
          if (mine[0]) { await fsSet(draftPath(mine[0].id), { ...mine[0], id: undefined, videoFileId: vid, updatedAt: Date.now() }); await tg(token, "sendMessage", { chat_id: cfg.adminChatId, text: `🎬 ቪዲዮው ከረቂቅ «${mine[0].title || mine[0].id}» ጋር ተያይዟል።` }); }
          else await tg(token, "sendMessage", { chat_id: cfg.adminChatId, text: "ቪዲዮ የሚያያዝበት ረቂቅ የለም — መጀመሪያ በአፑ ረቂቅ ያዘጋጁ።" });
        } else if (/^\/start/.test(String(m.text || ""))) {
          await tg(token, "sendMessage", { chat_id: cfg.adminChatId, text: "👋 ሰላም! እኔ የእርስዎ ብልሁ ረዳት ቦት ነኝ። ረቂቆች ሲዘጋጁ እዚህ ይመጣሉ።" });
        }
      }
    }
  } catch (e) { aerr("webhook", userId, e?.message || e); }
  sendJson(res, 200, { ok: true });
}
function sanitizeContext(c) {
  const out = {};
  const str = (v, n) => scrubText(v, n);
  if (c && typeof c === "object") {
    out.store = { name: str(c.store?.name, 80), category: str(c.store?.category, 60), delivery: str(c.store?.delivery, 60), priceRange: str(c.store?.priceRange, 60), target: str(c.store?.target, 100) };
    out.products = (Array.isArray(c.products) ? c.products : []).slice(0, 12).map((p) => ({ name: str(p.name, 60), priceBirr: Number(p.priceBirr) || 0, stock: Number(p.stock) || 0, category: str(p.category, 40) }));
    out.lowStock = (Array.isArray(c.lowStock) ? c.lowStock : []).slice(0, 8).map((p) => ({ name: str(p.name, 60), stock: Number(p.stock) || 0 }));
    out.metrics = { sales30d: Number(c.metrics?.sales30d) || 0, revenue30dBirr: Number(c.metrics?.revenue30dBirr) || 0, postsPublished: Number(c.metrics?.postsPublished) || 0, orders30d: Number(c.metrics?.orders30d) || 0 };
  }
  return out;
}
async function feedbackOf(userId, cfg) {
  const ds = await fsQuery("telegram_drafts", [["userId", userId]], 60).catch(() => []);
  const recent = ds.filter((d) => ["published", "rejected"].includes(d.status)).sort((a, b) => (b.decidedAt || 0) - (a.decidedAt || 0)).slice(0, 8)
    .map((d) => `${d.status === "published" ? "ተፈቅዷል" : "ተትቷል"}: ${scrubText(d.title || d.text, 80)}`);
  return { stats: cfg.stats || {}, recent };
}
async function agChat(req, res) {
  const { userId, cfg, clean } = await authUser(await readJsonBody(req, 400000));
  if (!rateOk(`chat:${userId}`, 12)) throw new HttpErr(429, "ብዙ ጥያቄ ተልኳል — ጥቂት ቆይተው ይሞክሩ");
  const message = scrubText(clean.message, 1500).trim();
  if (!message) throw new HttpErr(400, "መልእክት ባዶ ነው");
  const storeId = canonStore(clean.storeId);
  if (!storeBelongs(userId, storeId)) throw new HttpErr(403, "ይህ መደብር የእርስዎ አይደለም");
  const ctx = sanitizeContext(clean.context);
  const fb = await feedbackOf(userId, cfg);
  /* prompt = sanitized store context + feedback loop. No tokens, no keys, no ids of other tenants. */
  const prompt = `አንተ "ብልሁ ረዳት" ነህ — ለኢትዮጵያ ንግዶች የማህበራዊ ሚዲያ ማርኬቲንግ ረዳት። በአማርኛ መልስ ስጥ።
የመደብር መረጃ (JSON): ${JSON.stringify(ctx)}
ያለፉ ውሳኔዎች (ከነዚህ ተማር፤ የተተዉትን ዘይቤ አትድገም): ${JSON.stringify(fb)}
የባለቤቱ ጥያቄ: ${message}

ህግጋት: ዋጋና ብዛት ከመደብር መረጃው ብቻ ውሰድ — አትፍጠር። ተፎካካሪዎችን አትንቀፍ። ማንኛውንም ቁልፍ/ምስጢር አትጠይቅ።
ለቴሌግራም ቻናል ከ0 እስከ 3 የልጥፍ ረቂቆች ስጥ (ባለቤቱ ረቂቅ ካልጠየቀ ባዶ ዝርዝር)። መልስህን በዚህ JSON ብቻ ስጥ:
{"reply":"አጭር የአማርኛ መልስ","drafts":[{"title":"አጭር ርዕስ","text":"የልጥፍ ጽሑፍ","imagePrompt":"English image description or empty"}]}`;
  const g = await geminiJson(prompt);
  const reply = scrubText(g.reply || "", 1500) || "እሺ።";
  const list = (Array.isArray(g.drafts) ? g.drafts : []).slice(0, 3).filter((d) => d && String(d.text || "").trim());
  const token = (() => { try { return decryptToken(cfg.tokenEnc); } catch { return ""; } })();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    const id = newId("d");
    let imageUrl = "", imageNote = "";
    if (i === 0 && String(d.imagePrompt || "").trim() && GEMINI_IMAGE_MODEL) {
      const b64 = await geminiImage(scrubText(d.imagePrompt, 400));
      imageUrl = b64 ? await imgbbUrl(b64) : "";
      if (!imageUrl) imageNote = "ምስል አልተፈጠረም — ጽሑፍ ብቻ";
    }
    const doc = { userId, storeId, status: "pending", title: scrubText(d.title, 80), text: scrubText(d.text, 3800), imageUrl, imagePrompt: scrubText(d.imagePrompt, 400), createdAt: Date.now() + i };
    await fsCreate(draftPath(id), doc);
    let sent = false;
    if (token) { const r = await sendApproval(token, cfg, { id, ...doc }); sent = !!r.ok; if (!sent) aerr("approval send failed", r.error); }
    out.push({ id, title: doc.title, text: doc.text, imageUrl, status: "pending", imageNote, sentToTelegram: sent });
  }
  sendJson(res, 200, { ok: true, reply, drafts: out });
}
async function agDrafts(req, res) {
  const { userId } = await authUser(await readJsonBody(req, 100000));
  const ds = (await fsQuery("telegram_drafts", [["userId", userId]], 60)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 30)
    .map((d) => ({ id: d.id, title: d.title, text: d.text, imageUrl: d.imageUrl || "", hasVideo: !!d.videoFileId, status: d.status, createdAt: d.createdAt, error: d.error || "" }));
  sendJson(res, 200, { ok: true, drafts: ds });
}
async function agDecide(req, res) {
  const { userId, cfg, clean } = await authUser(await readJsonBody(req, 100000));
  if (!rateOk(`dec:${userId}`, 30)) throw new HttpErr(429, "ጥቂት ቆይተው ይሞክሩ");
  const draftId = String(clean.draftId || "");
  if (!/^d[A-Za-z0-9_-]{6,20}$/.test(draftId)) throw new HttpErr(400, "የረቂቅ መለያ ትክክል አይደለም");
  const decision = clean.decision === "approve" ? "approve" : "reject";
  const r = await decideDraft(userId, cfg, draftId, decision);
  sendJson(res, r.ok ? 200 : (r.code || 400), { ok: r.ok, status: r.status, already: !!r.already, message: r.msg, error: r.ok ? undefined : r.msg });
}
/* ---------- daily legal market insight / SWOT ---------- */
const SRC_TAGS = ["store_firestore", "public_summary", "user_input", "store_profile"];
const addisDate = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
async function agInsightRun(req, res) {
  const { userId, cfg, clean } = await authUser(await readJsonBody(req, 600000));
  if (!rateOk(`ins:${userId}`, 4, 3600000)) throw new HttpErr(429, "በሰዓት ጥቂት ጊዜ ብቻ ይቻላል — ቆይተው ይሞክሩ");
  const storeId = canonStore(clean.storeId);
  if (!storeBelongs(userId, storeId)) throw new HttpErr(403, "ይህ መደብር የእርስዎ አይደለም");
  /* tenant claim: first caller owns an arbitrary store id; phone-derived ids are bound to their phone */
  const ownPath = `stores/${storeId}/insights/__owner`;
  if (!(await fsCreate(ownPath, { userId, claimedAt: Date.now() }))) {
    const o = await fsGet(ownPath);
    if (o && o.userId !== userId) throw new HttpErr(403, "ይህ መደብር የእርስዎ አይደለም");
  }
  const date = addisDate();
  const sources = []; const used = {};
  const profile = (await fsGet(`stores/${storeId}`).catch(() => null)) || {};
  const prof = { category: scrubText(profile.category || profile.businessType, 60), priceRange: scrubText(profile.priceRange, 60), delivery: scrubText(profile.delivery, 60), target: scrubText(profile.targetMarket || profile.target, 100) };
  if (Object.values(prof).some(Boolean)) { sources.push("store_profile"); used.profile = prof; }
  const [sales, products] = await Promise.all([
    fsQuery("sales", [], 60, `stores/${storeId}`).catch(() => []),
    fsQuery("products", [], 40, `stores/${storeId}`).catch(() => []),
  ]);
  if (sales.length || products.length) { sources.push("store_firestore"); used.firestore = { salesCount: sales.length, productCount: products.length, sampleProducts: products.slice(0, 8).map((p) => scrubText(p.name, 50)) }; }
  const cm = sanitizeContext(clean.context);
  if (cm.metrics && (cm.metrics.sales30d || cm.metrics.orders30d || cm.products?.length)) { sources.push("user_input"); used.appMetrics = cm; }
  const pub = (Array.isArray(clean.publicSummaries) ? clean.publicSummaries : []).slice(0, 12).map((x) => ({ title: scrubText(x?.title, 100), count: Number(x?.count) || 0, tag: scrubText(x?.tag, 30), question: scrubText(x?.question, 120) }));
  if (pub.length) { sources.push("public_summary"); used.publicSummaries = pub; }
  const notes = scrubText(clean.notes, 1500).trim();
  if (notes) { if (!sources.includes("user_input")) sources.push("user_input"); used.notes = notes; }
  let doc;
  const enough = used.firestore || used.appMetrics || used.profile || used.notes || used.publicSummaries;
  if (!enough) {
    doc = { insufficientData: true, reason: "በቂ ዳታ የለም — የመደብር መረጃ፣ ሽያጭ ወይም ማስታወሻ ይጨምሩ።", todayDraft: "", fix: "የመደብር መገለጫ (ምድብ፣ ዋጋ ክልል) ይሙሉ እና ጥቂት ሽያጭ ይመዝግቡ።", swot: { strengths: [], weaknesses: [], opportunities: [], threats: [] }, gaps: [] };
  } else {
    const fb = await feedbackOf(userId, cfg);
    const prompt = `አንተ ለኢትዮጵያ አነስተኛ ንግድ የገበያ ትንተና ረዳት ነህ። በአማርኛ ጻፍ። ከታች ያለው ዳታ ብቻ ተጠቀም፤ ያልተሰጠ ቁጥር አትፍጠር። ዳታ በቂ ካልሆነ insufficientData:true አድርግ።
ተፎካካሪዎችን በስም አትንቀፍ ወይም አታጥቃ። ክፍተቶችን በገለልተኛ ቃል ግለጽ ("በገበያው ላይ የሚታይ ክፍተት")። ምንም ምስጢር/ቁልፍ አትጥቀስ።
ዳታ: ${JSON.stringify(used)}
ያለፈ የረቂቅ ውሳኔ: ${JSON.stringify(fb)}
መልስ በዚህ JSON ብቻ:
{"insufficientData":false,"reason":"ለምን (መንስኤ) 2-3 ዓረፍተ ነገር","todayDraft":"የዛሬ የልጥፍ ረቂቅ","fix":"ተግባራዊ እርምጃ 1-3","swot":{"strengths":[],"weaknesses":[],"opportunities":[],"threats":[]},"gaps":["በገበያው ላይ የሚታይ ክፍተት …"]}`;
    const g = await geminiJson(prompt);
    const arr = (a) => (Array.isArray(a) ? a : []).slice(0, 5).map((x) => scrubText(x, 200));
    doc = { insufficientData: !!g.insufficientData, reason: scrubText(g.reason, 700), todayDraft: scrubText(g.todayDraft, 1500), fix: scrubText(g.fix, 700), swot: { strengths: arr(g.swot?.strengths), weaknesses: arr(g.swot?.weaknesses), opportunities: arr(g.swot?.opportunities), threats: arr(g.swot?.threats) }, gaps: arr(g.gaps) };
  }
  doc = { ...doc, userId, storeId, date, sources: sources.filter((s) => SRC_TAGS.includes(s)), createdAt: Date.now() };
  await fsSet(`stores/${storeId}/insights/${date}`, doc);
  let telegram = false;
  if (clean.sendTelegram && !doc.insufficientData) {
    try { const r = await tg(decryptToken(cfg.tokenEnc), "sendMessage", { chat_id: cfg.adminChatId, text: `📊 የዛሬ ግንዛቤ\n\n🔎 ምክንያት: ${doc.reason}\n\n📝 የዛሬ ረቂቅ: ${doc.todayDraft}\n\n✅ እርምጃ: ${doc.fix}`.slice(0, 3900) }); telegram = r.ok; } catch { /* ignore */ }
  }
  sendJson(res, 200, { ok: true, insight: doc, telegram });
}
async function agInsightGet(req, res) {
  const { userId, clean } = await authUser(await readJsonBody(req, 100000));
  const storeId = canonStore(clean.storeId);
  if (!storeBelongs(userId, storeId)) throw new HttpErr(403, "ይህ መደብር የእርስዎ አይደለም");
  const o = await fsGet(`stores/${storeId}/insights/__owner`);
  if (o && o.userId !== userId) throw new HttpErr(403, "ይህ መደብር የእርስዎ አይደለም");
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(clean.date || "")) ? clean.date : addisDate();
  const d = await fsGet(`stores/${storeId}/insights/${date}`);
  sendJson(res, 200, { ok: true, insight: d && d.userId === userId ? d : null, date });
}
async function agentRoute(req, res, urlPath) {
  try {
    const wh = /^\/api\/user\/telegram\/webhook\/([^/]+)$/.exec(urlPath);
    if (wh) { await agWebhook(req, res, decodeURIComponent(wh[1])); return true; }
    const map = { "/api/user/telegram/connect": agConnect, "/api/user/telegram/status": agStatus, "/api/user/telegram/disconnect": agDisconnect, "/api/agent/chat": agChat, "/api/agent/drafts": agDrafts, "/api/agent/draft/decide": agDecide, "/api/agent/insights/run": agInsightRun, "/api/agent/insights/get": agInsightGet };
    const h = map[urlPath];
    if (!h) return false;
    await h(req, res);
    return true;
  } catch (e) {
    if (e instanceof HttpErr) { sendJson(res, e.status, { ok: false, error: e.message }); return true; }
    aerr(urlPath, e?.name === "AbortError" ? "timeout" : e?.message || e);
    sendJson(res, 500, { ok: false, error: "የሰርቨር ስህተት — እንደገና ይሞክሩ" });
    return true;
  }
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
        "POST /api/user/telegram/connect|status|disconnect",
        "POST /api/user/telegram/webhook/:userId",
        "POST /api/agent/chat|drafts|draft/decide|insights/run|insights/get",
      ],
    });
    return;
  }

  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "Use POST" });
    return;
  }

  try {
    if (await agentRoute(req, res, urlPath)) return;
    if (urlPath === "/" || urlPath === "/api/ai") {
      await handleAi(req, res);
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
