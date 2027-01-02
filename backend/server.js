/**
 * WhatsApp QR Device Backend — Baileys (NO Chrome) — Render-ready (v3)
 * QR in 1-3 seconds. Same endpoints, React frontend unchanged.
 *
 * Status flow: creating -> qr -> authenticated -> ready
 *              (any) -> error | disconnected
 */

"use strict";

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const pino = require("pino");
const qrcode = require("qrcode");
const multer = require("multer");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
} = require("baileys");
// DATABASE_URL ho to login database me, warna pehle jaisa folder me
const db = process.env.DATABASE_URL ? require("./dbAuth") : null;

/* =========================================================
   CONFIG
========================================================= */

const app = express();

const PORT = Number(process.env.PORT || 5000);
const NODE_ID = process.env.NODE_ID || "node1";
const MAX_DEVICES = Number(process.env.MAX_DEVICES || 50);
const API_KEY = process.env.API_KEY || "";
const MAX_RECONNECTS = Number(process.env.MAX_RECONNECTS || 6);

const DJANGO_URL = process.env.DJANGO_URL || "https://ownwhatsapp-backend-django.onrender.com";
const QUEUE_THRESHOLD = Number(process.env.QUEUE_THRESHOLD || 20); // same as Django + React
const BG_THRESHOLD = Number(process.env.BG_THRESHOLD || 30);       // admin: above this runs in background
const DELAY_MIN = Number(process.env.DELAY_MIN_MS || 1500);
const DELAY_MAX = Number(process.env.DELAY_MAX_MS || 4000);
const ADMIN_NUMBER = process.env.ADMIN_NUMBER || ""; // e.g. 919876543210

// Render: attach Persistent Disk and set SESSIONS_DIR=/var/data/sessions
// otherwise login sessions are lost on every restart/deploy.
const SESSIONS_DIR = process.env.SESSIONS_DIR || path.join(__dirname, "sessions");
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(__dirname, "uploads");

for (const dir of [SESSIONS_DIR, UPLOADS_DIR]) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    console.error("DIRECTORY ERROR:", dir, error.message);
  }
}

const logger = pino({ level: "silent" });

/* =========================================================
   BUILT-IN TEST PAGE -> /app
========================================================= */

