const { PrismaClient } = require('@prisma/client');
const { AppError, AppErrorCodes } = require('../errors/AppError');
const { Role } = require('../types/index');
const { moduleLogger } = require('../utils/logger');
const logger = moduleLogger('services.holiday.service');

let prismaInstance;

function getPrisma() {
  if (!prismaInstance) {
    prismaInstance = new PrismaClient();
  }
  return prismaInstance;
}

// Reads and maintains the company holiday calendar. The `holidays` table is
// managed by Prisma (the model exists in schema.prisma), so this service uses
// the generated client like the other model-backed services.
class HolidayService {
  static _ensuredYears = new Set();

  static canView(reqUser) {
    return [Role.SUPER_ADMIN, Role.HR_ADMIN, Role.EMPLOYEE].includes(reqUser.role);
  }

  static canManage(reqUser) {
    return [Role.SUPER_ADMIN, Role.HR_ADMIN].includes(reqUser.role);
  }

  /**
   * Ensures every recurring holiday (`isRecurring = true`) from earlier years
   * exists as a concrete row in `targetYear`, so Holidays, Attendance, Leaves,
   * WFH, and Comp-Off all recognize it automatically when a new year begins.
   * Idempotent and cached per year per process lifecycle.
   */
  static async ensureRecurringForYear(prismaClient, targetYear) {
    const y = Number(targetYear);
    if (!Number.isInteger(y) || y < 2000 || y > 2100) return;
    if (this._ensuredYears.has(y)) return;

    const yearStart = new Date(Date.UTC(y, 0, 1));
    const nextYearStart = new Date(Date.UTC(y + 1, 0, 1));

    const [recurringRows, existingTargetRows] = await Promise.all([
      prismaClient.holiday.findMany({
        where: { isRecurring: true, date: { lt: yearStart } },
        orderBy: { date: 'desc' },
      }),
      prismaClient.holiday.findMany({
        where: { date: { gte: yearStart, lt: nextYearStart } },
      }),
    ]);

    const existingDates = new Set(existingTargetRows.map((h) => new Date(h.date).toISOString().slice(0, 10)));
    const existingNames = new Set(existingTargetRows.map((h) => String(h.name || '').trim().toLowerCase()));

    // Deduplicate recurring templates by (month, day, name) keeping latest
    const seenTemplate = new Set();
    for (const src of recurringRows) {
      const d = new Date(src.date);
      const month = d.getUTCMonth();
      const day = d.getUTCDate();
      // Skip Feb 29 on non-leap years
      const candidate = new Date(Date.UTC(y, month, day));
      if (candidate.getUTCMonth() !== month || candidate.getUTCDate() !== day) continue;

      const dateKey = candidate.toISOString().slice(0, 10);
      const nameKey = String(src.name || '').trim().toLowerCase();
      const templateKey = `${month}-${day}-${nameKey}`;
      if (seenTemplate.has(templateKey)) continue;
      seenTemplate.add(templateKey);

      if (existingDates.has(dateKey) || existingNames.has(nameKey)) continue;

      try {
        await prismaClient.holiday.create({
          data: {
            name: src.name,
            date: candidate,
            isRecurring: true,
          },
        });
        existingDates.add(dateKey);
        existingNames.add(nameKey);
      } catch {
        // Ignore concurrent insert race
      }
    }

    this._ensuredYears.add(y);
  }

