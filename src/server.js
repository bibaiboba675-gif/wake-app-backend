import express from "express";
import crypto from "node:crypto";

const app = express();

app.use(express.json({ limit: "256kb" }));

const PORT = Number(process.env.PORT || 3000);
const SUPABASE_URL = trimTrailingSlash(process.env.SUPABASE_URL || "");
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const APP_SECRET = process.env.APP_SECRET || "";
const PUBLIC_APP_NAME = process.env.PUBLIC_APP_NAME || "Wake App";
const DEFAULT_TIMEZONE = process.env.DEFAULT_TIMEZONE || "Europe/Moscow";

const LINK_CODE_TTL_MINUTES = 15;

function trimTrailingSlash(value) {
  return value.replace(/\/+$/, "");
}

function requireConfig() {
  const missing = [];
  if (!SUPABASE_URL) missing.push("SUPABASE_URL");
  if (!SUPABASE_SERVICE_ROLE_KEY) missing.push("SUPABASE_SERVICE_ROLE_KEY");
  if (!TELEGRAM_BOT_TOKEN) missing.push("TELEGRAM_BOT_TOKEN");
  if (!APP_SECRET) missing.push("APP_SECRET");
  return missing;
}

function nowIso() {
  return new Date().toISOString();
}

function minutesFromNowIso(minutes) {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

function normalizeTime(value) {
  if (typeof value !== "string") return "09:00";
  const match = value.match(/^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/);
  if (!match) return "09:00";
  return `${match[1]}:${match[2]}`;
}

function normalizeLanguage(value) {
  return value === "en" ? "en" : "ru";
}

function cleanText(value, maxLength = 128) {
  if (typeof value !== "string") return null;
  const cleaned = value.trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLength);
}

function requireAppInstanceId(value) {
  const appInstanceId = cleanText(value, 128);
  if (!appInstanceId) {
    const error = new Error("appInstanceId is required");
    error.status = 400;
    throw error;
  }
  return appInstanceId;
}

function assertServiceSecret(req) {
  const provided = req.header("x-app-secret") || req.query.secret;
  if (!APP_SECRET || provided !== APP_SECRET) {
    const error = new Error("Unauthorized");
    error.status = 401;
    throw error;
  }
}

function supabaseHeaders(extra = {}) {
  return {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    "Content-Type": "application/json",
    ...extra
  };
}

async function parseJsonOrNull(response) {
  const text = await response.text();
  if (!text) return null;
  return JSON.parse(text);
}

async function supabaseFetch(path, options = {}) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1${path}`, {
    ...options,
    headers: supabaseHeaders(options.headers)
  });
  const data = await parseJsonOrNull(response);
  if (!response.ok) {
    const error = new Error(data?.message || data?.hint || `Supabase error ${response.status}`);
    error.status = response.status;
    error.details = data;
    throw error;
  }
  return data;
}

function eq(value) {
  return `eq.${encodeURIComponent(value)}`;
}

function gt(value) {
  return `gt.${encodeURIComponent(value)}`;
}

async function ensureAppUser(appInstanceId) {
  const encoded = encodeURIComponent(appInstanceId);
  const existing = await supabaseFetch(`/app_users?app_instance_id=eq.${encoded}&select=*`);
  if (existing?.[0]) {
    const user = existing[0];
    await supabaseFetch(`/app_users?id=${eq(user.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ last_seen_at: nowIso() })
    });
    return user;
  }

  const created = await supabaseFetch("/app_users", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      app_instance_id: appInstanceId,
      created_at: nowIso(),
      last_seen_at: nowIso()
    })
  });
  return created[0];
}

async function saveReminderSettings(appUserId, settings = {}) {
  const payload = {
    enabled: settings.enabled !== false,
    reminder_time: normalizeTime(settings.reminderTime || settings.reminder_time),
    timezone: cleanText(settings.timezone, 64) || DEFAULT_TIMEZONE,
    language: normalizeLanguage(settings.language),
    updated_at: nowIso()
  };

  const existing = await supabaseFetch(`/reminder_settings?app_user_id=${eq(appUserId)}&select=*`);
  if (existing?.[0]) {
    await supabaseFetch(`/reminder_settings?id=${eq(existing[0].id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    });
    return { ...existing[0], ...payload };
  }

  const created = await supabaseFetch("/reminder_settings", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ app_user_id: appUserId, ...payload })
  });
  return created[0];
}

function createLinkCode() {
  const number = crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
  return `WAKE-${number}`;
}

async function createTelegramLinkCode(appUserId) {
  const code = createLinkCode();
  const expiresAt = minutesFromNowIso(LINK_CODE_TTL_MINUTES);
  const created = await supabaseFetch("/telegram_link_codes", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      app_user_id: appUserId,
      code,
      created_at: nowIso(),
      expires_at: expiresAt,
      used_at: null
    })
  });
  return created[0];
}

async function findActiveTelegramAccount(appUserId) {
  const rows = await supabaseFetch(
    `/telegram_accounts?app_user_id=${eq(appUserId)}&is_active=eq.true&select=*&limit=1`
  );
  return rows?.[0] || null;
}

async function findValidLinkCode(code) {
  const rows = await supabaseFetch(
    `/telegram_link_codes?code=${eq(code)}&used_at=is.null&expires_at=${gt(nowIso())}&select=*&limit=1`
  );
  return rows?.[0] || null;
}

async function linkTelegramAccount(codeRow, telegramUser, chatId) {
  const existing = await supabaseFetch(`/telegram_accounts?telegram_chat_id=eq.${chatId}&select=*`);
  const payload = {
    app_user_id: codeRow.app_user_id,
    telegram_chat_id: chatId,
    telegram_user_id: telegramUser.id,
    username: cleanText(telegramUser.username, 64),
    first_name: cleanText(telegramUser.first_name, 64),
    linked_at: nowIso(),
    is_active: true
  };

  if (existing?.[0]) {
    await supabaseFetch(`/telegram_accounts?id=${eq(existing[0].id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    });
  } else {
    await supabaseFetch("/telegram_accounts", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  }

  await supabaseFetch(`/telegram_link_codes?id=${eq(codeRow.id)}`, {
    method: "PATCH",
    body: JSON.stringify({ used_at: nowIso() })
  });
}

async function sendTelegramMessage(chatId, text) {
  if (!TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is missing");

  const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true
    })
  });

  const data = await parseJsonOrNull(response);
  if (!response.ok || data?.ok === false) {
    const error = new Error(data?.description || `Telegram error ${response.status}`);
    error.status = response.status;
    error.details = data;
    throw error;
  }
  return data;
}

