import { prisma } from '../prisma.js';

export interface CreateReminderParams {
  chatId?: string | null;
  userId?: string | null;
  senderName?: string | null;
  title: string;
  details?: string | null;
  dueAt?: Date | null;
  sourceText?: string | null;
}

export class ReminderRepository {
  async createReminder(params: CreateReminderParams) {
    return prisma.reminder.create({
      data: {
        chatId: params.chatId || null,
        userId: params.userId || null,
        senderName: params.senderName || null,
        title: params.title,
        details: params.details || null,
        dueAt: params.dueAt || null,
        sourceText: params.sourceText || null,
      },
    });
  }

  async listReminders(includeCompleted: boolean = true, limit: number = 100) {
    return prisma.reminder.findMany({
      where: includeCompleted ? {} : { isCompleted: false },
      orderBy: [
        { isCompleted: 'asc' },
        { dueAt: 'asc' },
        { createdAt: 'desc' },
      ],
      take: limit,
    });
  }

  async toggleCompleted(id: string, isCompleted: boolean) {
    return prisma.reminder.update({
      where: { id },
      data: { isCompleted },
    });
  }

  async deleteReminder(id: string) {
    return prisma.reminder.delete({
      where: { id },
    });
  }

  async getDuePendingReminders(now: Date = new Date()) {
    return prisma.reminder.findMany({
      where: {
        isCompleted: false,
        notified: false,
        dueAt: {
          not: null,
          lte: now,
        },
      },
      orderBy: { dueAt: 'asc' },
      take: 20,
    });
  }

  async markNotified(id: string) {
    return prisma.reminder.update({
      where: { id },
      data: { notified: true },
    });
  }
}

export const reminderRepository = new ReminderRepository();
