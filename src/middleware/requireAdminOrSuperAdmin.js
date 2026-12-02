// Guards shared account/mailbox management routes. Ticket visibility remains
// role-scoped separately; this does not grant access to team ticket queues.
function requireAdminOrSuperAdmin(req, res, next) {
  if (!req.user || !['admin', 'super_admin'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

module.exports = requireAdminOrSuperAdmin;