async function logNotification(appUserId, status, message) {
  try {
    await supabaseFetch("/notification_logs", {
      method: "POST",
      body: JSON.stringify({
        app_user_id: appUserId,
        channel: "telegram",
        status,
        message,
        sent_at: nowIso()
      })
    });
  } catch {
    // Logs are helpful, but notifications should not fail if the optional table is absent.
  }
}

function reminderText(language) {
  if (language === "en") {
    return "Good morning. How are you feeling today? Open Wake App and add a quick check-in.";
  }
  return "Доброе утро. Как ты себя чувствуешь? Открой Wake App и добавь короткую запись.";
}

function currentHourMinuteInZone(timeZone) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  return formatter.format(new Date());
}

function isReminderDue(settings) {
  const timeZone = settings.timezone || DEFAULT_TIMEZONE;
  const expected = normalizeTime(settings.reminder_time);
  try {
    return currentHourMinuteInZone(timeZone) === expected;
  } catch {
    return currentHourMinuteInZone(DEFAULT_TIMEZONE) === expected;
  }
}

app.get("/health", (_req, res) => {
  const missing = requireConfig();
  res.json({
    ok: missing.length === 0,
    service: "wake-app-backend",
    missing
  });
});

app.post("/api/installations", async (req, res, next) => {
  try {
    const appInstanceId = requireAppInstanceId(req.body.appInstanceId);
    const user = await ensureAppUser(appInstanceId);
    res.json({ appUserId: user.id });
  } catch (error) {
    next(error);
  }
});

app.post("/api/telegram/link-code", async (req, res, next) => {
  try {
    const appInstanceId = requireAppInstanceId(req.body.appInstanceId);
    const user = await ensureAppUser(appInstanceId);
    await saveReminderSettings(user.id, req.body);
    const linkCode = await createTelegramLinkCode(user.id);
    res.json({
      code: linkCode.code,
      expiresAt: linkCode.expires_at,
      botStartText: `/start ${linkCode.code}`
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/telegram/status", async (req, res, next) => {
  try {
    const appInstanceId = requireAppInstanceId(req.query.appInstanceId);
    const user = await ensureAppUser(appInstanceId);
    const account = await findActiveTelegramAccount(user.id);
    res.json({
      linked: Boolean(account),
      username: account?.username || null,
      firstName: account?.first_name || null
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/telegram/unlink", async (req, res, next) => {
  try {
    const appInstanceId = requireAppInstanceId(req.body.appInstanceId);
    const user = await ensureAppUser(appInstanceId);
    await supabaseFetch(`/telegram_accounts?app_user_id=${eq(user.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ is_active: false })
    });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/telegram/webhook", async (req, res, next) => {
  try {
    const message = req.body.message;
    const text = cleanText(message?.text, 256);
    const chatId = message?.chat?.id;
    const telegramUser = message?.from;

    if (!chatId || !telegramUser) {
      res.json({ ok: true });
      return;
    }

    const code = text?.match(/^\/start\s+(WAKE-\d{6})$/i)?.[1]?.toUpperCase();
    if (!code) {
      await sendTelegramMessage(
        chatId,
        `Это бот ${PUBLIC_APP_NAME}. Сначала получи код привязки в приложении, потом отправь сюда команду /start с этим кодом.`
      );
      res.json({ ok: true });
      return;
    }

    const codeRow = await findValidLinkCode(code);
    if (!codeRow) {
      await sendTelegramMessage(chatId, "Код не найден или уже истек. Создай новый код в Wake App.");
      res.json({ ok: true });
      return;
    }

    await linkTelegramAccount(codeRow, telegramUser, chatId);
    await sendTelegramMessage(chatId, "Готово, Telegram привязан к Wake App. Напоминания будут приходить сюда.");
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/reminders/send", async (req, res, next) => {
  try {
    assertServiceSecret(req);
    const settingsRows = await supabaseFetch("/reminder_settings?enabled=eq.true&select=*");
    let checked = 0;
    let sent = 0;

    for (const settings of settingsRows || []) {
      checked += 1;
      if (!isReminderDue(settings)) continue;

      const account = await findActiveTelegramAccount(settings.app_user_id);
      if (!account) continue;

      const message = reminderText(settings.language);
      try {
        await sendTelegramMessage(account.telegram_chat_id, message);
        await logNotification(settings.app_user_id, "sent", message);
        sent += 1;
      } catch (error) {
        await logNotification(settings.app_user_id, "failed", error.message);
      }
    }

    res.json({ ok: true, checked, sent });
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  const status = error.status && error.status >= 400 ? error.status : 500;
  res.status(status).json({
    ok: false,
    error: error.message || "Internal Server Error",
    details: process.env.NODE_ENV === "production" ? undefined : error.details
  });
});

app.listen(PORT, () => {
  console.log(`Wake App backend listening on port ${PORT}`);
});
