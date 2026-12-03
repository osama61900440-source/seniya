import http from "node:http";
import crypto from "node:crypto";

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TELEGRAM_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || "").trim();
const FIREBASE_STORAGE_BUCKET = (process.env.FIREBASE_STORAGE_BUCKET || "").trim();

const OTP_TTL_MS = 3 * 60 * 1000; // 3 minutes

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8",
};

// Registered phone from Grage app: normalizedPhone -> { registeredAt, chatId }
const appRegisteredPhones = new Map();
// Latest phone entered in Grage app (for matching when user shares contact in Telegram)
let latestAppPhone = "";
// Active OTPs: normalizedPhone -> { code, expiresAt, chatId }
const activeOtps = new Map();
let lastUpdateId = 0;

function normalizePhone(phone = "") {
  const digits = String(phone).replace(/\D/g, "");
  if (digits.startsWith("251") && digits.length === 12) {
    return `+${digits}`;
  }
  if (digits.startsWith("0") && digits.length === 10) {
    return `+251${digits.slice(1)}`;
  }
  if (digits.length === 9) {
    return `+251${digits}`;
  }
  return digits ? `+${digits}` : "";
}

function generateOtpCode() {
  return String(crypto.randomInt(100000, 999999));
}

async function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  let size = 0;
  let raw = "";
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new Error("Payload too large");
    }
    raw += chunk;
  }
  return raw ? JSON.parse(raw) : {};
}

async function telegramApi(method, payload) {
  if (!TELEGRAM_BOT_TOKEN) {
    return { ok: false, error: "TELEGRAM_BOT_TOKEN is not set" };
  }
  const url = `https://api.telegram.org/bot${encodeURIComponent(TELEGRAM_BOT_TOKEN)}/${method}`;
  const res = await fetch(url, {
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
    "👇 ከታች በስልክዎ ግርጌ ያለውን ሰማያዊ ቁልፍ ይንኩ፡-\n" +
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
    if (lastUpdateId > 0) {
      params.set("offset", String(lastUpdateId));
    }

    const url = `https://api.telegram.org/bot${encodeURIComponent(
      TELEGRAM_BOT_TOKEN
    )}/getUpdates?${params.toString()}`;
    const res = await fetch(url);
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok && Array.isArray(data.result)) {
      for (const update of data.result) {
        await processTelegramUpdate(update);
      }
    }
  } catch {
    // Ignore transient network errors
  }
}

async function handleRegisterPhone(req, res) {
  const { phone = "", appPhone = "" } = await readJsonBody(req);
  const rawPhone = phone || appPhone;
  const normalized = normalizePhone(rawPhone);

  if (!normalized) {
    res.writeHead(400, corsHeaders);
    res.end(
      JSON.stringify({
        ok: false,
        error: "እባክዎን በአፑ ላይ ትክክለኛ ስልክ ቁጥርዎን ያስገቡ፤ ይህ ስህተት ነው።",
      })
    );
    return;
  }

  latestAppPhone = normalized;
  appRegisteredPhones.set(normalized, { registeredAt: Date.now(), chatId: "" });

  res.writeHead(200, corsHeaders);
  res.end(
    JSON.stringify({
      ok: true,
      phone: normalized,
      message: "ስልክ ቁጥሩ በGrage ተመዝግቧል። አሁን በTelegram ቦቱ /start ብለው ስልክ ቁጥርዎን ያጋሩ።",
    })
  );
}

