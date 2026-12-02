const { getPrisma } = require('./auth.service');
const { moduleLogger } = require('../utils/logger');

const logger = moduleLogger('services.notification.service');

let tableReady = null;

function ensureTable(prismaClient) {
  if (tableReady) return tableReady;
  tableReady = prismaClient.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS user_notifications (
      id         INT(11)      NOT NULL AUTO_INCREMENT,
      userId     INT(11)      NOT NULL,
      title      VARCHAR(160) NOT NULL,
      message    VARCHAR(500) NOT NULL,
      type       VARCHAR(30)  NOT NULL DEFAULT 'INFO',
      link       VARCHAR(255) NULL,
      isRead     TINYINT(1)   NOT NULL DEFAULT 0,
      createdAt  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      KEY idx_user_notif_user_read (userId, isRead, createdAt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `).catch((err) => {
    tableReady = null;
    throw err;
  });
  return tableReady;
}

class NotificationService {
  /** Best-effort in-app notification for a userId. Never throws into caller flows. */
  static async notifyUser({ userId, title, message, type = 'INFO', link = null }) {
    if (!userId || !title) return;
    try {
      const prismaClient = getPrisma();
      await ensureTable(prismaClient);
      await prismaClient.$executeRawUnsafe(
        `INSERT INTO user_notifications (userId, title, message, type, link, isRead, createdAt)
         VALUES (?, ?, ?, ?, ?, 0, NOW(3))`,
        Number(userId),
        String(title).slice(0, 160),
        String(message || '').slice(0, 500),
        String(type || 'INFO').slice(0, 30),
        link ? String(link).slice(0, 255) : null
      );
    } catch (err) {
      logger.warn('In-app notification skipped', { userId, title, error: err.message });
    }
  }

  /** Resolve userId from employee_profiles.id or employees.id, then notify. */
  static async notifyEmployee({ profileId = null, employeeId = null, title, message, type = 'INFO', link = null }) {
    try {
      const prismaClient = getPrisma();
      let userId = null;
      if (profileId) {
        const rows = await prismaClient.$queryRawUnsafe(
          'SELECT userId FROM employee_profiles WHERE id = ? LIMIT 1',
          Number(profileId)
        );
        if (rows && rows.length) userId = rows[0].userId;
      }
      if (!userId && employeeId) {
        const rows = await prismaClient.$queryRawUnsafe(
          'SELECT userId FROM employees WHERE id = ? LIMIT 1',
          Number(employeeId)
        );
        if (rows && rows.length) userId = rows[0].userId;
      }
      if (userId) {
        await this.notifyUser({ userId, title, message, type, link });
      }
    } catch (err) {
      logger.warn('notifyEmployee skipped', { profileId, employeeId, error: err.message });
    }
  }

  static async listForUser(userId, limit = 30) {
    const prismaClient = getPrisma();
    await ensureTable(prismaClient);
    const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT id, userId, title, message, type, link, isRead, createdAt
       FROM user_notifications
       WHERE userId = ?
       ORDER BY createdAt DESC, id DESC
       LIMIT ?`,
      Number(userId),
      safeLimit
    );
    const unreadRows = await prismaClient.$queryRawUnsafe(
      'SELECT COUNT(*) AS c FROM user_notifications WHERE userId = ? AND isRead = 0',
      Number(userId)
    );
    const unreadCount = Number(unreadRows?.[0]?.c ?? unreadRows?.[0]?.['COUNT(*)'] ?? 0);
    return {
      unreadCount,
      notifications: (rows || []).map((r) => ({
        id: String(r.id),
        title: r.title,
        message: r.message,
        type: r.type,
        link: r.link || null,
        isRead: Boolean(r.isRead),
        createdAt: r.createdAt,
      })),
    };
  }

  static async markRead(userId, notificationId) {
    const prismaClient = getPrisma();
    await ensureTable(prismaClient);
    await prismaClient.$executeRawUnsafe(
      'UPDATE user_notifications SET isRead = 1 WHERE id = ? AND userId = ?',
      Number(notificationId),
      Number(userId)
    );
    return { ok: true };
  }

  static async markAllRead(userId) {
    const prismaClient = getPrisma();
    await ensureTable(prismaClient);
    await prismaClient.$executeRawUnsafe(
      'UPDATE user_notifications SET isRead = 1 WHERE userId = ? AND isRead = 0',
      Number(userId)
    );
    return { ok: true };
  }
}

module.exports = { NotificationService };
