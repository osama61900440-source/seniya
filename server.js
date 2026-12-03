import http from "node:http";
import crypto from "node:crypto";

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TELEGRAM_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || "").trim();
const VERIFIED_PHONE = (process.env.VERIFIED_PHONE || "").trim();
const FIREBASE_STORAGE_BUCKET = (process.env.FIREBASE_STORAGE_BUCKET || "").trim();

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8",
};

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

async function sendTelegramText(chatId, text) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) {
    return { ok: false, error: "TELEGRAM_BOT_TOKEN or chatId is missing" };
  }

  const tgUrl = `https://api.telegram.org/bot${encodeURIComponent(TELEGRAM_BOT_TOKEN)}/sendMessage`;
  const tgRes = await fetch(tgUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: String(chatId).trim(),
      text,
    }),
  });

  const tgData = await tgRes.json().catch(() => ({}));
  if (!tgRes.ok || !tgData.ok) {
    return {
      ok: false,
      error: tgData.description || `Telegram API error (${tgRes.status})`,
    };
  }

  return { ok: true, messageId: tgData.result?.message_id || null };
}

async function handleSendOtp(req, res) {
  const { appPhone = "", telegramPhone = "", chatId = "" } = await readJsonBody(req);

  const normalizedAppPhone = normalizePhone(appPhone);
  const expectedTelegramPhone = normalizePhone(telegramPhone || VERIFIED_PHONE);
  const targetChatId = String(chatId || TELEGRAM_CHAT_ID).trim();

  if (!normalizedAppPhone || !expectedTelegramPhone || normalizedAppPhone !== expectedTelegramPhone) {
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
  const message = `🔐 የይለፍ ቃል (OTP): ${otpCode}\nስልክ: ${normalizedAppPhone}\nይህን ኮድ ለማንም አያጋሩ።`;
  const tgResult = await sendTelegramText(targetChatId, message);

  if (!tgResult.ok) {
    res.writeHead(500, corsHeaders);
    res.end(
      JSON.stringify({
        ok: false,
        matched: true,
        error: `የTelegram መልዕክት መላክ አልተቻለም: ${tgResult.error}`,
      })
    );
    return;
  }

  res.writeHead(200, corsHeaders);
  res.end(
    JSON.stringify({
      ok: true,
      matched: true,
      phone: normalizedAppPhone,
      otp: otpCode,
      messageId: tgResult.messageId,
      message: "የይለፍ ቃል ወደ Telegram ተልኳል።",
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
    const tgResult = await sendTelegramText(TELEGRAM_CHAT_ID, text);
    if (tgResult.ok) {
      deliveredVia.push("telegram");
      telegramStatus.sent = true;
      telegramStatus.messageId = tgResult.messageId;
    } else {
      telegramStatus.error = tgResult.error;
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
        storageConfigured: Boolean(FIREBASE_STORAGE_BUCKET),
        telegramConfigured: Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID),
        otpPhoneConfigured: Boolean(VERIFIED_PHONE),
        endpoints: [
          "POST /",
          "POST /api/ai",
          "POST /api/notify",
          "POST /api/upload",
          "POST /api/send-otp",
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
    if (urlPath === "/api/send-otp") {
      await handleSendOtp(req, res);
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
});
