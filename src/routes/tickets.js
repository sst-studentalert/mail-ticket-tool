const express = require('express');
const db = require('../db');
const requireAuth = require('../middleware/requireAuth');
const gmailAdapter = require('../services/gmailAdapter');
const { computeTicketTat } = require('../services/tat');
const { ticketVisibilitySql, canAccessTicket } = require('../services/ticketAccess');
const { recordMessage, linkThread } = require('../services/poller');

const router = express.Router();
router.use(requireAuth);

// Merge relationships are stored separately so original ticket rows, status,
// SLA timestamps, mailbox and message history are never deleted or rewritten.
const mergeTableReady = db.prepare(`
  CREATE TABLE IF NOT EXISTS ticket_merges (
    secondary_ticket_id INTEGER PRIMARY KEY,
    primary_ticket_id INTEGER NOT NULL,
    merged_by INTEGER,
    merged_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`).run();

const PROVIDERS = { gmail: gmailAdapter };


const FIRST_REPLY_TARGET_H = 24;
const RESOLUTION_TARGET_H = 72;


// ---------------------------------------------------------------------------
// Live learner/contact mapping from Google Sheets
// ---------------------------------------------------------------------------
// IMPORTANT: EMAIL IS THE LOOKUP KEY.
//
// ALL learner information is read from the Consolidated tab (gid 0).
// The tab may contain repeated/side-by-side student-data blocks. Each block
// is parsed independently so name, Student ID and parent/guardian fields
// always come from the same block as the learner email.
//
// We NEVER use Student ID to find a ticket. A ticket is matched by sender email.
const LEARNER_SHEET_ID =
  process.env.LEARNER_SHEET_ID || '19mFOOpN1wqDoWMazVeQ5ni28mU2i9cICUvBPrzE7kRM';
const LEARNER_SHEET_GID = process.env.LEARNER_SHEET_GID || '0';
const LEARNER_SHEET_CACHE_MS = 5 * 60 * 1000;

let learnerSheetCache = {
  loadedAt: 0,
  mapping: {},
};

function parseCsvRecords(text) {
  const records = [];
  const source = String(text || '').replace(/^\uFEFF/, '');
  let row = [];
  let cell = '';
  let quoted = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];

    if (ch === '"') {
      if (quoted && source[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }

    if (ch === ',' && !quoted) {
      row.push(cell.trim());
      cell = '';
      continue;
    }

    if ((ch === '\n' || ch === '\r') && !quoted) {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      row.push(cell.trim());
      cell = '';
      if (row.some((value) => String(value).trim() !== '')) records.push(row);
      row = [];
      continue;
    }

    cell += ch;
  }

  if (cell !== '' || row.length) {
    row.push(cell.trim());
    if (row.some((value) => String(value).trim() !== '')) records.push(row);
  }

  return records;
}

