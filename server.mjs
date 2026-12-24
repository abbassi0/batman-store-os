import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { createLocalD1 } from "./sqlite-d1.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 1. Load .env cleanly before importing worker.mjs
function loadEnvFile(envFile) {
  if (!fs.existsSync(envFile)) return;
  const lines = fs.readFileSync(envFile, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

loadEnvFile(path.join(__dirname, ".env"));

const PORT = parseInt(process.env.PORT || "8787", 10);
const HOST = process.env.HOST || (process.env.RENDER ? "0.0.0.0" : "127.0.0.1");
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data", "store.sqlite");
const CRON_INTERVAL_MS = Math.max(15000, parseInt(process.env.CRON_INTERVAL_MS || "60000", 10));

// Auto-pick Render's public HTTPS URL if PUBLIC_URL isn't explicitly set
if (!process.env.PUBLIC_URL && process.env.RENDER_EXTERNAL_URL) {
  process.env.PUBLIC_URL = process.env.RENDER_EXTERNAL_URL;
}

// Validate critical env vars (warn clearly if placeholders)
if (!process.env.BOT_TOKEN || process.env.BOT_TOKEN === "[REDACTED]") {
  console.warn("[WARN] BOT_TOKEN is not set in .env yet! Telegram API calls will fail until you set BOT_TOKEN.");
}
if (!process.env.WEBHOOK_SECRET || process.env.WEBHOOK_SECRET === "[REDACTED]") {
  console.warn("[WARN] WEBHOOK_SECRET is not set in .env yet!");
}

// 2. Dynamic import worker AFTER .env is loaded so top-level constants pick up env vars
const { default: worker } = await import("./worker.mjs");
const storeDb = await createLocalD1(DB_PATH);

const env = {
  STORE_DB: storeDb,
  ADMIN_PASSWORD_HASH: process.env.ADMIN_PASSWORD_HASH || "",
  CF_TOKEN: process.env.CF_TOKEN || "",
};

// Auto-seed owner admin ID on fresh SQLite DB if OWNER_ADMIN_ID is configured
if (process.env.OWNER_ADMIN_ID && /^\d+$/.test(process.env.OWNER_ADMIN_ID.trim())) {
  try {
    await storeDb.prepare("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT, exp INTEGER)").run();
    const existingAdm = await storeDb.prepare("SELECT value FROM kv WHERE key = ?1").bind("admin").first();
    if (!existingAdm || !existingAdm.value) {
      await storeDb
        .prepare("INSERT INTO kv (key, value, exp) VALUES (?1, ?2, NULL) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind("admin", process.env.OWNER_ADMIN_ID.trim())
        .run();
      console.log("[Gemini Store VPS] Initialized owner admin ID in SQLite.");
    }
  } catch (e) {
    console.warn("[Gemini Store VPS] Admin seed warning:", e && e.message ? e.message : e);
  }
}

const MAX_BODY_BYTES = 10 * 1024 * 1024;
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    req.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// 3. HTTP Server bridging Node http <-> Cloudflare Worker fetch()
const server = http.createServer(async (req, res) => {
  try {
    const proto = req.headers["x-forwarded-proto"] || "http";
    const host = req.headers["x-forwarded-host"] || req.headers.host || `${HOST}:${PORT}`;
    const fullUrl = `${proto}://${host}${req.url || "/"}`;

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else {
        headers.set(k, v);
      }
    }

    const method = (req.method || "GET").toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";
    const rawBody = hasBody ? await readRawBody(req) : undefined;

    const webReq = new Request(fullUrl, {
      method,
      headers,
      body: hasBody && rawBody && rawBody.length > 0 ? rawBody : undefined,
    });

    const waitPromises = [];
    const ctx = {
      waitUntil(p) {
        waitPromises.push(Promise.resolve(p).catch((e) => console.error("[waitUntil]", e && e.message ? e.message : e)));
      },
      passThroughOnException() {},
    };

    const webRes = await worker.fetch(webReq, env, ctx);
    res.statusCode = webRes.status || 200;
    webRes.headers.forEach((val, key) => {
      // Avoid hop-by-hop transfer-encoding mismatch
      if (key.toLowerCase() === "transfer-encoding") return;
      res.setHeader(key, val);
    });

    const ab = await webRes.arrayBuffer();
    res.end(Buffer.from(ab));
  } catch (err) {
    console.error("[HTTP Error]", err && err.stack ? err.stack : err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end("internal server error");
    }
  }
});

server.requestTimeout = 30000;
server.headersTimeout = 15000;
server.keepAliveTimeout = 65000;

// 4. Built-in Cron Scheduler with 90s anti-hang watchdog
let cronRunning = false;
let cronStartedAt = 0;
async function runScheduledTick() {
  if (cronRunning && Date.now() - cronStartedAt < 90000) return;
  if (typeof worker.scheduled !== "function") return;
  cronRunning = true;
  cronStartedAt = Date.now();
  try {
    const waitPromises = [];
    const ctx = {
      waitUntil(p) {
        waitPromises.push(Promise.resolve(p));
      },
    };
    await Promise.race([
      (async () => {
        await worker.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env, ctx);
        if (waitPromises.length) await Promise.allSettled(waitPromises);
      })(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("Cron tick timeout (90s)")), 90000)),
    ]);
  } catch (err) {
    console.error("[Cron Error]", err && err.message ? err.message : err);
  } finally {
    cronRunning = false;
  }
}

