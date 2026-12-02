// Admin-only team operations. Super admins have a separate director role;
// they do not inherit team-wide admin access.
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

module.exports = requireAdmin;