async function handleVerifyOtp(req, res) {
  const { phone = "", appPhone = "", otp = "", code = "" } = await readJsonBody(req);
  const normalized = normalizePhone(phone || appPhone);
  const inputOtp = String(otp || code || "").trim();

  const record = activeOtps.get(normalized);
  if (!record || Date.now() > record.expiresAt) {
    activeOtps.delete(normalized);
    res.writeHead(400, corsHeaders);
    res.end(
      JSON.stringify({
        ok: false,
        error: "የይለፍ ቃሉ ጊዜው አልፎበታል (ከ3 ደቂቃ በላይ ሆኗል) ወይም አልተገኘም። እንደገና ይሞክሩ።",
      })
    );
    return;
  }

  if (record.code !== inputOtp) {
    res.writeHead(400, corsHeaders);
    res.end(
      JSON.stringify({
        ok: false,
        error: "የገቡት የይለፍ ቃል (OTP) ትክክል አይደለም።",
      })
    );
    return;
  }

  activeOtps.delete(normalized);
  res.writeHead(200, corsHeaders);
  res.end(
    JSON.stringify({
      ok: true,
      verified: true,
      phone: normalized,
      message: "በተሳካ ሁኔታ ተረጋግጧል።",
    })
  );
}

async function handleSendOtp(req, res) {
  await pollTelegramUpdatesOnce();

  const { appPhone = "", sharedPhone = "" } = await readJsonBody(req);
  const normalizedApp = normalizePhone(appPhone || latestAppPhone);
  const normalizedShared = normalizePhone(sharedPhone);

  if (!normalizedApp || !normalizedShared || normalizedApp !== normalizedShared) {
    res.writeHead(400, corsHeaders);
    res.end(
      JSON.stringify({
        ok: false,
        matched: false,
        error: "እባክዎን በአፑ ላይ ትክክለኛ ስልክ ቁጥርዎን ያስገቡ፤ ይህ ስህተት ነው።",
      })
    );
    return;
  }

  const entry = appRegisteredPhones.get(normalizedApp);
  const targetChatId = entry?.chatId || TELEGRAM_CHAT_ID;
  if (!targetChatId) {
    res.writeHead(400, corsHeaders);
    res.end(
      JSON.stringify({
        ok: false,
        matched: false,
        error: "እባክዎን በአፑ ላይ ትክክለኛ ስልክ ቁጥርዎን ያስገቡ፤ ይህ ስህተት ነው።",
      })
    );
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
    res.writeHead(500, corsHeaders);
    res.end(
      JSON.stringify({
        ok: false,
        matched: true,
        error: `የTelegram መልዕክት መላክ አልተቻለም: ${tgRes.error}`,
      })
    );
    return;
  }

  res.writeHead(200, corsHeaders);
  res.end(
    JSON.stringify({
      ok: true,
      matched: true,
      phone: normalizedApp,
      otp: otpCode,
      expiresInSeconds: 180,
      message: "የይለፍ ቃል (OTP) ለ3 ደቂቃ የሚቆይ ወደ Telegram ተልኳል።",
    })
  );
}

