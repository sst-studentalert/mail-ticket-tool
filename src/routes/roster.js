// Team roster admin: add/remove team members. Reading the roster (needed to
// populate assignee dropdowns/names) is open to any logged-in member;
// adding/removing members is admin-only.
const express = require('express');
const db = require('../db');
const requireAuth = require('../middleware/requireAuth');
const requireAdminOrSuperAdmin = require('../middleware/requireAdminOrSuperAdmin');
const { hashPassword, publicUser } = require('../services/auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res, next) => {
  try {
    const rows = await db.prepare('SELECT * FROM team_members ORDER BY name').all();
    const access = await db.prepare('SELECT team_member_id, mailbox_id, full_access FROM mailbox_access').all();
    const accessByMember = new Map();
    const fullAccessByMember = new Map();
    for (const row of access) {
      if (!accessByMember.has(row.team_member_id)) accessByMember.set(row.team_member_id, []);
      accessByMember.get(row.team_member_id).push(row.mailbox_id);
      if (row.full_access) {
        if (!fullAccessByMember.has(row.team_member_id)) fullAccessByMember.set(row.team_member_id, []);
        fullAccessByMember.get(row.team_member_id).push(row.mailbox_id);
      }
    }
    // mailbox_ids: [] means unrestricted (sees every mailbox) - see the
    // mailbox_access table comment in db.js. full_access_mailbox_ids is the
    // subset of those where the member sees every ticket in the mailbox, not
    // just ones assigned to them (see full_access column comment in db.js).
    // Included for every member (not just admins) so the Team page can
    // show/edit it for anyone.
    res.json({
      members: rows.map((r) => ({
        ...publicUser(r),
        mailbox_ids: accessByMember.get(r.id) || [],
        full_access_mailbox_ids: fullAccessByMember.get(r.id) || [],
      })),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/', requireAdminOrSuperAdmin, async (req, res, next) => {
  try {
    const { name, email, password } = req.body || {};
    const requestedRole = req.body && req.body.role;
    const role = requestedRole || ((req.body && req.body.is_admin) ? 'admin' : 'program_manager');
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'name, email, and password are required' });
    }
    if (!['program_manager', 'admin', 'super_admin'].includes(role)) {
      return res.status(400).json({ error: 'role must be program_manager, admin, or super_admin' });
    }
    if (role === 'super_admin') {
      const existingSuperAdmin = await db.prepare("SELECT id FROM team_members WHERE role = 'super_admin' LIMIT 1").get();
      if (existingSuperAdmin) return res.status(409).json({ error: 'A super admin account already exists' });
    }
    const existing = await db.prepare('SELECT id FROM team_members WHERE lower(email) = lower(?)').get(email);
    if (existing) {
      return res.status(409).json({ error: 'A team member with that email already exists' });
    }

    const hash = hashPassword(password);
    const info = await db
      .prepare('INSERT INTO team_members (name, email, password_hash, is_admin, role) VALUES (?, ?, ?, ?, ?) RETURNING id')
      .run(name, email, hash, role === 'admin' ? 1 : 0, role);

    const created = await db.prepare('SELECT * FROM team_members WHERE id = ?').get(info.lastInsertRowid);
    res.status(201).json({ member: publicUser(created) });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/roster/:id - edit a team member.
// - Admins can edit anyone: name, email, is_admin, and optionally reset the
//   password.
// - Non-admins can only edit their OWN name and/or password (not email or
//   is_admin) - simple self-service so someone can fix a typo'd name or
//   change their own password without needing an admin to do it for them.
router.patch('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const member = await db.prepare('SELECT * FROM team_members WHERE id = ?').get(id);
    if (!member) return res.status(404).json({ error: 'Team member not found' });
    if (member.role === 'super_admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only a super admin can edit the super admin account' });
    }

    const isSelf = Number(id) === req.user.id;
    if (!['admin', 'super_admin'].includes(req.user.role) && !isSelf) {
      return res.status(403).json({ error: 'Admin access required' });
    }

    const { name, email, password } = req.body || {};
    const requestedRole = req.body && req.body.role;
    const role = requestedRole !== undefined
      ? requestedRole
      : (req.body && req.body.is_admin !== undefined
        ? (req.body.is_admin ? 'admin' : 'program_manager')
        : undefined);
    const fields = [];
    const values = [];

    if (name !== undefined) {
      if (!name.trim()) return res.status(400).json({ error: 'Name cannot be empty' });
      fields.push('name = ?');
      values.push(name.trim());
    }

    if (email !== undefined) {
      if (!['admin', 'super_admin'].includes(req.user.role)) {
        return res.status(403).json({ error: 'Only an admin can change email addresses' });
      }
      if (!email.trim()) return res.status(400).json({ error: 'Email cannot be empty' });
      const existing = await db
        .prepare('SELECT id FROM team_members WHERE lower(email) = lower(?) AND id != ?')
        .get(email, id);
      if (existing) return res.status(409).json({ error: 'A team member with that email already exists' });
      fields.push('email = ?');
      values.push(email.trim());
    }

    if (role !== undefined) {
      if (!['program_manager', 'admin', 'super_admin'].includes(role)) {
        return res.status(400).json({ error: 'role must be program_manager, admin, or super_admin' });
      }
      if (!['admin', 'super_admin'].includes(req.user.role)) {
        return res.status(403).json({ error: 'Only an admin can change roles' });
      }
      if (member.role === 'super_admin' && req.user.role !== 'super_admin') {
        return res.status(403).json({ error: 'Only a super admin can change the super admin account' });
      }
      if (role === 'super_admin') {
        const existingSuperAdmin = await db.prepare("SELECT id FROM team_members WHERE role = 'super_admin' AND id <> ? LIMIT 1").get(id);
        if (existingSuperAdmin) return res.status(409).json({ error: 'A super admin account already exists' });
      }
      if (isSelf && req.user.role === 'admin' && role !== 'admin') {
        return res.status(400).json({ error: "You can't change your own admin role while logged in as it." });
      }
      if (isSelf && req.user.role === 'super_admin' && role !== 'super_admin') {
        return res.status(400).json({ error: "You can't change your own super admin role while logged in as it." });
      }
      fields.push('role = ?');
      values.push(role);
      fields.push('is_admin = ?');
      values.push(role === 'admin' ? 1 : 0);
    }

    if (password !== undefined) {
      if (!password || password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters' });
      }
      fields.push('password_hash = ?');
      values.push(hashPassword(password));
    }

    if (!fields.length) {
      return res.status(400).json({ error: 'Nothing to update' });
    }

    values.push(id);
    await db
      .prepare(`UPDATE team_members SET ${fields.join(', ')}, updated_at = datetime('now') WHERE id = ?`)
      .run(...values);

    const updated = await db.prepare('SELECT * FROM team_members WHERE id = ?').get(id);
    res.json({ member: publicUser(updated) });
  } catch (err) {
    next(err);
  }
});

