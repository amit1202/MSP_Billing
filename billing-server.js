#!/usr/bin/env node
/**
 * MSP Billing Calculator – Standalone Server
 *
 * Run:   node billing-server.js
 * Or:    npm run billing
 *
 * Email config (optional) – create a .env file:
 *   BILLING_EMAIL_HOST=imap.gmail.com
 *   BILLING_EMAIL_PORT=993
 *   BILLING_EMAIL_USER=you@gmail.com
 *   BILLING_EMAIL_PASS=your-app-password
 *   BILLING_EMAIL_MAILBOX=INBOX
 *   BILLING_EMAIL_SUBJECT=tenant-users-report
 *   BILLING_EMAIL_DAYS_BACK=60
 */

import express                      from 'express';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname }            from 'path';
import { fileURLToPath }            from 'url';
import { ImapFlow }                 from 'imapflow';
import { simpleParser }             from 'mailparser';
import dotenv                       from 'dotenv';

dotenv.config();

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT      = parseInt(process.env.BILLING_PORT || '3456');
const app       = express();
app.use(express.json());

// ── Serve app ─────────────────────────────────────────────────────────────
app.get('/', (_req, res) => {
  res.sendFile(join(__dirname, 'msp-billing-calculator.html'));
});

// ── Email config status ───────────────────────────────────────────────────
app.get('/api/email/config', (_req, res) => {
  const configured = !!(
    process.env.BILLING_EMAIL_HOST &&
    process.env.BILLING_EMAIL_USER &&
    process.env.BILLING_EMAIL_PASS
  );
  res.json({
    configured,
    user:          process.env.BILLING_EMAIL_USER    || null,
    host:          process.env.BILLING_EMAIL_HOST    || null,
    mailbox:       process.env.BILLING_EMAIL_MAILBOX || 'INBOX',
    subjectFilter: process.env.BILLING_EMAIL_SUBJECT || '',
    daysBack:      parseInt(process.env.BILLING_EMAIL_DAYS_BACK || '60'),
  });
});

// ── Save email config to .env ─────────────────────────────────────────────
app.post('/api/email/config', (req, res) => {
  const { host, port, secure, user, pass, mailbox, subject, daysBack } = req.body;
  if (!host || !user || !pass) {
    return res.status(400).json({ error: 'Host, email and password are required.' });
  }

  const envPath = join(__dirname, '.env');
  const updates = {
    BILLING_EMAIL_HOST:     host,
    BILLING_EMAIL_PORT:     String(port || '993'),
    BILLING_EMAIL_SECURE:   secure === false ? 'false' : 'true',
    BILLING_EMAIL_USER:     user,
    BILLING_EMAIL_PASS:     pass,
    BILLING_EMAIL_MAILBOX:  mailbox  || 'INBOX',
    BILLING_EMAIL_SUBJECT:  subject  || '',
    BILLING_EMAIL_DAYS_BACK: String(daysBack || '60'),
  };

  // Read existing .env, update matching keys, append new ones
  let lines = existsSync(envPath)
    ? readFileSync(envPath, 'utf8').split('\n')
    : [];
  const touched = new Set();
  lines = lines.map(line => {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && Object.prototype.hasOwnProperty.call(updates, m[1])) {
      touched.add(m[1]);
      return `${m[1]}=${updates[m[1]]}`;
    }
    return line;
  });
  for (const [k, v] of Object.entries(updates)) {
    if (!touched.has(k)) lines.push(`${k}=${v}`);
  }
  writeFileSync(envPath, lines.join('\n'));

  // Apply immediately to running process
  for (const [k, v] of Object.entries(updates)) process.env[k] = v;

  res.json({ ok: true });
});

// ── Test IMAP connection ──────────────────────────────────────────────────
app.post('/api/email/test', async (req, res) => {
  const { host, port, secure, user, pass, mailbox } = req.body;
  const client = new ImapFlow({
    host,
    port:   parseInt(port || '993'),
    secure: secure !== false,
    auth:   { user, pass },
    logger: false,
  });
  try {
    await client.connect();
    const mb = mailbox || 'INBOX';
    const status = await client.status(mb, { messages: true });
    await client.logout();
    res.json({ ok: true, messages: status.messages, mailbox: mb });
  } catch (err) {
    await client.logout().catch(() => {});
    res.status(400).json({ error: err.message });
  }
});

