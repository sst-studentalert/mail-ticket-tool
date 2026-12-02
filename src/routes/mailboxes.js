const express = require('express');
const db = require('../db');
const requireAuth = require('../middleware/requireAuth');
const requireAdminOrSuperAdmin = require('../middleware/requireAdminOrSuperAdmin');
const { pollAllMailboxes } = require('../services/poller');

const router = express.Router();
router.use(requireAuth);

function publicMailbox(row) {
  const { refresh_token, access_token, ...rest } = row;
  return { ...rest, connected: !!refresh_token };
}

router.get('/', async (req, res, next) => {
  try {
    const rows = req.user.role === 'super_admin'
      ? await db.prepare('SELECT * FROM mailboxes ORDER BY email').all()
      : await db.prepare("SELECT * FROM mailboxes WHERE mailbox_type IN ('team','student_alerts') ORDER BY email").all();
    res.json({ mailboxes: rows.map(publicMailbox) });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', requireAdminOrSuperAdmin, async (req, res, next) => {
  try {
    const { id } = req.params;
    const mailbox = await db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(id);
    if (!mailbox) return res.status(404).json({ error: 'Mailbox not found' });
    if (req.user.role !== 'super_admin' && !['team', 'student_alerts'].includes(mailbox.mailbox_type)) {
      return res.status(403).json({ error: 'Only the super admin can manage director or unclassified mailboxes' });
    }

    // Disconnect (clear tokens) rather than hard-delete, so ticket history /
    // foreign keys stay intact and it can be reconnected later.
    await db
      .prepare(
        `UPDATE mailboxes SET refresh_token = NULL, access_token = NULL, token_expiry = NULL, status = 'disconnected', updated_at = datetime('now') WHERE id = ?`
      )
      .run(id);

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Manual "poll now" button for the Mailboxes admin page - runs the exact
// same pollAllMailboxes() pass the Vercel Cron Job / CRON_SECRET-gated
// /api/cron/poll endpoint uses, but gated by the normal admin session
// instead, so there's no need to go find/paste CRON_SECRET into curl just to
// force an immediate check (e.g. right after connecting a mailbox or
// resetting a checkpoint).
router.post('/poll-now', requireAdminOrSuperAdmin, async (req, res, next) => {
  try {
    await pollAllMailboxes();
    res.json({ ok: true, polledAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
});

// Mailbox classification controls which role can see tickets from an inbox.
// Only the super admin can change it, so an admin cannot relabel the private
// director inbox as a team mailbox and expose its existing tickets.
router.patch('/:id/type', async (req, res, next) => {
  try {
    if (!req.user || req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only the super admin can classify mailboxes' });
    }
    const { mailbox_type } = req.body || {};
    if (!['unclassified', 'team', 'student_alerts', 'director_office'].includes(mailbox_type)) {
      return res.status(400).json({ error: 'mailbox_type must be unclassified, team, student_alerts, or director_office' });
    }
    const mailbox = await db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(req.params.id);
    if (!mailbox) return res.status(404).json({ error: 'Mailbox not found' });

    if (mailbox.mailbox_type === 'director_office' && mailbox_type !== 'director_office') {
      const privateTickets = await db.prepare('SELECT COUNT(*) AS c FROM tickets WHERE mailbox_id = ?').get(mailbox.id);
      if (Number(privateTickets.c) > 0) {
        return res.status(409).json({ error: 'This mailbox has director tickets. Reclassifying it could expose private email, so its role is locked.' });
      }
    }
    if (mailbox_type === 'unclassified') {
      const activeReferrals = await db.prepare('SELECT COUNT(*) AS c FROM tickets WHERE reply_mailbox_id = ? AND referred_at IS NOT NULL').get(mailbox.id);
      if (Number(activeReferrals.c) > 0) {
        return res.status(409).json({ error: 'This mailbox is used for referred tickets and cannot be unclassified yet.' });
      }
    }

    if (mailbox_type === 'student_alerts') {
      const other = await db.prepare("SELECT id FROM mailboxes WHERE mailbox_type = 'student_alerts' AND id <> ? LIMIT 1").get(req.params.id);
      if (other) return res.status(409).json({ error: 'Only one Student Alerts reply mailbox can be selected' });
    }
    if (mailbox_type === 'director_office') {
      const other = await db.prepare("SELECT id FROM mailboxes WHERE mailbox_type = 'director_office' AND id <> ? LIMIT 1").get(req.params.id);
      if (other) return res.status(409).json({ error: 'Only one director mailbox can be selected' });
    }

    await db.prepare('UPDATE mailboxes SET mailbox_type = ?, updated_at = datetime(\'now\') WHERE id = ?')
      .run(mailbox_type, req.params.id);
    const updated = await db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(req.params.id);
    res.json({ mailbox: publicMailbox(updated) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
