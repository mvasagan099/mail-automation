# Hostinger Mail Automation

A lightweight, single-page Node.js web application for sending personalized **1-to-1 plain-text outreach emails** through a **Hostinger-hosted mailbox** (`smtp.hostinger.com`) with **IMAP reply detection** (`imap.hostinger.com`), randomized human-like sending delays, and rolling 24-hour safety caps.

Built for founder and investor outreach where deliverability, plain-text authenticity, and automatic reply halting matter more than bulk HTML blasts.

---

## Features

- **Hostinger SMTP & IMAP Integration**: Pre-configured for `smtp.hostinger.com` (Port `465` SSL/TLS or `587` STARTTLS) and `imap.hostinger.com` (Port `993` SSL/TLS).
- **1-to-1 Plain-Text Delivery**: Sends clean plain-text emails via Nodemailer—no marketing HTML wrappers, banner images, or tracking pixels.
- **Randomized Throttling & Rolling 24h Quota**:
  - Sends **1 email at a time** sequentially.
  - Configurable randomized delay between sends (presets: **Safe Cold** `180–480s`, **Warm** `60–120s`, **Quick Test** `5–10s`).
  - Tracks outbound volume over a **rolling 24-hour window** (defaults to `40` emails/24h) and automatically pauses the campaign when the cap is reached.
- **IMAP Reply Guard**: Scans your `INBOX` via `imapflow` before sending (and on demand via **Check Replies (IMAP)**) to mark leads who have already replied as `replied` so they are skipped automatically.
- **Template Personalization & Live Preview**: Supports `{{firstName}}`, `{{company}}`, `{{customLine}}`, `{{senderName}}`, and `{{email}}` with real-time preview against your lead list.
- **CSV / Google Sheets Import**: Add leads inline, paste comma- or tab-separated rows directly from spreadsheets, or upload a `.csv` / `.tsv` file with automatic duplicate filtering.
- **Real-Time Dashboard (SSE)**: Live status pill, countdown timer to the next scheduled send, lead counters, and timestamped activity logs streamed via Server-Sent Events (`/api/events`).
- **Local-First Persistence & Password Safety**: Leads, settings, template, and 24h send timestamps are saved to `data/state.json` (gitignored). Your mailbox password is held in server memory only and is never written to disk.

---

## Project Structure

```text
.
├── lib/
│   ├── mailer.js       # Hostinger SMTP/IMAP clients, template renderer, CSV/TSV parser
│   └── store.js        # Local JSON persistence (data/state.json) & rolling 24h counter
├── public/
│   └── index.html      # Single-page outreach dashboard (HTML/CSS/vanilla JS + SSE)
├── server.js           # Express API, SSE stream, and cancellable campaign runner
├── package.json
└── .gitignore
```

---

## Prerequisites

- **Node.js** `v20+` (tested on `v24.22.2`) and `npm`
- An active **Hostinger Email** mailbox
- Domain DNS properly configured in Hostinger hPanel (or your DNS provider):
  - **SPF**: `v=spf1 include:_spf.mail.hostinger.com ~all` *(ensure only one `v=spf1` TXT record exists)*
  - **DKIM**: Enabled and published from Hostinger hPanel → **Emails** → **DNS / Email Deliverability**
  - **DMARC**: `_dmarc` TXT record (e.g., `v=DMARC1; p=none; rua=mailto:you@yourdomain.com`)

---

## Quick Start

1. **Clone the repository and install dependencies:**
   ```bash
   git clone https://github.com/mvasagan099/mail-automation.git
   cd mail-automation
   npm install
   ```

2. **Start the server:**
   ```bash
   npm start
   ```
   *(On macOS, run `caffeinate -i npm start` to keep your machine awake while a multi-hour outreach batch runs.)*