const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>WhatsApp Connect</title>
<style>
  :root { color-scheme: light dark; --bg:#f4f6f8; --card:#fff; --text:#111b21; --muted:#667781; --green:#25d366; --red:#d93025; --border:#e2e8ec; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0b141a; --card:#1f2c34; --text:#e9edef; --muted:#8696a0; --border:#2a3942; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; background:var(--bg); color:var(--text); font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; padding:16px; }
  .card { width:100%; max-width:380px; background:var(--card); border:1px solid var(--border); border-radius:16px; padding:24px; text-align:center; }
  h1 { font-size:20px; margin:0 0 4px; }
  p.sub { margin:0 0 16px; color:var(--muted); font-size:14px; }
  input { width:100%; padding:10px 12px; border-radius:10px; border:1px solid var(--border); background:transparent; color:inherit; font-size:15px; margin-bottom:12px; }
  button { width:100%; padding:12px; border:0; border-radius:10px; font-size:16px; font-weight:600; cursor:pointer; background:var(--green); color:#04210f; margin-bottom:8px; }
  button.secondary { background:transparent; color:var(--text); border:1px solid var(--border); font-weight:500; font-size:14px; padding:9px; }
  #qrbox { margin:14px 0 6px; }
  #qrbox img { width:100%; max-width:300px; border-radius:12px; background:#fff; padding:8px; }
  #status { font-size:14px; margin-top:8px; color:var(--muted); white-space:pre-wrap; word-break:break-word; }
  #status.err { color:var(--red); }
  #status.ok { color:var(--green); font-weight:600; }
  .hide { display:none; }
</style>
</head>
<body>
<div class="card">
  <h1>Connect WhatsApp</h1>
  <p class="sub">Click the button, then scan the QR from WhatsApp &rarr; Linked devices.</p>
  <input id="dev" value="device1" maxlength="64" placeholder="Device ID" autocomplete="off">
  <button id="go">Connect WhatsApp</button>
  <div id="qrbox"></div>
  <div id="status">Ready.</div>
  <button id="retry" class="secondary hide">Retry (fresh QR)</button>
  <button id="logout" class="secondary hide">Logout / Delete device</button>
</div>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var timer = null, busy = false;
  function devId() { return $("dev").value.trim().replace(/[^a-zA-Z0-9_-]/g, ""); }
  function api(p) { return fetch(p, { cache: "no-store" }).then(function (r) { return r.json(); }); }
  function setStatus(t, c) { var el = $("status"); el.textContent = t; el.className = c || ""; }
  function setQr(src) {
    var box = $("qrbox");
    if (!src) { box.textContent = ""; return; }
    var img = box.querySelector("img");
    if (!img) { img = document.createElement("img"); img.alt = "WhatsApp QR"; box.appendChild(img); }
    if (img.src !== src) img.src = src;
  }
  function stopPolling() { if (timer) { clearInterval(timer); timer = null; } }
  function render(d) {
    var s = d.status;
    $("logout").classList.toggle("hide", s === "not_found");
    $("retry").classList.toggle("hide", !(s === "error" || s === "disconnected" || s === "not_found"));
    if (s === "ready") { setQr(""); setStatus("Connected: +" + (d.number || "") + (d.name ? " (" + d.name + ")" : ""), "ok"); stopPolling(); }
    else if (s === "qr" && d.qr) { setQr(d.qr); setStatus("Scan this QR with your phone.", ""); }
    else if (s === "authenticated") { setQr(""); setStatus("Scanned. Connecting, please wait...", ""); }
    else if (s === "error" || s === "disconnected") { setQr(""); setStatus(d.error || s, "err"); stopPolling(); }
    else if (s === "not_found") { setQr(""); setStatus("Device not found. Click Connect.", "err"); stopPolling(); }
    else { setQr(""); setStatus(d.note || "Starting...", ""); }
  }
  function poll() { api("/get-qr?deviceId=" + encodeURIComponent(devId())).then(render).catch(function () { setStatus("Cannot reach server. Is it awake?", "err"); }); }
  function start() {
    if (busy) return;
    var id = devId();
    if (!id) { setStatus("Enter a device ID.", "err"); return; }
    busy = true; stopPolling(); setQr(""); setStatus("Starting...", "");
    api("/create-device?deviceId=" + encodeURIComponent(id))
      .then(function () { poll(); timer = setInterval(poll, 2000); })
      .catch(function () { setStatus("Cannot reach server. Is it awake?", "err"); })
      .then(function () { busy = false; });
  }
  function retry() { var id = devId(); stopPolling(); setStatus("Resetting...", ""); api("/delete-device?deviceId=" + encodeURIComponent(id)).then(start, start); }
  function logout() {
    var id = devId(); stopPolling(); setStatus("Logging out...", "");
    api("/logout?deviceId=" + encodeURIComponent(id)).then(function () {
      setQr(""); setStatus("Device removed.", ""); $("retry").classList.add("hide"); $("logout").classList.add("hide");
    });
  }
  $("go").addEventListener("click", start);
  $("retry").addEventListener("click", retry);
  $("logout").addEventListener("click", logout);
  api("/get-qr?deviceId=" + encodeURIComponent(devId())).then(function (d) {
    if (d.status && d.status !== "not_found") { render(d); if (d.status !== "ready" && d.status !== "error" && d.status !== "disconnected") timer = setInterval(poll, 2000); }
  }).catch(function () {});
})();
</script>
</body>
</html>`;

app.get("/app", (req, res) => {
  res.set(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'"
  );
  res.set("Cache-Control", "no-store");
  res.type("html").send(PAGE_HTML);
});

/* =========================================================
   EXPRESS CONFIG
========================================================= */

app.set("trust proxy", 1);
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(cors({ origin: true, methods: ["GET", "POST", "OPTIONS"] }));
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

app.use((req, res, next) => {
  if (!req.path.startsWith("/uploads")) res.set("Cache-Control", "no-store");
  next();
});

if (API_KEY) {
  app.use((req, res, next) => {
    if (req.path === "/" || req.path === "/health" || req.path === "/app") return next();
    if (req.get("x-api-key") !== API_KEY) return res.status(401).json({ status: "unauthorized" });
    next();
  });
}

app.use(
  rateLimit({
    windowMs: 60 * 1000,
    limit: 600,
    standardHeaders: true,
    legacyHeaders: false,
  })
);

/* =========================================================
   DEVICE STORAGE + HELPERS
========================================================= */

const socks = new Map();       // deviceId -> { sock, token }
const devices = new Map();     // deviceId -> state
const pending = new Set();     // inside createDevice right now
const retrying = new Set();    // waiting for reconnect
const reconnects = new Map();  // deviceId -> consecutive reconnects without success

let tokenSeq = 0;
let waVersion = null;
let waVersionAt = 0;

const DEVICE_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const now = () => new Date().toISOString();
const log = (...args) => console.log(`[${now()}]`, ...args);
const validDeviceId = (id) => typeof id === "string" && DEVICE_RE.test(id);
const getDeviceState = (id) => devices.get(id);
const isBusy = (id) => socks.has(id) || pending.has(id) || retrying.has(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randomBetween = (a, b) => Math.floor(a + Math.random() * (b - a));

function setDeviceState(deviceId, patch) {
  const old = devices.get(deviceId) || {
    status: "creating", qr: "", number: "", name: "", error: "", note: "", createdAt: now(),
  };
  const next = { ...old, ...patch, updatedAt: now() };
  devices.set(deviceId, next);
  return next;
}

function failDevice(deviceId, patch) {
  if (!devices.has(deviceId)) return;
  setDeviceState(deviceId, { qr: "", number: "", name: "", note: "", ...patch });
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label || "TIMEOUT")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const sessionPath = (deviceId) => path.join(SESSIONS_DIR, `session-${deviceId}`);

function deleteSessionFiles(deviceId) {
  db?.deleteDbDevice(deviceId).catch((e) => log("DB SESSION DELETE ERROR:", e.message));
  try {
    fs.rmSync(sessionPath(deviceId), { recursive: true, force: true });
    log("SESSION DELETED:", deviceId);
  } catch (error) {
    log("SESSION DELETE ERROR:", error.message);
  }
}

function normalizeNumber(number) {
  let digits = String(number || "").replace(/\D/g, "");
  if (digits.length === 10) digits = "91" + digits; // Indian 10-digit -> add country code
  if (digits.length < 11 || digits.length > 15) return null;
  return `${digits}@s.whatsapp.net`;
}

// Cached latest WhatsApp Web version (fetched once per hour, never blocks long)
async function getVersion() {
  if (waVersion && Date.now() - waVersionAt < 60 * 60 * 1000) return waVersion;
  try {
    const { version } = await withTimeout(fetchLatestBaileysVersion(), 5000, "VERSION_TIMEOUT");
    waVersion = version;
    waVersionAt = Date.now();
  } catch (error) {
    log("VERSION FETCH FAILED (using built-in):", error.message);
  }
  return waVersion || undefined;
}

function closeSocket(entry) {
  if (!entry) return;
  try { entry.sock.ev.removeAllListeners("connection.update"); } catch (_) { }
  try { entry.sock.end(undefined); } catch (_) { }
}

function dropSocket(deviceId) {
  const entry = socks.get(deviceId);
  socks.delete(deviceId);
  closeSocket(entry);
}

async function removeDevice(deviceId, deleteSession = true) {
  retrying.delete(deviceId);
  reconnects.delete(deviceId);
  dropSocket(deviceId);
  devices.delete(deviceId);
  if (deleteSession) deleteSessionFiles(deviceId);
}

/* =========================================================
   CONNECT (Baileys)
========================================================= */

async function connect(deviceId) {
  const { state, saveCreds } = db
    ? await db.useDbAuthState(deviceId)
    : await useMultiFileAuthState(sessionPath(deviceId));
  const version = await getVersion();

  const token = ++tokenSeq;

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.macOS("Chrome"),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 25000,
    qrTimeout: 60000,
  });

  socks.set(deviceId, { sock, token });
  const isCurrent = () => socks.get(deviceId)?.token === token;

  sock.ev.on("creds.update", () => saveCreds().catch((e) => log("SESSION SAVE ERROR:", e.message)));

  sock.ev.on("connection.update", async (update) => {
    if (!isCurrent()) return;

    const { connection, lastDisconnect, qr } = update;

    // ---- QR ----
    if (qr) {
      try {
        log("QR RECEIVED:", deviceId);
        const dataUrl = await qrcode.toDataURL(qr, { errorCorrectionLevel: "M", margin: 2, scale: 8 });
        if (!isCurrent()) return;
        reconnects.delete(deviceId);
        setDeviceState(deviceId, { status: "qr", qr: dataUrl, error: "", note: "" });
      } catch (error) {
        setDeviceState(deviceId, { status: "error", qr: "", error: `QR_GENERATION_ERROR: ${error.message}` });
      }
    }

    // ---- CONNECTED ----
    if (connection === "open") {
      reconnects.delete(deviceId);
      const id = sock.user?.id || "";
      const number = id.split(":")[0].split("@")[0];
      const name = sock.user?.name || "";
      setDeviceState(deviceId, { status: "ready", qr: "", error: "", note: "", number, name });
      log("WHATSAPP READY:", deviceId, "| NUMBER:", number, "| NAME:", name);
    }

    // ---- CLOSED ----
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const reason = lastDisconnect?.error?.message || "closed";
      log("CONNECTION CLOSED:", deviceId, code, reason);

      socks.delete(deviceId);
      closeSocket({ sock });

      if (!devices.has(deviceId)) return;

      const status = devices.get(deviceId).status;

      // Unlinked from phone -> session is dead
      if (code === DisconnectReason.loggedOut) {
        deleteSessionFiles(deviceId);
        failDevice(deviceId, {
          status: "disconnected",
          error: "LOGOUT: WhatsApp was unlinked from the phone. Click Show QR to link again.",
        });
        return;
      }

      // Same session opened somewhere else
      if (code === DisconnectReason.connectionReplaced) {
        failDevice(deviceId, {
          status: "disconnected",
          error: "CONNECTION_REPLACED: This WhatsApp session was opened somewhere else. Click Retry.",
        });
        return;
      }

      // QR was not scanned in time
      if (code === DisconnectReason.timedOut && status === "qr" && !state.creds.me) {
        deleteSessionFiles(deviceId);
        failDevice(deviceId, {
          status: "disconnected",
          error: "QR_EXPIRED: The QR was not scanned in time. Click Retry to get a new one.",
        });
        return;
      }

      // After scanning WhatsApp asks for a restart: reconnect immediately
      const restart = code === DisconnectReason.restartRequired;

      const used = reconnects.get(deviceId) || 0;
      // scan ho chuka login: kabhi haar mat maano
      const linked = Boolean(state.creds.me);
      if (!restart && !linked && used >= MAX_RECONNECTS) {
        failDevice(deviceId, {
          status: "error",
          error: `CONNECTION_FAILED: ${reason}. Click Retry.`,
        });
        return;
      }
      if (!restart) reconnects.set(deviceId, used + 1);

      if (restart || linked || status !== "qr") {
        setDeviceState(deviceId, {
          status: restart ? "authenticated" : "creating",
          qr: "",
          note: restart ? "Scan accepted. Finishing login..." : "Reconnecting...",
        });
      }

      scheduleReconnect(deviceId, restart ? 100 : Math.min(2000 * (used + 1), 60000));
    }
  });

  return sock;
}

function scheduleReconnect(deviceId, delay) {
  retrying.add(deviceId);
  setTimeout(() => {
    retrying.delete(deviceId);
    if (!devices.has(deviceId) || socks.has(deviceId)) return;
    connect(deviceId).catch((error) => {
      console.error("RECONNECT ERROR:", deviceId, error.message);
      if (devices.has(deviceId)) scheduleReconnect(deviceId, 30000); // DB / network thodi der me wapas
    });
  }, delay);
}

async function createDevice(deviceId) {
  if (!validDeviceId(deviceId)) throw new Error("INVALID_DEVICE_ID");
  if (isBusy(deviceId)) return;

  if (new Set([...socks.keys(), ...pending, ...retrying]).size >= MAX_DEVICES) {
    const message = `MAX_DEVICES_REACHED: server allows ${MAX_DEVICES} devices. Delete an unused device first.`;
    setDeviceState(deviceId, { status: "error", qr: "", number: "", name: "", error: message });
    throw new Error(message);
  }

  pending.add(deviceId);
  setDeviceState(deviceId, { status: "creating", qr: "", number: "", name: "", error: "", note: "Starting..." });

  try {
    log("CREATING DEVICE:", deviceId);
    await connect(deviceId);
  } catch (error) {
    console.error("CREATE DEVICE ERROR:", deviceId, error);
    dropSocket(deviceId);
    if (devices.has(deviceId)) {
      failDevice(deviceId, { status: "error", error: `INITIALIZE_ERROR: ${String(error.message || error).slice(0, 500)}` });
    }
    throw error;
  } finally {
    pending.delete(deviceId);
  }
}

/* =========================================================
   ROUTES
========================================================= */

app.get("/", (req, res) => {
  res.json({ status: "ok", node: NODE_ID, app: "/app", engine: "baileys" });
});

app.get("/health", (req, res) => {
  const list = [];
  for (const [deviceId, data] of devices.entries()) {
    list.push({
      deviceId,
      status: data.status,
      number: data.number,
      name: data.name,
      waState: data.status === "ready" ? "CONNECTED" : null,
      error: data.error,
      note: data.note,
    });
  }
  res.json({
    status: "ok",
    node: NODE_ID,
    engine: "baileys",
    uptime: Math.floor(process.uptime()),
    memoryMB: {
      rss: Math.round(process.memoryUsage().rss / 1048576),
      systemFree: Math.round(os.freemem() / 1048576),
      systemTotal: Math.round(os.totalmem() / 1048576),
    },
    devices: list,
    totalDevices: socks.size,
    maxDevices: MAX_DEVICES,
  });
});

/* ---------- CREATE DEVICE ---------- */

app.get("/create-device", (req, res) => {
  const deviceId = String(req.query.deviceId || "");

  if (!validDeviceId(deviceId)) {
    return res.status(400).json({ status: "failed", message: "Invalid deviceId" });
  }

  if (isBusy(deviceId)) {
    const data = getDeviceState(deviceId);
    return res.json({
      status: "already_exists",
      deviceId,
      qr: data?.qr || "",
      ready: data?.status === "ready",
      exists: true,
      error: data?.error || "",
      note: data?.note || "",
    });
  }

  reconnects.delete(deviceId);

  createDevice(deviceId).catch((error) => {
    console.error("BACKGROUND CREATE ERROR:", deviceId, error.message);
  });

  const data = getDeviceState(deviceId);

  if (data?.status === "error") {
    return res.json({ status: "error", deviceId, qr: "", ready: false, exists: false, error: data.error, node: NODE_ID });
  }

  return res.json({ status: "creating", deviceId, qr: "", ready: false, exists: false, note: data?.note || "", node: NODE_ID });
});

/* ---------- GET QR ---------- */

app.get("/get-qr", (req, res) => {
  const deviceId = String(req.query.deviceId || "");

  if (!validDeviceId(deviceId)) {
    return res.status(400).json({ status: "failed", message: "Invalid deviceId" });
  }

  const data = getDeviceState(deviceId);

  if (!data) {
    return res.json({ status: "not_found", deviceId, qr: "", ready: false, exists: false, error: "" });
  }

  return res.json({
    status: data.status,
    deviceId,
    qr: data.qr || "",
    ready: data.status === "ready",
    exists: socks.has(deviceId),
    error: data.error || "",
    note: data.note || "",
    number: data.number || "",
    name: data.name || "",
  });
});

/* ---------- GET DEVICE ---------- */

app.get("/get-device", (req, res) => {
  const deviceId = String(req.query.deviceId || "");
  const data = getDeviceState(deviceId);

  if (!data) {
    return res.json({ deviceId, status: "not_found", ready: false, exists: false, number: "", name: "", error: "" });
  }

  return res.json({
    deviceId,
    status: data.status,
    ready: data.status === "ready",
    exists: socks.has(deviceId),
    number: data.number || "",
    name: data.name || "",
    waState: data.status === "ready" ? "CONNECTED" : null,
    error: data.error || "",
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  });
});

/* ---------- DEVICE STATE ---------- */

app.get("/device-state", (req, res) => {
  const deviceId = String(req.query.deviceId || "");
  const data = getDeviceState(deviceId);

  if (!data) return res.status(404).json({ status: "not_found" });

  return res.json({
    deviceId,
    backendStatus: data.status,
    waState: data.status === "ready" ? "CONNECTED" : null,
    ready: data.status === "ready",
    hasQr: Boolean(data.qr),
    error: data.error || "",
  });
});

/* ---------- LIST DEVICES ---------- */

app.get("/list-devices", (req, res) => {
  const list = [];
  for (const [deviceId, data] of devices.entries()) {
    list.push({
      deviceId,
      status: data.status,
      ready: data.status === "ready",
      number: data.number || "",
      name: data.name || "",
      error: data.error || "",
    });
  }
  return res.json({ devices: list, total: list.length, node: NODE_ID });
});

/* ---------- DELETE DEVICE ---------- */

app.get("/delete-device", async (req, res) => {
  const deviceId = String(req.query.deviceId || "");

  if (!validDeviceId(deviceId)) {
    return res.status(400).json({ status: "failed", message: "Invalid deviceId" });
  }

  if (!socks.has(deviceId) && !devices.has(deviceId)) {
    return res.json({ status: "not_found" });
  }

  await removeDevice(deviceId, true);
  return res.json({ status: "deleted", deviceId });
});

/* ---------- LOGOUT ---------- */

app.get("/logout", async (req, res) => {
  const deviceId = String(req.query.deviceId || "");

  if (!validDeviceId(deviceId)) {
    return res.status(400).json({ status: "failed", message: "Invalid deviceId" });
  }

  const entry = socks.get(deviceId);

  if (!entry && !devices.has(deviceId)) {
    return res.json({ status: "not_found" });
  }

  if (entry && devices.get(deviceId)?.status === "ready") {
    try {
      await withTimeout(entry.sock.logout(), 15000, "LOGOUT_TIMEOUT");
    } catch (error) {
      log("LOGOUT ERROR:", error.message);
    }
  }

  await removeDevice(deviceId, true);
  return res.json({ status: "logged_out", deviceId });
});

/* ---------- SEND SINGLE MESSAGE ---------- */

app.post("/send-single", async (req, res) => {
  const body = req.body || {};
  const deviceId = String(body.deviceId || "");
  const jid = normalizeNumber(body.number);
  const message = String(body.message || "").trim();

  if (!validDeviceId(deviceId)) {
    return res.status(400).json({ status: "failed", message: "Valid deviceId required" });
  }
  if (!jid) {
    return res.status(400).json({ status: "failed", message: "Valid number required" });
  }
  if (!message) {
    return res.status(400).json({ status: "failed", message: "Message required" });
  }
  if (message.length > 4096) {
    return res.status(400).json({ status: "failed", message: "Message too long" });
  }

  const entry = socks.get(deviceId);
  const data = getDeviceState(deviceId);

  if (!entry || !data || data.status !== "ready") {
    return res.status(409).json({ status: "failed", message: "Device not ready" });
  }

  try {
    const [result] = await withTimeout(entry.sock.onWhatsApp(jid), 20000, "CHECK_TIMEOUT");

    if (!result || !result.exists) {
      return res.json({ status: "nonwa" });
    }

    const sent = await withTimeout(
      entry.sock.sendMessage(result.jid, { text: message }),
      30000,
      "SEND_TIMEOUT"
    );

    return res.json({ status: "sent", messageId: sent?.key?.id || "" });
  } catch (error) {
    console.error("SEND ERROR:", error);
    return res.status(500).json({ status: "failed", message: error.message || "Send failed" });
  }
});

/* =========================================================
   BULK SEND  (/send-bulk)  — used by React WappCampaign
========================================================= */

// Report page shows media from <backend>/uploads/<file name>
app.use("/uploads", express.static(UPLOADS_DIR));

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => cb(null, path.basename(file.originalname)),
  }),
  limits: { fileSize: 20 * 1024 * 1024, files: 10 },
});

function pickReadyDevice() {
  for (const [deviceId, data] of devices.entries()) {
    if (data.status === "ready" && socks.has(deviceId)) return deviceId;
  }
  return null;
}

/* One campaign at a time per device (others wait in line) */
const deviceLocks = new Map();

function withDeviceLock(deviceId, task) {
  const prev = deviceLocks.get(deviceId) || Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.catch(() => { });
  deviceLocks.set(deviceId, tail);
  tail.then(() => {
    if (deviceLocks.get(deviceId) === tail) deviceLocks.delete(deviceId);
  });
  return run;
}

/* Save finished campaign to Django, retries if Django is asleep */
async function saveToDjango(payload) {
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(`${DJANGO_URL}/api/send-whatsapp/`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Internal-Key": process.env.INTERNAL_KEY || "" },
        body: JSON.stringify(payload),
      });
      const j = await r.json().catch(() => ({}));

      if (r.ok && j.status !== "error") {
        log("DJANGO SAVE:", j.status, "| campaign", payload.campaign_id || j.campaign_id || "-");
        return j;
      }
      if (j.status === "failed") {
        log("DJANGO REFUSED:", j.message);
        return j; // e.g. insufficient balance, retry is pointless
      }
      log("DJANGO SAVE RETRY:", r.status);
    } catch (error) {
      log("DJANGO SAVE ERROR:", error.message);
    }
    await sleep(5000 * (i + 1));
  }
  console.error("DJANGO SAVE GAVE UP for user", payload.user_id);
  return null;
}

async function step(label, promise, ms) {
  try {
    return await withTimeout(promise, ms, `${label}_TIMEOUT`);
  } catch (e) {
    console.error(`STEP FAILED: ${label} |`, e.message, "| code:", e.data, "\n", e.stack);
    throw e;
  }
}

async function sendOne(sock, rawNumber, message, files) {
  const jid = normalizeNumber(rawNumber);
  if (!jid) return "failed";

  let target = jid;
  try {
    const [found] = (await step("CHECK", sock.onWhatsApp(jid), 20000)) || [];
    if (!found?.exists) return "nonwa";
    target = found.jid;
  } catch (_) {
    log("Number check fail hua, direct send try kar rahe hain:", jid);
  }

  if (!files.length) {
    await step("SEND_TEXT", sock.sendMessage(target, { text: message }), 30000);
    return "sent";
  }

  let caption = message || undefined;
  for (const f of files) {
    let content;
    if (f.mimetype.startsWith("image/")) content = { image: f.buffer, caption };
    else if (f.mimetype.startsWith("video/")) content = { video: f.buffer, caption, mimetype: f.mimetype };
    else content = { document: f.buffer, mimetype: f.mimetype || "application/pdf", fileName: f.name, caption };

    await step("SEND_MEDIA", sock.sendMessage(target, content), 60000);
    caption = undefined;
  }
  return "sent";
}

async function runBulk(deviceId, numbers, message, files, filesData) {
  const results = [];

  for (let i = 0; i < numbers.length; i++) {
    const number = numbers[i];
    let status = "failed";

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const entry = socks.get(deviceId);
        const ready = entry && devices.get(deviceId)?.status === "ready";
        if (!ready) throw new Error("DEVICE_NOT_READY");

        status = await sendOne(entry.sock, number, message, files);
        break;
      } catch (error) {
        log("BULK SEND ERROR:", number, `(try ${attempt + 1})`, error.message);
        status = "failed";
        if (error.message === "DEVICE_NOT_READY") break;
        await sleep(1500);
      }
    }

    results.push({ number, status, files: filesData });

    if (i < numbers.length - 1) await sleep(randomBetween(DELAY_MIN, DELAY_MAX));
  }

  return results;
}

app.post("/send-bulk", upload.array("files", 10), async (req, res) => {
  try {
    const body = req.body || {};
    const numbers = [...new Set([].concat(body.numbers || []).map((n) => String(n).trim()).filter(Boolean))];
    const message = String(body.message || "").trim();
    const userRole = String(req.authUser?.role || body.userRole || "user").toLowerCase();
    const userId = req.authUser?.id || body.userId || "";
    const uploaded = req.files || [];

    if (!userId) return res.status(400).json({ status: "failed", message: "Login required" });
    if (!numbers.length) return res.status(400).json({ status: "failed", message: "No numbers" });
    if (!message && !uploaded.length) return res.status(400).json({ status: "failed", message: "Message or media required" });

    const deviceId = pickReadyDevice();
    if (!deviceId) return res.json({ status: "no_device", message: "No WhatsApp device connected. Scan the QR first." });

    const files = uploaded.map((f) => ({ buffer: fs.readFileSync(f.path), mimetype: f.mimetype || "", name: f.originalname }));
    const filesData = uploaded.map((f) => ({ name: f.originalname, type: f.mimetype }));
    const base = { message, total: numbers.length, user_id: userId };

    // PEHLE credit kato. Balance kam hua to kuch nahi bheja jayega.
    const reserved = await saveToDjango({
      ...base,
      status: "pending",
      results: numbers.map((number) => ({ number, status: "pending", files: filesData })),
    });
    if (reserved?.status !== "saved") {
      return res.json({ status: "blocked", message: reserved?.message || "Credit check nahi ho paya, dobara try karo" });
    }
    const campaignId = reserved.campaign_id;

    const run = async (device) => {
      const results = await withDeviceLock(device, () => runBulk(device, numbers, message, files, filesData));
      await saveToDjango({ ...base, results, campaign_id: campaignId, status: "completed" });
    };
    const logError = (error) => console.error("CAMPAIGN WORKER ERROR:", error);

    if (userRole !== "admin" && numbers.length > QUEUE_THRESHOLD) {
      const delayMs = Number(process.env.QUEUE_DELAY_MS || randomBetween(25 * 60 * 1000, 35 * 60 * 1000));
      log(`QUEUED CAMPAIGN ${campaignId}: ${numbers.length} numbers, user ${userId}`);
      const adminJid = ADMIN_NUMBER && normalizeNumber(ADMIN_NUMBER);
      if (adminJid) {
        socks.get(deviceId)?.sock
          .sendMessage(adminJid, { text: `New campaign queued\nUser ID: ${userId}\nNumbers: ${numbers.length}\nCampaign ID: ${campaignId}` })
          .catch((e) => log("ADMIN ALERT ERROR:", e.message));
      }
      setTimeout(() => run(pickReadyDevice() || deviceId).catch(logError), delayMs);
    } else if (numbers.length > BG_THRESHOLD) {
      run(deviceId).catch(logError);
    } else {
      await run(deviceId);
    }

    return res.json({ status: "approval_pending", total: numbers.length, campaignId });
  } catch (error) {
    console.error("SEND-BULK ERROR:", error);
    return res.status(500).json({ status: "failed", message: error.message || "Bulk send failed" });
  }
});

/* =========================================================
   RESTORE SESSIONS (needs persistent SESSIONS_DIR)
========================================================= */

async function restoreSessions() {
  if (process.env.RESTORE_SESSIONS === "0") {
    log("SESSION RESTORE DISABLED");
    return;
  }

  if (db) {
    try {
      const ids = await db.listDbDevices();
      log(`FOUND ${ids.length} SAVED SESSIONS (database)`);
      for (const deviceId of ids) {
        log("RESTORING DEVICE:", deviceId);
        createDevice(deviceId).catch((error) => {
          console.error("RESTORE ERROR:", deviceId, error.message);
          scheduleReconnect(deviceId, 30000);
        });
        await sleep(1000);
      }
    } catch (error) {
      log("SESSION READ ERROR:", error.message);
      setTimeout(restoreSessions, 30000);
    }
    return;
  }

  let folders = [];
  try {
    folders = fs
      .readdirSync(SESSIONS_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith("session-"))
      .map((e) => e.name);
  } catch (error) {
    log("SESSION READ ERROR:", error.message);
    return;
  }

  log(`FOUND ${folders.length} SAVED SESSIONS`);

  for (const folder of folders) {
    const deviceId = folder.replace(/^session-/, "");
    if (!validDeviceId(deviceId)) continue;

    // Only restore sessions that were actually linked (have creds)
    if (!fs.existsSync(path.join(sessionPath(deviceId), "creds.json"))) continue;

    log("RESTORING DEVICE:", deviceId);
    createDevice(deviceId).catch((error) => {
      console.error("RESTORE ERROR:", deviceId, error.message);
    });

    await sleep(1000);
  }
}

/* =========================================================
   ERROR HANDLER + START
========================================================= */

app.use((error, req, res, next) => {
  console.error("EXPRESS ERROR:", error);
  return res.status(500).json({ status: "failed", message: error.message || "Internal server error" });
});

app.listen(PORT, "0.0.0.0", async (error) => {
  if (error) {
    console.error("LISTEN ERROR:", error);
    process.exit(1);
  }

  log("========================================");
  log(`SERVER RUNNING ON PORT ${PORT} (Baileys, no Chrome)`);
  log(`NODE ID: ${NODE_ID} | MAX DEVICES: ${MAX_DEVICES}`);
  log(`SESSIONS_DIR: ${SESSIONS_DIR}`);
  log(`UPLOADS_DIR: ${UPLOADS_DIR}`);
  log("TEST PAGE: /app");
  log("========================================");

  await restoreSessions();
});

/* =========================================================
   SHUTDOWN + SAFETY
========================================================= */

async function shutdown(signal) {
  log(`${signal}: SHUTTING DOWN`);
  for (const entry of socks.values()) closeSocket(entry);
  if (db) await Promise.race([db.flush(), sleep(5000)]);
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", (error) => console.error("UNCAUGHT EXCEPTION:", error));
process.on("unhandledRejection", (reason) => console.error("UNHANDLED REJECTION:", reason));