async function handleAi(req, res) {
  if (!GEMINI_API_KEY) {
    res.writeHead(500, corsHeaders);
    res.end(JSON.stringify({ ok: false, error: "GEMINI_API_KEY is not set" }));
    return;
  }

  const { message } = await readJsonBody(req);
  if (!message || !String(message).trim()) {
    res.writeHead(400, corsHeaders);
    res.end(JSON.stringify({ ok: false, error: "Missing message" }));
    return;
  }

  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(
    GEMINI_API_KEY
  )}`;
  const apiRes = await fetch(geminiUrl, {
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

  res.writeHead(apiRes.ok ? 200 : 500, corsHeaders);
  res.end(JSON.stringify({ ok: apiRes.ok, reply }));
}

async function handleNotify(req, res) {
  const { title = "ማሳወቂያ", body = "", target = "all", meta = {} } = await readJsonBody(req);
  if (!body && !title) {
    res.writeHead(400, corsHeaders);
    res.end(JSON.stringify({ ok: false, error: "Missing notification content" }));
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
  let telegramStatus = {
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

  res.writeHead(200, corsHeaders);
  res.end(
    JSON.stringify({
      ok: true,
      deliveredVia,
      telegram: telegramStatus,
      notification,
    })
  );
}

async function handleUpload(req, res) {
  const { fileName = "photo.jpg", mimeType = "image/jpeg", base64 = "" } = await readJsonBody(req);
  if (!base64 || typeof base64 !== "string") {
    res.writeHead(400, corsHeaders);
    res.end(JSON.stringify({ ok: false, error: "Missing base64 image data" }));
    return;
  }

  const cleanBase64 = base64.includes(",") ? base64.split(",")[1] : base64;
  const buffer = Buffer.from(cleanBase64, "base64");
  if (!buffer.length) {
    res.writeHead(400, corsHeaders);
    res.end(JSON.stringify({ ok: false, error: "Invalid image data" }));
    return;
  }

  const safeName = String(fileName).replace(/[^a-zA-Z0-9._-]/g, "_");
  const storagePath = `seniya-pos7/${Date.now()}-${safeName}`;

  if (FIREBASE_STORAGE_BUCKET) {
    const downloadToken = crypto.randomUUID();
    const uploadUrl = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(
      FIREBASE_STORAGE_BUCKET
    )}/o?uploadType=media&name=${encodeURIComponent(storagePath)}`;

    const fbRes = await fetch(uploadUrl, {
      method: "POST",
      headers: {
        "Content-Type": mimeType,
        "X-Goog-Upload-Metadata": JSON.stringify({
          contentType: mimeType,
          metadata: { firebaseStorageDownloadTokens: downloadToken },
        }),
      },
      body: buffer,
    });

    const fbData = await fbRes.json().catch(() => ({}));
    if (!fbRes.ok) {
      res.writeHead(500, corsHeaders);
      res.end(
        JSON.stringify({
          ok: false,
          error: fbData?.error?.message || "Firebase Storage upload failed",
        })
      );
      return;
    }

    const token = fbData?.downloadTokens || downloadToken;
    const publicUrl = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(
      FIREBASE_STORAGE_BUCKET
    )}/o/${encodeURIComponent(storagePath)}?alt=media&token=${encodeURIComponent(token)}`;

    res.writeHead(200, corsHeaders);
    res.end(
      JSON.stringify({
        ok: true,
        storage: "firebase-storage",
        fileName: safeName,
        path: storagePath,
        mimeType,
        sizeBytes: buffer.length,
        url: publicUrl,
        uploadedAt: new Date().toISOString(),
      })
    );
    return;
  }

  const dataUrl = `data:${mimeType};base64,${cleanBase64}`;
  res.writeHead(200, corsHeaders);
  res.end(
    JSON.stringify({
      ok: true,
      storage: "inline-data-url",
      fileName: safeName,
      mimeType,
      sizeBytes: buffer.length,
      url: dataUrl,
      uploadedAt: new Date().toISOString(),
    })
  );
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  const urlPath = (req.url || "/").split("?")[0];

  if (req.method === "GET" && (urlPath === "/" || urlPath === "/health")) {
    res.writeHead(200, corsHeaders);
    res.end(
      JSON.stringify({
        ok: true,
        service: "seniya-server",
        appName: "Grage",
        storageConfigured: Boolean(FIREBASE_STORAGE_BUCKET),
        telegramConfigured: Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID),
        endpoints: [
          "POST /",
          "POST /api/ai",
          "POST /api/notify",
          "POST /api/upload",
          "POST /api/register-phone",
          "POST /api/send-otp",
          "POST /api/verify-otp",
        ],
      })
    );
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, corsHeaders);
    res.end(JSON.stringify({ ok: false, error: "Use POST" }));
    return;
  }

  try {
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

    res.writeHead(404, corsHeaders);
    res.end(JSON.stringify({ ok: false, error: "Endpoint not found" }));
  } catch (err) {
    res.writeHead(500, corsHeaders);
    res.end(JSON.stringify({ ok: false, error: err.message || "Server error" }));
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on http://localhost:${PORT}`);
  pollTelegramUpdatesOnce();
});