function normalizeSheetHeader(value) {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function findHeaderIndex(headers, patterns, start = 0, end = headers.length) {
  return headers.findIndex((h, i) =>
    i >= start && i < end && patterns.some((p) => h === p || h.includes(p))
  );
}

function findHeaderIndexes(headers, patterns) {
  const normalizedPatterns = patterns.map((p) => String(p).toLowerCase());
  return headers.reduce((out, h, i) => {
    if (normalizedPatterns.some((p) => h === p || h.includes(p))) out.push(i);
    return out;
  }, []);
}

function firstNonEmptyCell(cells, indexes) {
  for (const index of indexes || []) {
    const value = String(cells[index] || '').trim();
    if (value) return value;
  }
  return '';
}

function csvRows(text) {
  const records = parseCsvRecords(text);
  if (!records.length) return { headers: [], rows: [] };
  const headers = records[0].map(normalizeSheetHeader);
  return { headers, rows: records.slice(1) };
}

function makeEmptyLearnerRecord(email, name = '') {
  return {
    learner_email: email,
    name: name || email,
    student_id: null,
    status: null,
    contacts: [{ email, relationship: 'Learner', name: name || email }],
    contact_emails: [email],
  };
}

function addLearnerContact(record, email, relationship, name) {
  const normalized = normalizeLearnerEmail(email);
  if (!normalized) return;
  const existing = record.contacts.find((c) => c.email === normalized);
  if (existing) {
    if ((!existing.name || existing.name === existing.relationship) && name) existing.name = String(name).trim();
    return;
  }
  record.contacts.push({
    email: normalized,
    relationship,
    name: String(name || relationship).trim(),
  });
  if (!record.contact_emails.includes(normalized)) record.contact_emails.push(normalized);
}

function parseConsolidated(text) {
  const { headers, rows } = csvRows(text);
  if (!headers.length) return {};

  const emailIndexes = findHeaderIndexes(headers, ['email address', 'sst email']);
  if (!emailIndexes.length) {
    throw new Error('Consolidated sheet must contain an Email Address or SST Email column.');
  }

  // The Consolidated sheet is allowed to contain several complete student-data
  // blocks side-by-side. Each block starts with Email Address. Fields must be
  // read from the SAME block as that email; otherwise parent details/student ID
  // from another block can accidentally be attached to the wrong learner.
  const blockStarts = [...emailIndexes].sort((a, b) => a - b);
  const mapping = {};

  for (const cells of rows) {
    for (let b = 0; b < blockStarts.length; b += 1) {
      const start = blockStarts[b];
      const end = b + 1 < blockStarts.length ? blockStarts[b + 1] : headers.length;

      const emailIndex = findHeaderIndex(headers, ['email address', 'sst email'], start, end);
      if (emailIndex < 0) continue;

      const email = normalizeLearnerEmail(cells[emailIndex] || '');
      if (!email) continue;

      const nameIndex = findHeaderIndex(headers, ['full name (as per aadhar)', 'student name', 'name'], start, end);
      const studentIdIndex = findHeaderIndex(headers, ['student id', 'student. id', 'student  id'], start, end);
      const fatherNameIndex = findHeaderIndex(headers, ["father's name", 'father name'], start, end);
      const fatherEmailIndex = findHeaderIndex(headers, ["father's email id", 'father email'], start, end);
      const motherNameIndex = findHeaderIndex(headers, ["mother's name", 'mother name'], start, end);
      const motherEmailIndex = findHeaderIndex(headers, ["mother's email id", 'mother email'], start, end);
      const guardianNameIndex = findHeaderIndex(headers, ["local guardian's name", 'guardian name'], start, end);
      const guardianEmailIndex = findHeaderIndex(headers, ["local guardian's email id", 'local guardian email', 'guardian email'], start, end);

      const name = nameIndex >= 0 ? String(cells[nameIndex] || '').trim() : '';
      if (!mapping[email]) mapping[email] = makeEmptyLearnerRecord(email, name || email);
      const record = mapping[email];

      if (name && (!record.name || record.name === record.learner_email)) record.name = name;

      const studentId = studentIdIndex >= 0 ? String(cells[studentIdIndex] || '').trim() : '';
      if (studentId && !record.student_id) record.student_id = studentId;

      const fatherName = fatherNameIndex >= 0 ? String(cells[fatherNameIndex] || '').trim() : '';
      const fatherEmail = fatherEmailIndex >= 0 ? cells[fatherEmailIndex] : '';
      addLearnerContact(record, fatherEmail, 'Father', fatherName);

      const motherName = motherNameIndex >= 0 ? String(cells[motherNameIndex] || '').trim() : '';
      const motherEmail = motherEmailIndex >= 0 ? cells[motherEmailIndex] : '';
      addLearnerContact(record, motherEmail, 'Mother', motherName);

      const guardianName = guardianNameIndex >= 0 ? String(cells[guardianNameIndex] || '').trim() : '';
      const guardianEmail = guardianEmailIndex >= 0 ? cells[guardianEmailIndex] : '';
      addLearnerContact(record, guardianEmail, 'Guardian', guardianName);
    }
  }

  // Backward compatibility for a simple Name | SST Email sheet where the
  // name column occurs before the email column and therefore sits outside the
  // email block above.
  if (!Object.keys(mapping).length) {
    const nameIndex = findHeaderIndex(headers, ['name']);
    const emailIndex = findHeaderIndex(headers, ['sst email', 'email address']);
    if (emailIndex >= 0) {
      for (const cells of rows) {
        const email = normalizeLearnerEmail(cells[emailIndex] || '');
        if (!email) continue;
        const name = nameIndex >= 0 ? String(cells[nameIndex] || '').trim() : '';
        mapping[email] = makeEmptyLearnerRecord(email, name || email);
      }
    }
  }

  return mapping;
}

function buildContactLookup(mapping) {
  const lookup = {};
  for (const record of Object.values(mapping)) {
    for (const contact of record.contacts || []) {
      if (!lookup[contact.email]) {
        lookup[contact.email] = {
          ...record,
          relationship: contact.relationship,
          sender_name: contact.name,
          contacts: record.contacts,
          contact_emails: record.contact_emails,
        };
      }
    }
  }
  return lookup;
}

async function fetchGoogleSheetCsvByGid(gid) {
  const url =
    `https://docs.google.com/spreadsheets/d/${encodeURIComponent(LEARNER_SHEET_ID)}` +
    `/gviz/tq?tqx=out:csv&gid=${encodeURIComponent(gid)}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`Google Sheet returned HTTP ${response.status}`);
    return response.text();
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('Google Sheet request timed out after 8 seconds.');
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

async function loadLearnerMapping() {
  const now = Date.now();
  if (learnerSheetCache.loadedAt && now - learnerSheetCache.loadedAt < LEARNER_SHEET_CACHE_MS) {
    return learnerSheetCache.mapping;
  }

  try {
    const consolidatedText = await fetchGoogleSheetCsvByGid(LEARNER_SHEET_GID);
    if (/accounts\.google\.com|sign in to continue|request access|permission denied/i.test(consolidatedText)) {
      throw new Error('Google Sheet is not publicly readable. Share the sheet as Anyone with the link → Viewer.');
    }

    const mapping = parseConsolidated(consolidatedText);
    if (!Object.keys(mapping).length) throw new Error('No learner rows were found in Consolidated.');

    const contactLookup = buildContactLookup(mapping);
    learnerSheetCache = { loadedAt: now, mapping: contactLookup };
    console.log(`Loaded ${Object.keys(mapping).length} learner records from Consolidated using block-safe mapping.`);
    return contactLookup;
  } catch (err) {
    console.error('Learner Google Sheet lookup failed:', err);
    return learnerSheetCache.mapping || {};
  }
}

function normalizeLearnerEmail(value) {
  if (!value) return '';
  const m = /<([^>]+)>/.exec(String(value));
  let email = (m ? m[1] : String(value)).trim().toLowerCase().replace(/\s+/g, '');
  const at = email.indexOf('@');
  if (at > 0 && email.slice(at + 1).startsWith('ms.')) {
    email = email.slice(0, at + 1) + email.slice(at + 4);
  }
  return email;
}

function learnerRecord(mapping, value) {
  return mapping[normalizeLearnerEmail(value)] || null;
}

async function getVisibility(req, alias = 't') {
  return ticketVisibilitySql(req.user, alias, 'm');
}

function learnerIdentity(record) {
  if (!record) return '';
  return record.student_id || record.learner_email || '';
}

function buildLearnerCounts(rows, mapping) {
  const counts = new Map();
  for (const row of rows) {
    const sender = normalizeLearnerEmail(row.from_address);
    const record = mapping[sender] || null;
    const key = learnerIdentity(record) || sender;
    if (!key) continue;
    const current = counts.get(key) || { total: 0, open: 0, closed: 0, unassigned: 0, assigned: 0, replied: 0 };
    current.total += 1;
    if (row.status === 'closed') current.closed += 1;
    else current.open += 1;
    if (row.status === 'unassigned') current.unassigned += 1;
    else if (row.status === 'assigned') current.assigned += 1;
    else if (row.status === 'replied') current.replied += 1;
    counts.set(key, current);
  }
  return counts;
}

function learnerSla(tickets) {
  const eligible = tickets.filter((t) => t.first_received_at);
  let met = 0;
  const now = Date.now();
  for (const t of eligible) {
    const received = new Date(t.first_received_at).getTime();
    const firstReply = t.first_replied_at ? new Date(t.first_replied_at).getTime() : null;
    const resolution = t.closed_at ? new Date(t.closed_at).getTime() : (t.first_replied_at ? new Date(t.first_replied_at).getTime() : null);
    const firstOk = firstReply != null ? firstReply - received <= FIRST_REPLY_TARGET_H * 3600000 : now - received <= FIRST_REPLY_TARGET_H * 3600000;
    const resolutionOk = resolution != null ? resolution - received <= RESOLUTION_TARGET_H * 3600000 : now - received <= RESOLUTION_TARGET_H * 3600000;
    if (firstOk && resolutionOk) met += 1;
  }
  return {
    met,
    total: eligible.length,
    missed: eligible.length - met,
    percent: eligible.length ? Math.round((met / eligible.length) * 100) : null,
    first_response_target_hours: FIRST_REPLY_TARGET_H,
    resolution_target_hours: RESOLUTION_TARGET_H,
  };
}

async function logEvent(ticketId, actorId, eventType, detail) {
  await db
    .prepare(`INSERT INTO ticket_events (ticket_id, actor_id, event_type, detail) VALUES (?, ?, ?, ?)`)
    .run(ticketId, actorId, eventType, detail || null);
}

function serializeTicket(row) {
  return {
    ...row,
    tags: JSON.parse(row.tags || '[]'),
    is_automated: !!row.is_automated,
    // Per-ticket TAT, computed live from the same milestone timestamps the
    // aggregate Dashboard/My Stats KPIs use - so every individual ticket
    // shows its own turnaround time as soon as it has a first response
    // (sent via the tool OR detected from a direct reply in Gmail), without
    // waiting for/depending on the aggregate views.
    tat: computeTicketTat(row),
  };
}

async function getTicketOr404(req, res) {
  const ticket = await db.prepare('SELECT * FROM tickets WHERE id = ?').get(req.params.id);
  if (!ticket) {
    res.status(404).json({ error: 'Ticket not found' });
    return null;
  }
  return ticket;
}

// Non-admin ("agent") team members only ever get to see/act on tickets
// assigned to them - not the whole team's inbox - UNLESS they've been given
// "full access" to that specific mailbox (see the full_access column
// comment in db.js), in which case they see/act on every ticket in it, same
// as an admin would. Admins can see and touch everything *within their
// granted mailboxes* (mailbox_access is a separate, additional restriction
// from the admin/agent role - see services/mailboxAccess.js). Returns true
// (allowed) / false (should 403).
async function requireTicketAccess(req, res, ticket) {
  if (!(await canAccessTicket(req.user, ticket))) {
    res.status(403).json({ error: 'You do not have access to this ticket' });
    return false;
  }
  return true;
}

// GET /api/tickets - filterable list. Agents are hard-scoped to their own
// assigned tickets regardless of what filters they pass in.
router.get('/', async (req, res, next) => {
  try {
    await mergeTableReady;
    const { mailbox_id, assignee_id, status, automated, tag, q, learner, from_date, to_date } = req.query;

    const clauses = [];
    const params = [];
    const ticketScope = await ticketVisibilitySql(req.user, 't', 'm');

    // Date range filters by first_received_at (when the ticket originally
    // arrived), not received_at (which can move forward if the thread gets
    // follow-up messages) - so "tickets received between X and Y" stays
    // stable regardless of later back-and-forth. Postgres has no date()
    // function like SQLite - cast with ::date instead.
    if (from_date) {
      clauses.push('t.first_received_at::date >= ?::date');
      params.push(from_date);
    }
    if (to_date) {
      clauses.push('t.first_received_at::date <= ?::date');
      params.push(to_date);
    }

    if (req.user.role === 'admin' && assignee_id) {
      if (assignee_id === 'unassigned') {
        clauses.push('t.assignee_id IS NULL');
      } else {
        clauses.push('t.assignee_id = ?');
        params.push(assignee_id);
      }
    }

    clauses.push(ticketScope.sql.replace(/^AND\s+/, ''));
    params.push(...ticketScope.params);

    if (mailbox_id) {
      clauses.push('t.mailbox_id = ?');
      params.push(mailbox_id);
    }
    if (status) {
      clauses.push('t.status = ?');
      params.push(status);
    }
    if (automated === 'true') {
      clauses.push('t.is_automated = 1');
    } else if (automated === 'false') {
      clauses.push('t.is_automated = 0');
    }
    if (tag) {
      clauses.push('t.tags LIKE ?');
      params.push(`%"${tag}"%`);
    }
    if (q) {
      clauses.push('(t.subject LIKE ? OR t.from_address LIKE ? OR t.snippet LIKE ? OR t.body LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like, like);
    }

    // Learner filter searches the live Google Sheet mapping by learner name
    // or SST email, then limits tickets to the matching learner emails.
    // This is intentionally separate from the general ticket search so that
    // searching a learner name works even when that name is not stored in the
    // tickets table itself.
    if (learner) {
      const learnerMapping = await loadLearnerMapping();
      const needle = String(learner).trim().toLowerCase();
      const matchingEmails = [...new Set(Object.entries(learnerMapping)
        .filter(([email, record]) =>
          email.includes(needle) ||
          String(record.name || '').toLowerCase().includes(needle) ||
          String(record.student_id || '').toLowerCase().includes(needle)
        )
        .flatMap(([email, record]) => record.contact_emails || [email]))];

      if (!matchingEmails.length) {
        clauses.push('1 = 0');
      } else {
        const learnerClauses = [];
        for (const email of matchingEmails) {
          learnerClauses.push('(LOWER(TRIM(t.from_address)) = ? OR LOWER(TRIM(t.from_address)) LIKE ?)');
          params.push(email, `%<${email}>%`);
        }
        clauses.push(`(${learnerClauses.join(' OR ')})`);
      }
    }

    if (req.query.relationship) {
      const learnerMapping = await loadLearnerMapping();
      const relationship = String(req.query.relationship).trim().toLowerCase();
      const matchingEmails = Object.entries(learnerMapping)
        .filter(([, record]) => String(record.relationship || '').toLowerCase() === relationship)
        .map(([email]) => email);
      if (!matchingEmails.length) {
        clauses.push('1 = 0');
      } else {
        const relationshipClauses = matchingEmails.map(() => '(LOWER(TRIM(t.from_address)) = ? OR LOWER(TRIM(t.from_address)) LIKE ?)');
        for (const email of matchingEmails) params.push(email, `%<${email}>%`);
        clauses.push(`(${relationshipClauses.join(' OR ')})`);
      }
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await db
      .prepare(
        `SELECT t.*, CASE WHEN ${req.user.role === 'program_manager' ? 'TRUE' : 'FALSE'} AND t.referred_at IS NOT NULL
             THEN (SELECT email FROM mailboxes WHERE id = t.reply_mailbox_id) ELSE m.email END AS mailbox_email,
                tm.name AS assignee_name, mg.primary_ticket_id AS merged_into_ticket_id
         FROM tickets t
         LEFT JOIN mailboxes m ON m.id = t.mailbox_id
         LEFT JOIN team_members tm ON tm.id = t.assignee_id
         LEFT JOIN ticket_merges mg ON mg.secondary_ticket_id = t.id
         ${where}
         ORDER BY t.received_at DESC
         LIMIT 500`
      )
      .all(...params);

    const visibility = await getVisibility(req, 't');
    const learnerRows = await db
      .prepare(`SELECT t.from_address, t.status FROM tickets t LEFT JOIN mailboxes m ON m.id = t.mailbox_id WHERE t.is_automated = 0 ${visibility.sql}`)
      .all(...visibility.params);
    const learnerMapping = await loadLearnerMapping();
    const learnerCounts = buildLearnerCounts(learnerRows, learnerMapping);

    res.json({
      tickets: rows.map((row) => {
        const ticket = serializeTicket(row);
        const key = normalizeLearnerEmail(row.from_address);
        const mapping = learnerRecord(learnerMapping, row.from_address);
        const identity = learnerIdentity(mapping) || key;
        const counts = learnerCounts.get(identity) || { total: 0, open: 0, closed: 0, unassigned: 0, assigned: 0, replied: 0 };
        return {
          ...ticket,
          student_id: mapping ? mapping.student_id : null,
          learner_name: mapping ? mapping.name : null,
          learner_email: mapping ? mapping.learner_email : key || null,
          sender_relationship: mapping ? (mapping.relationship || 'Learner') : null,
          sender_name: mapping ? mapping.sender_name : null,
          learner_ticket_count: counts.total,
          learner_open_count: counts.open,
          merged_into_ticket_id: row.merged_into_ticket_id || null,
          is_merged: !!row.merged_into_ticket_id,
        };
      }),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/tickets/learner/:email - learner history and cross-mailbox summary
router.get('/learner/:email', async (req, res, next) => {
  try {
    await mergeTableReady;
    const requestedEmail = decodeURIComponent(req.params.email || '');
    const normalizedEmail = normalizeLearnerEmail(requestedEmail);
    if (!normalizedEmail) return res.status(400).json({ error: 'Learner email is required' });

    const learnerMapping = await loadLearnerMapping();
    const mapping = learnerMapping[normalizedEmail] || null;
    const learnerEmails = mapping ? (mapping.contact_emails || [mapping.learner_email]) : [normalizedEmail];

    const visibility = await getVisibility(req, 't');
    const senderClauses = learnerEmails.map(() => '(LOWER(TRIM(t.from_address)) = ? OR LOWER(TRIM(t.from_address)) LIKE ?)').join(' OR ');
    const senderParams = learnerEmails.flatMap((email) => [email, `%<${email}>%`]);
    const rows = await db
      .prepare(
        `SELECT t.*, CASE WHEN ${req.user.role === 'program_manager' ? 'TRUE' : 'FALSE'} AND t.referred_at IS NOT NULL
             THEN (SELECT email FROM mailboxes WHERE id = t.reply_mailbox_id) ELSE m.email END AS mailbox_email,
                tm.name AS assignee_name, mg.primary_ticket_id AS merged_into_ticket_id
         FROM tickets t
         LEFT JOIN mailboxes m ON m.id = t.mailbox_id
         LEFT JOIN team_members tm ON tm.id = t.assignee_id
         LEFT JOIN ticket_merges mg ON mg.secondary_ticket_id = t.id
         WHERE t.is_automated = 0
           AND (${senderClauses})
           ${visibility.sql}
         ORDER BY t.first_received_at DESC, t.received_at DESC`
      )
      .all(...senderParams, ...visibility.params);

    const tickets = rows.map((row) => ({
      ...serializeTicket(row),
      learner_email: mapping ? mapping.learner_email : normalizedEmail,
      student_id: mapping ? mapping.student_id : null,
      learner_name: mapping ? mapping.name : null,
      sender_relationship: mapping ? ((mapping.contacts || []).find((c) => c.email === normalizeLearnerEmail(row.from_address))?.relationship || 'Learner') : 'Learner',
      sender_name: mapping ? ((mapping.contacts || []).find((c) => c.email === normalizeLearnerEmail(row.from_address))?.name || mapping.name) : null,
    }));
    const byStatus = { unassigned: 0, assigned: 0, replied: 0, closed: 0 };
    const byMailbox = new Map();
    for (const t of tickets) {
      // A merged secondary remains part of the learner's total history, but
      // it is not counted again in the active status buckets.
      if (!t.merged_into_ticket_id && Object.prototype.hasOwnProperty.call(byStatus, t.status)) byStatus[t.status] += 1;
      const mailbox = t.mailbox_email || 'Unknown';
      byMailbox.set(mailbox, (byMailbox.get(mailbox) || 0) + 1);
    }

    const total = tickets.length;
    const merged = rows.filter((t) => t.merged_into_ticket_id).length;
    const closed = byStatus.closed;
    const open = Math.max(0, total - closed - merged);
    const sla = learnerSla(rows);

    res.json({
      learner: {
        email: mapping ? mapping.learner_email : (requestedEmail || normalizedEmail),
        student_id: mapping ? mapping.student_id : null,
        name: mapping ? mapping.name : null,
        status: mapping ? mapping.status : null,
        contacts: mapping ? mapping.contacts : [],
        father_name: mapping ? ((mapping.contacts || []).find((c) => String(c.relationship || '').toLowerCase() === 'father') || {}).name || null : null,
        father_email: mapping ? ((mapping.contacts || []).find((c) => String(c.relationship || '').toLowerCase() === 'father') || {}).email || null : null,
        mother_name: mapping ? ((mapping.contacts || []).find((c) => String(c.relationship || '').toLowerCase() === 'mother') || {}).name || null : null,
        mother_email: mapping ? ((mapping.contacts || []).find((c) => String(c.relationship || '').toLowerCase() === 'mother') || {}).email || null : null,
        guardian_name: mapping ? ((mapping.contacts || []).find((c) => String(c.relationship || '').toLowerCase().includes('guardian')) || {}).name || null : null,
        guardian_email: mapping ? ((mapping.contacts || []).find((c) => String(c.relationship || '').toLowerCase().includes('guardian')) || {}).email || null : null,
      },
      counts: {
        total,
        open,
        closed,
        unassigned: byStatus.unassigned,
        first_response_pending: byStatus.assigned,
        replied: byStatus.replied,
        merged,
      },
      sla,
      by_status: byStatus,
      by_mailbox: [...byMailbox.entries()].map(([mailbox, count]) => ({ mailbox, count })),
      tickets,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/tickets/learner/:email/merge - merge two or more tickets for one learner.
// Admin-only. The primary ticket remains the working ticket; secondary tickets
// are linked to it and remain intact for audit/SLA/history purposes.
router.post('/learner/:email/merge', async (req, res, next) => {
  try {
    await mergeTableReady;
    if (!req.user.is_admin) return res.status(403).json({ error: 'Only admins can merge tickets' });

    const requestedEmail = decodeURIComponent(req.params.email || '');
    const normalizedEmail = normalizeLearnerEmail(requestedEmail);
    const ids = [...new Set((Array.isArray(req.body && req.body.ticket_ids) ? req.body.ticket_ids : []).map(Number).filter(Number.isInteger))];
    const primaryId = Number(req.body && req.body.primary_ticket_id);

    if (!normalizedEmail) return res.status(400).json({ error: 'Learner email is required' });
    if (ids.length < 2) return res.status(400).json({ error: 'Select at least two tickets to merge' });
    if (!ids.includes(primaryId)) return res.status(400).json({ error: 'Primary ticket must be one of the selected tickets' });

    const visibility = await getVisibility(req, 't');
    const placeholders = ids.map(() => '?').join(',');
    const rows = await db.prepare(
      `SELECT t.*, mg.primary_ticket_id AS merged_into_ticket_id
       FROM tickets t
       LEFT JOIN mailboxes m ON m.id = t.mailbox_id
       LEFT JOIN ticket_merges mg ON mg.secondary_ticket_id = t.id
       WHERE t.id IN (${placeholders}) AND t.is_automated = 0 ${visibility.sql}`
    ).all(...ids, ...visibility.params);

    if (rows.length !== ids.length) return res.status(403).json({ error: 'One or more selected tickets are not accessible' });
    const mergeMapping = await loadLearnerMapping();
    const requestedRecord = mergeMapping[normalizedEmail] || null;
    const requestedIdentity = learnerIdentity(requestedRecord) || normalizedEmail;
    if (rows.some((t) => {
      const record = mergeMapping[normalizeLearnerEmail(t.from_address)] || null;
      return (learnerIdentity(record) || normalizeLearnerEmail(t.from_address)) !== requestedIdentity;
    })) {
      return res.status(400).json({ error: 'All selected tickets must belong to the same learner' });
    }
    if (rows.some((t) => t.merged_into_ticket_id)) {
      return res.status(400).json({ error: 'One or more selected tickets is already merged into another ticket' });
    }

    const secondaryRows = rows.filter((t) => Number(t.id) !== primaryId);
    for (const secondary of secondaryRows) {
      await db.prepare(
        `INSERT INTO ticket_merges (secondary_ticket_id, primary_ticket_id, merged_by, merged_at)
         VALUES (?, ?, ?, datetime('now'))`
      ).run(secondary.id, primaryId, req.user.id);
      await logEvent(secondary.id, req.user.id, 'ticket_merged', `Merged into ticket #${primaryId}`);
      await logEvent(primaryId, req.user.id, 'ticket_merge_added', `Merged ticket #${secondary.id}`);
    }

    res.json({
      primary_ticket_id: primaryId,
      merged_ticket_ids: secondaryRows.map((t) => t.id),
      message: `Merged ${ids.length} tickets into ticket #${primaryId}`,
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/tickets/:id - full detail incl. event history
router.get('/:id', async (req, res, next) => {
  try {
    const ticket = await getTicketOr404(req, res);
    if (!ticket) return;
    if (!(await requireTicketAccess(req, res, ticket))) return;

    const mailbox = await db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(ticket.mailbox_id);
    // Note: a whole email thread now maps to a single ticket row (see
    // services/poller.js), so there's no separate "sibling tickets" concept
    // any more - new messages in the thread show up in the events/history list
    // below (thread_new_message / thread_reopened) instead.
    let events = await db
      .prepare(
        `SELECT e.*, tm.name AS actor_name FROM ticket_events e LEFT JOIN team_members tm ON tm.id = e.actor_id WHERE e.ticket_id = ? ORDER BY e.created_at`
      )
      .all(ticket.id);

    // Full conversation thread, oldest first - see the ticket_messages
    // table comment in db.js. Tickets created before this feature shipped
    // won't have any rows here (only tickets.body, which is still kept as a
    // fallback - see the frontend's ticket detail rendering).
    let messages = await db
      .prepare(`SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY sent_at`)
      .all(ticket.id);
    const replyMailbox = ticket.reply_mailbox_id
      ? await db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(ticket.reply_mailbox_id)
      : null;
    let privateAddress = null;
    if (req.user.role === 'program_manager' || (ticket.referred_at && req.user.role === 'admin')) {
      const director = await db.prepare("SELECT email FROM mailboxes WHERE mailbox_type = 'director_office' LIMIT 1").get();
      privateAddress = director && director.email;
      if (privateAddress) {
        const redact = (value) => String(value || '').split(',').map((part) => part.trim())
          .filter((part) => !part.toLowerCase().includes(privateAddress.toLowerCase())).join(', ');
        const scrubAddress = (value) => String(value || '').replace(new RegExp(privateAddress.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), 'Director Office');
        messages = messages.map((message) => ({
          ...message,
          from_address: scrubAddress(message.from_address),
          to_address: redact(message.to_address),
          cc_address: redact(message.cc_address),
        }));
        events = events.map((event) => ({ ...event, detail: scrubAddress(event.detail) }));
      }
    }

    await mergeTableReady;
    const mergeInfoAll = await db.prepare(
      `SELECT mg.primary_ticket_id, mg.secondary_ticket_id, mg.merged_at, tm.name AS merged_by_name
       FROM ticket_merges mg
       LEFT JOIN team_members tm ON tm.id = mg.merged_by
       WHERE mg.primary_ticket_id = ? OR mg.secondary_ticket_id = ?
       ORDER BY mg.merged_at`
    ).all(ticket.id, ticket.id);
    const mergeInfo = [];
    for (const item of mergeInfoAll) {
      const relatedId = Number(item.primary_ticket_id) === Number(ticket.id) ? item.secondary_ticket_id : item.primary_ticket_id;
      const relatedTicket = await db.prepare('SELECT * FROM tickets WHERE id = ?').get(relatedId);
      if (relatedTicket && await canAccessTicket(req.user, relatedTicket)) mergeInfo.push(item);
    }

    const mergedChildren = mergeInfo
      .filter((m) => Number(m.primary_ticket_id) === Number(ticket.id))
      .map((m) => Number(m.secondary_ticket_id));

    let mergedTickets = [];
    let mergedMessages = [];
    if (mergedChildren.length) {
      const ph = mergedChildren.map(() => '?').join(',');
      mergedTickets = await db.prepare(
        `SELECT t.*, CASE WHEN ${req.user.role === 'program_manager' ? 'TRUE' : 'FALSE'} AND t.referred_at IS NOT NULL
             THEN (SELECT email FROM mailboxes WHERE id = t.reply_mailbox_id) ELSE m.email END AS mailbox_email,
                tm.name AS assignee_name
         FROM tickets t
         LEFT JOIN mailboxes m ON m.id = t.mailbox_id
         LEFT JOIN team_members tm ON tm.id = t.assignee_id
         WHERE t.id IN (${ph}) ORDER BY t.first_received_at, t.received_at`
      ).all(...mergedChildren);
      const accessibleChildren = [];
      for (const child of mergedTickets) {
        if (await canAccessTicket(req.user, child)) accessibleChildren.push(child.id);
      }
      mergedTickets = mergedTickets.filter((child) => accessibleChildren.includes(child.id));
      if (accessibleChildren.length) {
        const accessiblePh = accessibleChildren.map(() => '?').join(',');
        mergedMessages = await db.prepare(
          `SELECT * FROM ticket_messages WHERE ticket_id IN (${accessiblePh}) ORDER BY sent_at`
        ).all(...accessibleChildren);
      }
    }
    if (privateAddress) {
      const scrubAddress = (value) => String(value || '').replace(new RegExp(privateAddress.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), 'Director Office');
      const redact = (value) => String(value || '').split(',').map((part) => part.trim())
        .filter((part) => !part.toLowerCase().includes(privateAddress.toLowerCase())).join(', ');
      mergedMessages = mergedMessages.map((message) => ({
        ...message,
        from_address: scrubAddress(message.from_address),
        to_address: redact(message.to_address),
        cc_address: redact(message.cc_address),
      }));
    }

    res.json({
      ticket: serializeTicket(ticket),
      mailbox_email: ticket.referred_at && req.user.role === 'program_manager'
        ? (replyMailbox ? replyMailbox.email : null)
        : (mailbox ? mailbox.email : null),
      reply_mailbox_email: ticket.referred_at
        ? (replyMailbox ? replyMailbox.email : null)
        : (mailbox ? mailbox.email : null),
      events,
      messages,
      merge_info: mergeInfo,
      merged_tickets: mergedTickets.map(serializeTicket),
      merged_messages: mergedMessages,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/tickets/:id/refer - director transfers a private ticket into the
// Student Alerts queue. The original ticket and message history stay intact.
router.post('/:id/refer', async (req, res, next) => {
  try {
    if (req.user.role !== 'super_admin') return res.status(403).json({ error: 'Only the super admin can refer director tickets' });
    const ticket = await getTicketOr404(req, res);
    if (!ticket) return;
    if (!(await requireTicketAccess(req, res, ticket))) return;
    if (ticket.referred_at) return res.status(409).json({ error: 'This ticket has already been referred' });
    const mailbox = await db.prepare("SELECT * FROM mailboxes WHERE mailbox_type = 'student_alerts' LIMIT 1").get();
    if (!mailbox || !mailbox.refresh_token) return res.status(400).json({ error: 'Connect and label the Student Alerts mailbox before referring tickets' });
    const sourceMailbox = await db.prepare('SELECT mailbox_type FROM mailboxes WHERE id = ?').get(ticket.mailbox_id);
    if (!sourceMailbox || sourceMailbox.mailbox_type !== 'director_office') return res.status(400).json({ error: 'Only director office tickets can be referred' });
    await db.prepare(`UPDATE tickets SET referred_at = datetime('now'), referred_by = ?, reply_mailbox_id = ?, assignee_id = NULL, status = 'unassigned', updated_at = datetime('now') WHERE id = ?`)
      .run(req.user.id, mailbox.id, ticket.id);
    await logEvent(ticket.id, req.user.id, 'director_referred_to_team', `Referred to Student Alerts (${mailbox.email})`);
    res.json({ ok: true, ticket_id: ticket.id });
  } catch (err) { next(err); }
});

// Assignment belongs to the team admin; directors retain the private queue.
router.patch('/:id/assign', async (req, res, next) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Only admins can assign tickets' });
    const ticket = await getTicketOr404(req, res);
    if (!ticket) return;
    if (!(await requireTicketAccess(req, res, ticket))) return;

    const { assignee_id } = req.body || {};
    if (assignee_id) {
      const member = await db.prepare('SELECT * FROM team_members WHERE id = ?').get(assignee_id);
      if (!member || member.role !== 'program_manager') return res.status(400).json({ error: 'Choose a program manager' });
      if (!(await canAccessTicket(member, { ...ticket, assignee_id: member.id }))) {
        return res.status(400).json({ error: "That program manager doesn't have access to this mailbox" });
      }
    }

    const newStatus = assignee_id ? 'assigned' : ticket.status === 'assigned' ? 'unassigned' : ticket.status;

    // assigned_at is a TAT milestone: only ever set on the *first* assignment,
    // so reassigning a ticket later doesn't reset "time to first response".
    // The bare `? IS NOT NULL` check below needs an explicit ::int cast -
    // Postgres can't infer a type for a standalone parameter used only in an
    // IS NOT NULL check (error 42P18 "could not determine data type of
    // parameter"), unlike SQLite which never cared about param types.
    await db
      .prepare(
        `UPDATE tickets
         SET assignee_id = ?, status = ?, assigned_at = COALESCE(assigned_at, CASE WHEN ?::int IS NOT NULL THEN datetime('now') END), updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(assignee_id || null, newStatus, assignee_id || null, ticket.id);

    await logEvent(
      ticket.id,
      req.user.id,
      'assign',
      assignee_id ? `Assigned to member #${assignee_id}` : 'Unassigned'
    );

    const updated = await db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id);
    res.json({ ticket: serializeTicket(updated) });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/tickets/:id/status - manual status change (e.g. close)
router.patch('/:id/status', async (req, res, next) => {
  try {
    const ticket = await getTicketOr404(req, res);
    if (!ticket) return;
    if (!(await requireTicketAccess(req, res, ticket))) return;

    const { status } = req.body || {};
    const allowed = ['unassigned', 'assigned', 'replied', 'closed'];
    if (!allowed.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${allowed.join(', ')}` });
    }

    // closed_at is a TAT milestone: only set the first time a ticket is closed.
    await db
      .prepare(
        `UPDATE tickets
         SET status = ?, closed_at = COALESCE(closed_at, CASE WHEN ? = 'closed' THEN datetime('now') END), updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(status, status, ticket.id);
    await logEvent(ticket.id, req.user.id, 'status_change', `Status set to ${status}`);

    const updated = await db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id);
    res.json({ ticket: serializeTicket(updated) });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/tickets/:id/tags
router.patch('/:id/tags', async (req, res, next) => {
  try {
    const ticket = await getTicketOr404(req, res);
    if (!ticket) return;
    if (!(await requireTicketAccess(req, res, ticket))) return;

    const { tags } = req.body || {};
    if (!Array.isArray(tags) || !tags.every((t) => typeof t === 'string')) {
      return res.status(400).json({ error: 'tags must be an array of strings' });
    }
    const clean = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];

    await db
      .prepare(`UPDATE tickets SET tags = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(JSON.stringify(clean), ticket.id);
    await logEvent(ticket.id, req.user.id, 'tags_change', clean.join(', '));

    const updated = await db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id);
    res.json({ ticket: serializeTicket(updated) });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/tickets/:id/office-hours - sets (or clears) a scheduled
// office-hours slot for this ticket. Body: { office_hours_at: <ISO string
// or null> }. Setting a non-null value also adds an "office-hours" tag
// (if not already present) so it's visible/filterable the same way any
// other tag is, alongside the actual timestamp for later display/sorting.
router.patch('/:id/office-hours', async (req, res, next) => {
  try {
    const ticket = await getTicketOr404(req, res);
    if (!ticket) return;
    if (!(await requireTicketAccess(req, res, ticket))) return;

    const { office_hours_at } = req.body || {};
    let parsed = null;
    if (office_hours_at !== null && office_hours_at !== undefined) {
      parsed = new Date(office_hours_at);
      if (Number.isNaN(parsed.getTime())) {
        return res.status(400).json({ error: 'office_hours_at must be a valid date/time or null' });
      }
    }

    let tags = JSON.parse(ticket.tags || '[]');
    if (parsed && !tags.some((t) => t.toLowerCase() === 'office-hours')) {
      tags = [...tags, 'office-hours'];
    }

    await db
      .prepare(
        `UPDATE tickets SET office_hours_at = ?, tags = ?, updated_at = datetime('now') WHERE id = ?`
      )
      .run(parsed ? parsed.toISOString() : null, JSON.stringify(tags), ticket.id);

    await logEvent(
      ticket.id,
      req.user.id,
      'office_hours_set',
      parsed ? `Office hours slot set to ${parsed.toISOString()}` : 'Office hours slot cleared'
    );

    const updated = await db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id);
    res.json({ ticket: serializeTicket(updated) });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/tickets/:id/automated - manual override of the auto heuristic.
// Setting this always sets automated_source='manual', so it sticks
// regardless of what the heuristic would have said.
router.patch('/:id/automated', async (req, res, next) => {
  try {
    const ticket = await getTicketOr404(req, res);
    if (!ticket) return;
    if (!(await requireTicketAccess(req, res, ticket))) return;

    const { is_automated, reason } = req.body || {};
    if (typeof is_automated !== 'boolean') {
      return res.status(400).json({ error: 'is_automated must be a boolean' });
    }

    await db
      .prepare(
        `UPDATE tickets SET is_automated = ?, automated_source = 'manual', automated_reason = ?, updated_at = datetime('now') WHERE id = ?`
      )
      .run(is_automated ? 1 : 0, reason || `Manually set by ${req.user.name}`, ticket.id);

    await logEvent(
      ticket.id,
      req.user.id,
      'automated_toggle',
      `Set is_automated=${is_automated} (manual override)`
    );

    const updated = await db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id);
    res.json({ ticket: serializeTicket(updated) });
  } catch (err) {
    next(err);
  }
});

// Splits a comma-separated recipient field from the reply composer into a
// clean array of addresses, dropping anything blank.
function splitAddresses(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value)
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

// POST /api/tickets/:id/reply - send a real reply through Gmail, threaded.
// Body: { bodyText, bodyHtml, to, cc, bcc }. to/cc/bcc are comma-separated
// strings (or arrays) of addresses from the Reply/Reply All composer - see
// public/app.js. `to` defaults to the original sender if omitted, so a bare
// { bodyText } request still works the way a plain "Reply" always did.
router.post('/:id/reply', async (req, res, next) => {
  try {
    const ticket = await getTicketOr404(req, res);
    if (!ticket) return;
    if (!(await requireTicketAccess(req, res, ticket))) return;

    const { bodyText, bodyHtml, to, cc, bcc } = req.body || {};
    if (!bodyText || !bodyText.trim()) {
      return res.status(400).json({ error: 'Reply body is required' });
    }

    const replyMailboxId = ticket.referred_at ? ticket.reply_mailbox_id : ticket.mailbox_id;
    const mailbox = replyMailboxId ? await db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(replyMailboxId) : null;
    if (!mailbox || !mailbox.refresh_token) {
      return res.status(400).json({ error: 'Reply mailbox is not connected' });
    }

    const adapter = PROVIDERS[mailbox.provider];
    if (!adapter) return res.status(500).json({ error: `No adapter for provider ${mailbox.provider}` });
    const mailboxThread = await db.prepare(
      'SELECT gmail_thread_id FROM ticket_thread_links WHERE ticket_id = ? AND mailbox_id = ? LIMIT 1'
    ).get(ticket.id, mailbox.id);

    // Reply-to address: prefer the From header of the original message,
    // unless the composer explicitly provided recipients (Reply/Reply All).
    const toMatch = /<([^>]+)>/.exec(ticket.from_address || '');
    const defaultTo = toMatch ? toMatch[1] : ticket.from_address;
    const toList = splitAddresses(to);
    const ccList = splitAddresses(cc);
    const bccList = splitAddresses(bcc);
    if (toList.length === 0 && defaultTo) toList.push(defaultTo);
    if (toList.length === 0) {
      return res.status(400).json({ error: 'At least one To recipient is required' });
    }

    // Once referred, the director mailbox must not be copied into the team
    // conversation, and the program manager must never send from it.
    if (ticket.referred_at) {
      const director = await db.prepare("SELECT lower(email) AS email FROM mailboxes WHERE mailbox_type = 'director_office' LIMIT 1").get();
      const directorEmail = director && director.email;
      const allRecipients = [...toList, ...ccList, ...bccList].map((value) => {
        const match = /<([^>]+)>/.exec(value);
        return (match ? match[1] : value).trim().toLowerCase();
      });
      if (directorEmail && allRecipients.includes(directorEmail)) {
        return res.status(400).json({ error: 'Referred tickets cannot include the director mailbox as a recipient' });
      }
      if (mailbox.mailbox_type !== 'student_alerts' && mailbox.mailbox_type !== 'team') {
        return res.status(400).json({ error: 'Referred tickets must be replied to from Student Alerts' });
      }
    }

    try {
      const sent = await adapter.sendReply(mailbox, {
        // A handoff starts a new Gmail thread in Student Alerts. Preserve
        // RFC reply headers for context, then link the new thread to the
        // existing ticket so student follow-ups continue here.
        threadId: ticket.referred_at
          ? (ticket.reply_gmail_thread_id || undefined)
          : (mailboxThread ? mailboxThread.gmail_thread_id : (Number(ticket.mailbox_id) === Number(mailbox.id) ? ticket.gmail_thread_id : undefined)),
        messageIdHeader: ticket.message_id_header,
        to: toList,
        cc: ccList,
        bcc: bccList,
        subject: ticket.subject,
        bodyText,
        bodyHtml,
      });

      if (sent && sent.threadId) {
        await linkThread(ticket.id, mailbox.id, sent.threadId);
        if (ticket.referred_at) {
          await db.prepare('UPDATE tickets SET reply_gmail_thread_id = COALESCE(reply_gmail_thread_id, ?) WHERE id = ?')
            .run(sent.threadId, ticket.id);
        }
      }

      await db
        .prepare(
          `UPDATE tickets SET status = 'replied', last_reply_mode = 'sent', first_replied_at = COALESCE(first_replied_at, datetime('now')), updated_at = datetime('now') WHERE id = ?`
        )
        .run(ticket.id);
      await logEvent(ticket.id, req.user.id, 'reply_sent', `Sent via ${mailbox.email}`);

      await recordMessage(ticket.id, {
        gmailMessageId: sent && sent.id,
        direction: 'outbound',
        fromAddress: mailbox.email,
        toAddress: toList.join(', '),
        ccAddress: ccList.join(', '),
        body: bodyText,
        bodyHtml: bodyHtml || null,
        sentAt: new Date().toISOString(),
      });

      const updated = await db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id);
      res.json({ ticket: serializeTicket(updated) });
    } catch (err) {
      console.error('[tickets] reply send failed:', err);
      res.status(502).json({ error: `Failed to send reply: ${err.message}` });
    }
  } catch (err) {
    next(err);
  }
});

// POST /api/tickets/:id/mark-replied-externally
router.post('/:id/mark-replied-externally', async (req, res, next) => {
  try {
    const ticket = await getTicketOr404(req, res);
    if (!ticket) return;
    if (!(await requireTicketAccess(req, res, ticket))) return;

    await db
      .prepare(
        `UPDATE tickets SET status = 'replied', last_reply_mode = 'external', first_replied_at = COALESCE(first_replied_at, datetime('now')), updated_at = datetime('now') WHERE id = ?`
      )
      .run(ticket.id);
    await logEvent(ticket.id, req.user.id, 'reply_marked_external', 'Marked replied externally (no email sent)');

    const updated = await db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id);
    res.json({ ticket: serializeTicket(updated) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
