// Dodomu Bus — backend
// Serves the static frontend from /public and exposes a booking API.
// Storage: simple JSON file (data/bookings.json) — no database setup needed.
// Optional: sends a Telegram notification to the owner when a new booking arrives.

require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";

const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "bookings.json");

// ---------- storage helpers ----------
function ensureDataFile() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, "[]", "utf8");
}

function readBookings() {
  ensureDataFile();
  try {
    const raw = fs.readFileSync(DATA_FILE, "utf8");
    return JSON.parse(raw || "[]");
  } catch (err) {
    console.error("Failed to read bookings.json:", err);
    return [];
  }
}

// Very small write queue so concurrent requests never interleave writes.
let writeQueue = Promise.resolve();
function appendBooking(booking) {
  writeQueue = writeQueue.then(() => {
    const bookings = readBookings();
    bookings.push(booking);
    fs.writeFileSync(DATA_FILE, JSON.stringify(bookings, null, 2), "utf8");
  });
  return writeQueue;
}

// ---------- validation ----------
const ROUTES = [
  "Чорногорія та Сербія",
  "Хорватія",
  "Словенія",
  "Греція та Болгарія",
  "Інше / уточнити"
];

function validateBooking(body) {
  const errors = [];
  const route = String(body.route || "").trim();
  const date = String(body.date || "").trim();
  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").trim();
  const passengers = String(body.passengers || "1").trim();
  const comment = String(body.comment || "").trim().slice(0, 1000);

  if (!route) errors.push("route is required");
  if (name.length < 2) errors.push("name is too short");
  if (name.length > 120) errors.push("name is too long");

  const phoneDigits = phone.replace(/\D/g, "");
  if (phoneDigits.length < 9 || phoneDigits.length > 15) errors.push("phone is invalid");

  if (!date || isNaN(Date.parse(date))) errors.push("date is invalid");

  return {
    errors,
    clean: { route, date, name, phone, passengers, comment }
  };
}

// simple in-memory rate limiter: max 8 submissions per IP per 10 minutes
const rateLimitMap = new Map();
function isRateLimited(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const max = 8;
  const entry = rateLimitMap.get(ip) || { count: 0, resetAt: now + windowMs };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }
  entry.count += 1;
  rateLimitMap.set(ip, entry);
  return entry.count > max;
}

// ---------- Telegram notification (optional) ----------
async function notifyTelegram(booking) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;

  const text =
    "🚌 Нова заявка на бронювання\n\n" +
    `Напрямок: ${booking.route}\n` +
    `Дата: ${booking.date}\n` +
    `Ім'я: ${booking.name}\n` +
    `Телефон: ${booking.phone}\n` +
    `Пасажирів: ${booking.passengers}\n` +
    (booking.comment ? `Коментар: ${booking.comment}\n` : "") +
    `\n№ ${booking.id}`;

  try {
    const res = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text })
      }
    );
    if (!res.ok) {
      const errText = await res.text();
      console.error("Telegram notify failed:", res.status, errText);
    }
  } catch (err) {
    console.error("Telegram notify error:", err);
  }
}

// ---------- middleware ----------
app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));

// ---------- API ----------
app.post("/api/bookings", async (req, res) => {
  const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown";
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: "Забагато заявок. Спробуйте пізніше." });
  }

  const { errors, clean } = validateBooking(req.body || {});
  if (errors.length) {
    return res.status(400).json({ error: "Перевірте правильність заповнення форми." });
  }

  const booking = {
    id: crypto.randomUUID().split("-")[0],
    ...clean,
    createdAt: new Date().toISOString(),
    status: "new"
  };

  try {
    await appendBooking(booking);
  } catch (err) {
    console.error("Failed to save booking:", err);
    return res.status(500).json({ error: "Не вдалося зберегти заявку." });
  }

  notifyTelegram(booking); // fire-and-forget, does not block the response

  res.status(201).json({ ok: true, id: booking.id });
});

// Admin: list bookings. Protect with a bearer token set in .env (ADMIN_TOKEN).
app.get("/api/bookings", (req, res) => {
  if (!ADMIN_TOKEN) {
    return res.status(503).json({ error: "ADMIN_TOKEN не налаштовано на сервері." });
  }
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (token !== ADMIN_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const bookings = readBookings().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  res.json({ bookings });
});

app.get("/api/health", (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

app.listen(PORT, () => {
  ensureDataFile();
  console.log(`Dodomu Bus server running on http://localhost:${PORT}`);
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.log("Telegram notifications are OFF (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env to enable).");
  }
  if (!ADMIN_TOKEN) {
    console.log("Admin API is OFF (set ADMIN_TOKEN in .env to view bookings via GET /api/bookings).");
  }
});