  static async list(reqUser, { year } = {}) {
    if (!this.canView(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view holidays.', 403);
    }

    const prismaClient = getPrisma();
    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    const currentYear = istNow.getUTCFullYear();
    const targetYear = Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : null;

    if (targetYear) {
      await this.ensureRecurringForYear(prismaClient, targetYear);
    } else {
      await this.ensureRecurringForYear(prismaClient, currentYear);
      if (istNow.getUTCMonth() >= 9) {
        await this.ensureRecurringForYear(prismaClient, currentYear + 1);
      }
    }

    const where = targetYear
      ? {
          date: {
            gte: new Date(Date.UTC(targetYear, 0, 1)),
            lt: new Date(Date.UTC(targetYear + 1, 0, 1)),
          },
        }
      : {};

    const rows = await prismaClient.holiday.findMany({
      where,
      orderBy: { date: 'asc' },
    });

    return rows.map((h) => ({
      id: h.id,
      name: h.name,
      date: h.date,
      isRecurring: h.isRecurring,
    }));
  }

  static async getById(reqUser, holidayId) {
    if (!this.canView(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view holidays.', 403);
    }

    const prismaClient = getPrisma();
    const holiday = await prismaClient.holiday.findUnique({
      where: { id: Number(holidayId) },
    });

    if (!holiday) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Holiday not found.', 404);
    }

    return {
      id: holiday.id,
      name: holiday.name,
      date: holiday.date,
      isRecurring: holiday.isRecurring,
    };
  }

  static async create(reqUser, data) {
    if (!this.canManage(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to create holidays.', 403);
    }

    const prismaClient = getPrisma();
    const parsedDate = new Date(data.date);
    if (Number.isNaN(parsedDate.getTime())) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'A valid holiday date is required.', 400);
    }
    const holidayYear = parsedDate.getUTCFullYear();
    const yearStart = new Date(Date.UTC(holidayYear, 0, 1));
    const nextYearStart = new Date(Date.UTC(holidayYear + 1, 0, 1));

    const existing = await prismaClient.holiday.findFirst({
      where: {
        date: { gte: yearStart, lt: nextYearStart },
        OR: [{ name: data.name }, { date: parsedDate }],
      },
    });

    if (existing) {
      throw new AppError(AppErrorCodes.DUPLICATE_ENTRY, 'A holiday with this name or date already exists for this year.', 409);
    }

    const holiday = await prismaClient.holiday.create({
      data: {
        name: data.name,
        date: parsedDate,
        isRecurring: data.isRecurring ?? false,
      },
    });

    if (holiday.isRecurring) {
      // Allow future years to pick up this newly added recurring holiday
      for (const cachedYear of Array.from(this._ensuredYears)) {
        if (cachedYear > holidayYear) this._ensuredYears.delete(cachedYear);
      }
    }

    await prismaClient.auditLog.create({
      data: {
        actorId: String(reqUser.id),
        actorRole: reqUser.role,
        action: 'CREATE_HOLIDAY',
        entityType: 'Holiday',
        entityId: String(holiday.id),
      },
    });

    logger.info('Holiday created', { holidayId: holiday.id, name: data.name });

    return {
      id: holiday.id,
      name: holiday.name,
      date: holiday.date,
      isRecurring: holiday.isRecurring,
    };
  }

  static async update(reqUser, holidayId, data) {
    if (!this.canManage(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to update holidays.', 403);
    }

    const id = Number(holidayId);
    const prismaClient = getPrisma();
    const existing = await prismaClient.holiday.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Holiday not found.', 404);
    }

    const nextName = data.name !== undefined ? data.name : existing.name;
    const nextDate = data.date !== undefined ? new Date(data.date) : existing.date;
    if (Number.isNaN(nextDate.getTime())) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'A valid holiday date is required.', 400);
    }
    const holidayYear = nextDate.getUTCFullYear();
    const yearStart = new Date(Date.UTC(holidayYear, 0, 1));
    const nextYearStart = new Date(Date.UTC(holidayYear + 1, 0, 1));

    const duplicate = await prismaClient.holiday.findFirst({
      where: {
        id: { not: id },
        date: { gte: yearStart, lt: nextYearStart },
        OR: [{ name: nextName }, { date: nextDate }],
      },
    });

    if (duplicate) {
      throw new AppError(AppErrorCodes.DUPLICATE_ENTRY, 'A holiday with this name or date already exists for this year.', 409);
    }

    const updated = await prismaClient.holiday.update({
      where: { id },
      data: {
        name: nextName,
        date: nextDate,
        isRecurring: data.isRecurring !== undefined ? data.isRecurring : existing.isRecurring,
      },
    });

    if (updated.isRecurring) {
      for (const cachedYear of Array.from(this._ensuredYears)) {
        if (cachedYear > holidayYear) this._ensuredYears.delete(cachedYear);
      }
    }

    await prismaClient.auditLog.create({
      data: {
        actorId: String(reqUser.id),
        actorRole: reqUser.role,
        action: 'UPDATE_HOLIDAY',
        entityType: 'Holiday',
        entityId: holidayId,
      },
    });

    logger.info('Holiday updated', { holidayId });

    return {
      id: updated.id,
      name: updated.name,
      date: updated.date,
      isRecurring: updated.isRecurring,
    };
  }

  static async delete(reqUser, holidayId) {
    if (!this.canManage(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to delete holidays.', 403);
    }

    const id = Number(holidayId);
    const prismaClient = getPrisma();
    const existing = await prismaClient.holiday.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Holiday not found.', 404);
    }

    await prismaClient.holiday.delete({
      where: { id },
    });

    await prismaClient.auditLog.create({
      data: {
        actorId: String(reqUser.id),
        actorRole: reqUser.role,
        action: 'DELETE_HOLIDAY',
        entityType: 'Holiday',
        entityId: holidayId,
      },
    });

    logger.info('Holiday deleted', { holidayId });

    return { message: 'Holiday deleted successfully.' };
  }
}

module.exports = { HolidayService };