// PUT /api/roster/:id/mailbox-access - admin-only.
// Body: { mailbox_ids: [...], full_access_mailbox_ids: [...] } (the second
// key is optional, defaults to []). Replaces this member's mailbox
// allow-list wholesale (empty mailbox_ids = fully unrestricted, sees every
// mailbox - see mailbox_access table comment in db.js). Any id in
// full_access_mailbox_ids must also be present in mailbox_ids - it's a
// qualifier on an existing grant (full visibility within that mailbox, not
// just tickets assigned to them - see full_access column comment in db.js),
// not a way to grant a mailbox on its own.
// Applies regardless of the member's own is_admin flag: an admin with
// grants set here is scoped to those mailboxes for ticket visibility, same
// as an agent would be, though they keep their admin-only management
// abilities (Team/Mailboxes pages, team-wide Dashboard) either way.
router.put('/:id/mailbox-access', requireAdminOrSuperAdmin, async (req, res, next) => {
  try {
    const { id } = req.params;
    const member = await db.prepare('SELECT id FROM team_members WHERE id = ?').get(id);
    if (!member) return res.status(404).json({ error: 'Team member not found' });

    const { mailbox_ids, full_access_mailbox_ids } = req.body || {};
    if (!Array.isArray(mailbox_ids)) {
      return res.status(400).json({ error: 'mailbox_ids must be an array (possibly empty)' });
    }
    const fullAccessIds = Array.isArray(full_access_mailbox_ids) ? full_access_mailbox_ids : [];
    const mailboxIdSet = new Set(mailbox_ids.map(Number));
    const invalidFullAccess = fullAccessIds.filter((mid) => !mailboxIdSet.has(Number(mid)));
    if (invalidFullAccess.length) {
      return res.status(400).json({
        error: 'full_access_mailbox_ids can only include mailboxes already present in mailbox_ids',
      });
    }
    const fullAccessSet = new Set(fullAccessIds.map(Number));

    await db.prepare('DELETE FROM mailbox_access WHERE team_member_id = ?').run(id);
    for (const mailboxId of mailbox_ids) {
      await db
        .prepare('INSERT INTO mailbox_access (team_member_id, mailbox_id, full_access) VALUES (?, ?, ?)')
        .run(id, mailboxId, fullAccessSet.has(Number(mailboxId)) ? 1 : 0);
    }

    res.json({ ok: true, mailbox_ids, full_access_mailbox_ids: fullAccessIds });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', requireAdminOrSuperAdmin, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (Number(id) === req.user.id) {
      return res.status(400).json({ error: "You can't remove your own account while logged in as it." });
    }
    const member = await db.prepare('SELECT * FROM team_members WHERE id = ?').get(id);
    if (!member) return res.status(404).json({ error: 'Team member not found' });
    if (member.role === 'super_admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only a super admin can remove the super admin account' });
    }

    await db.prepare('DELETE FROM team_members WHERE id = ?').run(id);
    // Unassign any tickets that pointed at this member.
    await db
      .prepare("UPDATE tickets SET assignee_id = NULL, updated_at = datetime('now') WHERE assignee_id = ?")
      .run(id);

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
