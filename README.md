# Wake App Backend

Минимальный сервер для Wake App:

- создает/обновляет пользователя приложения по `appInstanceId`;
- выдает код привязки Telegram;
- принимает webhook от Telegram;
- отправляет мягкие Telegram-напоминания по расписанию;
- хранит все состояние в Supabase через REST API.

## Переменные окружения

Скопируй `.env.example` в настройки Render или в локальный `.env`:

```bash
SUPABASE_URL=https://tqnxdxpbhfreftulzlhx.supabase.co
SUPABASE_SERVICE_ROLE_KEY=...
TELEGRAM_BOT_TOKEN=...
APP_SECRET=...
```

`SUPABASE_SERVICE_ROLE_KEY` нельзя добавлять в Android-приложение. Он должен быть только на сервере.

## Локальный запуск

```bash
cd backend
npm install
npm start
```

Проверка:

```bash
curl http://localhost:3000/health
```

## Render

Создавай `Web Service`.

- Build Command: `npm install`
- Start Command: `npm start`
- Root Directory: `backend`

После деплоя нужно выставить Telegram webhook:

```bash
curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook?url=https://<render-domain>/telegram/webhook"
```

Для отправки напоминаний можно создать Render Cron Job, который раз в минуту вызывает:

```bash
curl -X POST "https://<render-domain>/api/reminders/send" -H "x-app-secret: <APP_SECRET>"
```

## API для Android

### Регистрация установки

`POST /api/installations`

```json
{
  "appInstanceId": "local-generated-id"
}
```

Ответ:

```json
{
  "appUserId": "uuid"
}
```

### Получить код Telegram

`POST /api/telegram/link-code`

```json
{
  "appInstanceId": "local-generated-id",
  "reminderTime": "09:00",
  "timezone": "Europe/Moscow",
  "language": "ru"
}
```

Ответ:

```json
{
  "code": "WAKE-123456",
  "expiresAt": "2026-07-07T06:15:00.000Z",
  "botStartText": "/start WAKE-123456"
}
```

### Проверить привязку

`GET /api/telegram/status?appInstanceId=local-generated-id`

### Отвязать Telegram

`POST /api/telegram/unlink`

```json
{
  "appInstanceId": "local-generated-id"
}
```
