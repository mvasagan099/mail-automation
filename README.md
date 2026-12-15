# Hostinger Mail Automation (Cloudflare Serverless Edition)

A 100% serverless, free-tier compatible outreach dashboard running on **Cloudflare Workers**, **Cloudflare D1 (SQLite)**, **Cron Triggers**, and **Hostinger Agentic Mail REST API + Webhooks**.

> Looking for the local Node.js SMTP (`465`) + IMAP (`993`) version? Switch to the `main` branch.

---

## Architecture

- **Frontend (`public/index.html`)**: Served via Cloudflare Workers Static Assets, protected by `DASHBOARD_PASSWORD`.
- **Database (`migrations/0001_init.sql`)**: Cloudflare D1 stores leads, campaign settings, rolling 24h send timestamps, and logs.
- **Scheduler (`wrangler.toml`)**: Cron Trigger runs every minute (`* * * * *`), sending at most 1 plain-text email when `now >= next_send_at`, within your UTC sending window, and under your 24h cap.
- **Mailer (`src/hostinger.js`)**: Sends clean plain-text emails (`text` only, no `html`) via `https://api.mail.hostinger.com/api/v1/mailboxes/{mailboxResourceId}/send`.
- **Anti-Spam & Reply Guard (`POST /api/webhooks/hostinger`)**:
  - Domain **SPF & DMARC DNS pre-flight check** via Cloudflare DoH (`GET /api/mail/dns-check`).
  - Optional **Personalization Guard** (skips leads missing `{{customLine}}`) and **Business-Hours UTC Sending Window**.
  - Hostinger `message.received` webhook marks replies `replied` in real time and **auto-pauses** the campaign on consecutive bounce notices.

---

## Deployment Guide (Cloudflare Free Tier)

### 1. Enable Hostinger Agentic Mail
1. Log in to **hPanel → Emails → select your domain → Agentic mail**.
2. Open **API → Create API token**, choose your mailbox scope, and copy the Bearer token immediately.

### 2. Create the D1 Database & Apply Migrations
```bash
git clone -b cloudflare https://github.com/mvasagan099/mail-automation.git
cd mail-automation
npm install
npx wrangler login
npx wrangler d1 create mail-automation-db
```
Copy the `database_id` printed by `wrangler d1 create` into `wrangler.toml`, then run:
```bash
npm run db:migrate:remote
```

### 3. Configure Secrets & Deploy
```bash
npx wrangler secret put HOSTINGER_MAIL_TOKEN
npx wrangler secret put DASHBOARD_PASSWORD
npm run deploy
```

### 4. Verify & Register Webhook in the Dashboard
1. Open your deployed `https://hostinger-mail-automation.<your-subdomain>.workers.dev` URL and unlock with `DASHBOARD_PASSWORD`.
2. Click **Verify Agentic Mail** (auto-fills your mailbox address & `mailboxResourceId`).
3. Click **Check DNS (SPF/DMARC)** to confirm your domain authentication records.
4. Click **Register Reply Webhook** (and if a webhook secret is returned, store it with `npx wrangler secret put WEBHOOK_SECRET`).
5. Import your CSV leads and click **Start Outreach**.

---

## Local Development (`wrangler dev`)

```bash
cp .dev.vars.example .dev.vars
# Edit .dev.vars with your token & dashboard password
npm run db:migrate:local
npm run dev
```
To test a Cron tick locally:
```bash
curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"
```