3. **Open the dashboard:**
   Visit [http://localhost:3456](http://localhost:3456) in your browser.

4. **Configure & verify Hostinger:**
   - Enter your **Hostinger Email**, **Mailbox Password**, and **Sender Name**.
   - Click **Verify SMTP + IMAP** to confirm both `smtp.hostinger.com` and `imap.hostinger.com` authenticate cleanly.
   - Click **Send Test Email** to deliver a sample email and verify it lands in your Hostinger Sent folder.

5. **Import leads and launch:**
   - Add leads inline or click **Paste / Upload CSV**.
   - Customize your subject and plain-text body, check the **Live Preview**, and click **Start Outreach**.

---

## Optional Environment Variables

You can pre-populate server settings on startup using environment variables (otherwise enter them in the UI):

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3456` | HTTP port for the dashboard and API |
| `HOSTINGER_EMAIL` | `""` | Pre-filled Hostinger mailbox address |
| `HOSTINGER_PASSWORD` | `""` | Pre-loaded mailbox password in server memory |
| `HOSTINGER_NAME` | `""` | Default sender display name |

Example:
```bash
PORT=3456 HOSTINGER_EMAIL="founder@yourdomain.com" HOSTINGER_PASSWORD="your-password" npm start
```

---

## CSV / Spreadsheet Import Format

Paste directly from Excel or Google Sheets, or upload a `.csv` / `.tsv` file. Header matching is case-insensitive and flexible:

```csv
email,firstName,company,customLine
sarah@acmevc.com,Sarah,Acme Ventures,Congrats on your recent Seed fund close.
alex@northstar.io,Alex,Northstar Capital,Loved your recent post on developer infrastructure.
```

Recognized column aliases:
- **Email**: `email`, `e-mail`
- **First Name**: `firstName`, `first_name`, `first`, `name`
- **Company**: `company`, `fund`, `firm`, `organization`, `org`
- **Unique Line**: `customLine`, `custom_line`, `custom`, `intro`, `note`, `personalization`

---

## Template Variables

Use any of these placeholders in your **Subject** or **Plain-Text Body**:

- `{{firstName}}` *(falls back to `"there"` if empty)*
- `{{company}}` *(falls back to `"your team"` if empty)*
- `{{customLine}}` *(unique personalized sentence per lead)*
- `{{senderName}}` *(your configured Sender Name or email)*
- `{{email}}` *(recipient email address)*

---

## Hostinger Sending Limits & Deliverability Tips

| Hostinger Plan | Hard Mailbox Limit (Rolling 24h) | Recommended Cold Outreach Cap |
|---|---|---|
| Free / Trial Mailbox | 100 / day | 10–20 / day |
| Business Starter | 1,000 / day | 30–50 / day |
| Business Standard / Premium | 3,000 / day | 30–50 / day |

- **Warm up new mailboxes**: Start at **5–15 emails/day** for the first 1–2 weeks before scaling to **30–50/day**.
- **Use a secondary domain**: Protect your primary company domain by sending cold outreach from a lookalike domain (e.g., `getyourcompany.com`).
- **Keep delays enabled**: Stick to **Safe Cold (`180–480s`)** in production (~7–20 emails/hour) so sending traffic looks human.
- **Avoid spam triggers**: Keep the first email free of attachments, tracking pixels, and multiple links, and include a unique `{{customLine}}` for every row.

---

## API Reference

| Method & Path | Description |
|---|---|
| `GET /api/events` | SSE stream pushing live state, logs, and countdown updates |
| `GET /api/state` | Returns current settings, template, leads, counts, logs, and runtime state |
| `POST /api/settings` | Updates SMTP/IMAP ports, delay bounds, 24h cap, and session password |
| `POST /api/template` | Saves subject and plain-text body template |
| `POST /api/smtp/verify` | Verifies Hostinger SMTP and IMAP connectivity |
| `POST /api/smtp/test` | Sends a rendered plain-text test email |
| `POST /api/imap/check-replies` | Scans `INBOX` (last 30 days) for replies from tracked leads |
| `POST /api/leads` | Adds a single lead |
| `POST /api/leads/import` | Imports CSV/TSV rows and skips duplicate addresses |
| `PATCH /api/leads/:id` | Updates lead fields or resets status to `pending` |
| `DELETE /api/leads/:id` | Deletes a lead |
| `POST /api/leads/clear` | Clears all leads (requires campaign to be idle/paused) |
| `POST /api/campaign/start` | Starts or resumes the background sending loop |
| `POST /api/campaign/pause` | Pauses the campaign and cancels any active wait timer |
| `POST /api/campaign/stop` | Stops the campaign and resets runtime status to `idle` |

---

## Hosting & Security Notes

- **Local vs. Cloud**: This app relies on a continuous background timer loop, local disk persistence (`data/state.json`), and outbound TCP connections to ports `465`/`587` and `993`.
  - **Serverless hosts** (Vercel, Netlify, Cloudflare Workers) cannot run multi-hour background loops.
  - **Free PaaS tiers** (such as Render Free Web Services) block outbound SMTP ports (`25`, `465`, `587`) and spin down on inactivity.
  - **Recommended options**: Run locally on your machine (optionally with **Tailscale** or **Cloudflare Tunnel** for remote access), or host on a Linux VPS (e.g., Hostinger KVM VPS, Hetzner, Oracle Cloud Always Free) with `pm2`.
- **Security**: [server.js](server.js) binds to `127.0.0.1` by default and does not include built-in user authentication. If you expose the dashboard over a public domain, place it behind **HTTPS** and **HTTP Basic Auth** (e.g., Nginx `auth_basic` with `proxy_buffering off` for SSE) and bind `server.js` only to localhost behind the proxy.