server.listen(PORT, HOST, () => {
  console.log(`[Gemini Store VPS] Listening on http://${HOST}:${PORT}`);
  console.log(`[Gemini Store VPS] SQLite engine: ${storeDb.__engine} -> ${DB_PATH}`);
  console.log(`[Gemini Store VPS] Admin Mini App URL: ${process.env.ADMIN_URL || (process.env.PUBLIC_URL ? process.env.PUBLIC_URL.replace(/\/+$/, "") + "/admin" : "(set PUBLIC_URL in .env)")}`);
  console.log(`[Gemini Store VPS] Cron interval: ${CRON_INTERVAL_MS / 1000}s`);
  setInterval(runScheduledTick, CRON_INTERVAL_MS);

  // Auto-register & self-heal Telegram Webhooks on boot + every 6 hours (reads active DB token first!)
  const ensureWebhook = async (tok, targetUrl, label, forceSet) => {
    try {
      if (!tok || !tok.includes(":")) return;
      if (!forceSet) {
        const info = await fetch(`https://api.telegram.org/bot${tok}/getWebhookInfo`, { signal: AbortSignal.timeout(10000) }).then((r) => r.json()).catch(() => null);
        if (info && info.ok && info.result && info.result.url === targetUrl && !info.result.last_error_message) return;
      }
      const j = await fetch(`https://api.telegram.org/bot${tok}/setWebhook`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: targetUrl, secret_token: process.env.WEBHOOK_SECRET, max_connections: 100 }),
        signal: AbortSignal.timeout(10000),
      }).then((r) => r.json());
      console.log(`[Store VPS] ${label} setWebhook:`, j && j.ok ? "OK" : JSON.stringify(j));
    } catch (e) {
      console.warn(`[Store VPS] ${label} webhook error:`, e && e.message ? e.message : e);
    }
  };
  const syncAllWebhooks = async (forceSet) => {
    if (
      process.env.AUTO_SET_WEBHOOK !== "1" ||
      !process.env.WEBHOOK_SECRET ||
      !process.env.PUBLIC_URL ||
      !process.env.PUBLIC_URL.startsWith("https://") ||
      process.env.PUBLIC_URL.includes("PENDING_ORACLE_IP")
    ) return;
    const base = process.env.PUBLIC_URL.replace(/\/+$/, "");
    try {
      const rtRow = await storeDb.prepare("SELECT value FROM kv WHERE key = ?1").bind("bot_runtime_cfg").first();
      let activeTok = process.env.BOT_TOKEN || "";
      try {
        const rt = rtRow && rtRow.value ? JSON.parse(rtRow.value) : null;
        if (rt && rt.bot_token && String(rt.bot_token).includes(":")) activeTok = String(rt.bot_token).trim();
      } catch {}
      await ensureWebhook(activeTok, `${base}/webhook/${process.env.WEBHOOK_SECRET}`, "Primary", forceSet);
    } catch {}
    try {
      const row = await storeDb.prepare("SELECT value FROM kv WHERE key = ?1").bind("config").first();
      if (row && row.value) {
        const cfg = JSON.parse(row.value);
        const bots = Array.isArray(cfg.bots) ? cfg.bots : [];
        for (const b of bots) {
          if (!b || b.active === false || !b.token || !b.id) continue;
          await ensureWebhook(b.token, `${base}/webhook/${process.env.WEBHOOK_SECRET}/${b.id}`, `Multi-Bot @${b.username || b.id}`, forceSet);
        }
      }
    } catch {}
  };
  syncAllWebhooks(true);
  setInterval(() => syncAllWebhooks(false), 6 * 60 * 60 * 1000);

  // Built-in 4-minute cross-ping keep-alive mesh (prevents Render 15-min Free Tier spin-down & 502 Bad Gateway!)
  const keepUrls = Array.from(new Set([
    process.env.PUBLIC_URL ? `${process.env.PUBLIC_URL.replace(/\/+$/, "")}/health` : "",
    "https://gemini-store-os.onrender.com/health",
    "https://batman-store-os.onrender.com/health",
  ].filter((u) => u && u.startsWith("https://"))));
  if (keepUrls.length) {
    const pingMesh = () => {
      for (const ku of keepUrls) {
        fetch(ku, { method: "GET", headers: { "user-agent": "StoreOS-KeepAlive/1.0" }, signal: AbortSignal.timeout(10000) }).catch(() => {});
      }
    };
    setTimeout(pingMesh, 45 * 1000);
    setInterval(pingMesh, 4 * 60 * 1000);
    console.log("[Store VPS] Keep-alive mesh active:", keepUrls.join(", "));
  }
});

process.on("unhandledRejection", (err) => {
  console.error("[UnhandledRejection]", err && err.stack ? err.stack : err);
});
process.on("uncaughtException", (err) => {
  console.error("[UncaughtException]", err && err.stack ? err.stack : err);
});

process.on("SIGINT", () => {
  console.log("\n[Gemini Store VPS] Shutting down cleanly...");
  server.close(() => {
    storeDb.close();
    process.exit(0);
  });
});
process.on("SIGTERM", () => {
  server.close(() => {
    storeDb.close();
    process.exit(0);
  });
});
