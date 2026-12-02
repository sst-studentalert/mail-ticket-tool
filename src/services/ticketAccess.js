const db = require('../db');
const { getAccessibleMailboxIds, mailboxAllowed } = require('./mailboxAccess');

const TEAM_TYPES = ['team', 'student_alerts'];

async function ticketVisibilitySql(user, ticketAlias = 't', mailboxAlias = 'm') {
  const role = user && user.role;
  if (!['super_admin', 'admin', 'program_manager'].includes(role)) {
    return { sql: 'AND 1 = 0', params: [] };
  }

  if (role === 'super_admin') {
    return {
      sql: `AND ${mailboxAlias}.mailbox_type = 'director_office' AND ${ticketAlias}.referred_at IS NULL`,
      params: [],
    };
  }

  const accessible = await getAccessibleMailboxIds(user.id);
  const teamParams = [];
  let teamGrant = '';
  if (accessible !== null) {
    if (!accessible.length) teamGrant = 'AND 1 = 0';
    else {
      teamGrant = `AND ${mailboxAlias}.id = ANY(?)`;
      teamParams.push(accessible);
    }
  }

  const teamBranch = `(${mailboxAlias}.mailbox_type = ANY(ARRAY['team','student_alerts']) ${teamGrant})`;
  const referredBranch = `(${mailboxAlias}.mailbox_type = 'director_office' AND ${ticketAlias}.referred_at IS NOT NULL)`;
  if (role === 'admin') {
    return { sql: `AND (${teamBranch} OR ${referredBranch})`, params: teamParams };
  }

  return {
    sql: `AND ${ticketAlias}.assignee_id = ? AND (${teamBranch} OR ${referredBranch})`,
    params: [user.id, ...teamParams],
  };
}

async function canAccessTicket(user, ticket) {
  if (!user || !ticket) return false;
  const mailbox = await db.prepare('SELECT mailbox_type FROM mailboxes WHERE id = ?').get(ticket.mailbox_id);
  if (!mailbox) return false;

  if (user.role === 'super_admin') {
    return mailbox.mailbox_type === 'director_office' && !ticket.referred_at;
  }

  const isTeamMailbox = TEAM_TYPES.includes(mailbox.mailbox_type);
  const isReferredDirectorTicket = mailbox.mailbox_type === 'director_office' && !!ticket.referred_at;
  if (user.role === 'admin') {
    if (isReferredDirectorTicket) return true;
    if (!isTeamMailbox) return false;
    return mailboxAllowed(await getAccessibleMailboxIds(user.id), ticket.mailbox_id);
  }

  if (user.role === 'program_manager') {
    if (Number(ticket.assignee_id) !== Number(user.id)) return false;
    if (isReferredDirectorTicket) return true;
    if (!isTeamMailbox) return false;
    return mailboxAllowed(await getAccessibleMailboxIds(user.id), ticket.mailbox_id);
  }
  return false;
}

module.exports = { ticketVisibilitySql, canAccessTicket, TEAM_TYPES };
