import http from "node:http";
import crypto from "node:crypto";

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
const FIREBASE_STORAGE_BUCKET = (process.env.FIREBASE_STORAGE_BUCKET || "").trim();

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8",
};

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

  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${GEMINI_API_KEY}`;
  const apiRes = await fetch(geminiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: String(message) }] }],
    }),
  });

  const data = await apiRes.json();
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

  let deliveredVia = ["server-queue"];

  if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
    const text = `🔔 *${title}*\n${body}\nTarget: ${target}`;
    const tgRes = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text,
        parse_mode: "Markdown",
      }),
    });
    if (tgRes.ok) {
      deliveredVia.push("telegram");
    }
  }

  res.writeHead(200, corsHeaders);
  res.end(
    JSON.stringify({
      ok: true,
      deliveredVia,
      notification: {
        id: `notif_${Date.now()}`,
        title,
        body,
        target,
        meta,
        createdAt: new Date().toISOString(),
      },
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

    const fbData = await fbRes.json();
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
        endpoints: ["POST /", "POST /api/ai", "POST /api/notify", "POST /api/upload"],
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