// ── IMAP client factory ───────────────────────────────────────────────────
function makeClient() {
  return new ImapFlow({
    host:   process.env.BILLING_EMAIL_HOST,
    port:   parseInt(process.env.BILLING_EMAIL_PORT || '993'),
    secure: process.env.BILLING_EMAIL_SECURE !== 'false',
    auth: {
      user: process.env.BILLING_EMAIL_USER,
      pass: process.env.BILLING_EMAIL_PASS,
    },
    logger: false,
  });
}

// ── Check if a body-structure node contains a CSV attachment ──────────────
function hasCsv(node) {
  if (!node) return false;
  const name = (node.parameters?.name || node.dispositionParameters?.filename || '').toLowerCase();
  if (name.endsWith('.csv') || node.type === 'text' && node.subtype === 'csv') return true;
  return (node.childNodes || []).some(hasCsv);
}

// ── List recent emails that have a CSV attachment ─────────────────────────
app.get('/api/email/list', async (_req, res) => {
  if (!process.env.BILLING_EMAIL_HOST) {
    return res.status(400).json({ error: 'Email not configured. Add BILLING_EMAIL_* vars to .env' });
  }

  const client = makeClient();
  try {
    await client.connect();
    const mailbox = process.env.BILLING_EMAIL_MAILBOX || 'INBOX';
    await client.mailboxOpen(mailbox);

    const daysBack = parseInt(process.env.BILLING_EMAIL_DAYS_BACK || '60');
    const since    = new Date(Date.now() - daysBack * 86400_000);
    const subject  = process.env.BILLING_EMAIL_SUBJECT || '';

    const criteria = subject ? { since, subject } : { since };
    const uids     = await client.search(criteria, { uid: true });

    if (!uids.length) {
      await client.logout();
      return res.json({ emails: [] });
    }

    // Fetch the 30 most-recent matching messages, newest first
    const batch  = uids.slice(-30).reverse();
    const emails = [];

    for await (const msg of client.fetch(batch, { envelope: true, bodyStructure: true }, { uid: true })) {
      if (!hasCsv(msg.bodyStructure)) continue;
      emails.push({
        uid:     msg.uid,
        subject: msg.envelope.subject  || '(no subject)',
        from:    msg.envelope.from?.[0]?.address || msg.envelope.from?.[0]?.name || '',
        date:    msg.envelope.date,
      });
    }

    await client.logout();
    res.json({ emails });

  } catch (err) {
    await client.logout().catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

// ── Download CSV attachment from a specific email ─────────────────────────
app.get('/api/email/csv/:uid', async (req, res) => {
  if (!process.env.BILLING_EMAIL_HOST) {
    return res.status(400).json({ error: 'Email not configured.' });
  }

  const uid    = parseInt(req.params.uid);
  const client = makeClient();

  try {
    await client.connect();
    const mailbox = process.env.BILLING_EMAIL_MAILBOX || 'INBOX';
    await client.mailboxOpen(mailbox);

    let csv = null, filename = 'report.csv';

    for await (const msg of client.fetch([uid], { source: true }, { uid: true })) {
      const parsed = await simpleParser(msg.source);
      for (const att of parsed.attachments || []) {
        const name = (att.filename || '').toLowerCase();
        if (att.contentType === 'text/csv' || name.endsWith('.csv')) {
          csv      = att.content.toString('utf8');
          filename = att.filename || filename;
          break;
        }
      }
    }

    await client.logout();

    if (!csv) return res.status(404).json({ error: 'No CSV attachment found in that email.' });
    res.json({ csv, filename });

  } catch (err) {
    await client.logout().catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────
app.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  console.log(`MSP Billing Calculator running at ${url}`);
  if (process.env.BILLING_EMAIL_HOST) {
    console.log(`Email: ${process.env.BILLING_EMAIL_USER}`);
  }
});
