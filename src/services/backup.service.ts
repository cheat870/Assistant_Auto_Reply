import { InputFile, type Api } from 'grammy';
import { getEnv } from '../config/env.js';
import { prisma } from '../database/prisma.js';
import { logger } from '../utils/logger.js';
import { channelArchiveService } from './channelArchive.service.js';

export interface FullBackupPayload {
  version: string;
  exportedAt: string;
  counts: {
    users: number;
    chats: number;
    messages: number;
    reminders: number;
    keywords: number;
    blockedExtensions: number;
    domainRules: number;
    botSettings: number;
    fileEvents: number;
  };
  data: {
    users: any[];
    chats: any[];
    messages: any[];
    reminders: any[];
    keywords: any[];
    blockedExtensions: any[];
    domainRules: any[];
    botSettings: any[];
    fileEvents: any[];
  };
}

export class BackupService {
  /**
   * Exports all core tables as a JSON-serializable backup payload (BigInts serialized to strings).
   */
  async exportFullBackup(): Promise<FullBackupPayload> {
    const [
      users,
      chats,
      messages,
      reminders,
      keywords,
      blockedExtensions,
      domainRules,
      botSettings,
      fileEvents,
    ] = await Promise.all([
      prisma.user.findMany(),
      prisma.chat.findMany(),
      prisma.messageEvent.findMany({ orderBy: { createdAt: 'desc' }, take: 5000 }),
      prisma.reminder.findMany(),
      prisma.keyword.findMany(),
      prisma.blockedExtension.findMany(),
      prisma.domainRule.findMany(),
      prisma.botSetting.findMany(),
      prisma.fileEvent.findMany({ orderBy: { createdAt: 'desc' }, take: 1000 }),
    ]);

    const safeUsers = users.map((u: any) => ({
      ...u,
      telegramId: u.telegramId.toString(),
    }));
    const safeChats = chats.map((c: any) => ({
      ...c,
      telegramChatId: c.telegramChatId.toString(),
    }));
    const safeFiles = fileEvents.map((f: any) => ({
      ...f,
      size: f.size.toString(),
      reviewedBy: f.reviewedBy ? f.reviewedBy.toString() : null,
    }));

    return {
      version: '1.0',
      exportedAt: new Date().toISOString(),
      counts: {
        users: safeUsers.length,
        chats: safeChats.length,
        messages: messages.length,
        reminders: reminders.length,
        keywords: keywords.length,
        blockedExtensions: blockedExtensions.length,
        domainRules: domainRules.length,
        botSettings: botSettings.length,
        fileEvents: safeFiles.length,
      },
      data: {
        users: safeUsers,
        chats: safeChats,
        messages,
        reminders,
        keywords,
        blockedExtensions,
        domainRules,
        botSettings,
        fileEvents: safeFiles,
      },
    };
  }

  /**
   * Restores backup JSON payload cleanly using idempotent upserts.
   */
  async restoreFromBackup(payload: Partial<FullBackupPayload>): Promise<Record<string, number>> {
    if (!payload?.data || typeof payload.data !== 'object') {
      throw new Error('Invalid backup format: missing data object');
    }

    const stats: Record<string, number> = {
      users: 0,
      chats: 0,
      botSettings: 0,
      domainRules: 0,
      blockedExtensions: 0,
      keywords: 0,
      reminders: 0,
      messages: 0,
    };

    const d = payload.data;

    if (Array.isArray(d.users)) {
      for (const u of d.users) {
        if (!u.telegramId) continue;
        await prisma.user
          .upsert({
            where: { telegramId: BigInt(u.telegramId) },
            update: {
              username: u.username ?? null,
              firstName: u.firstName ?? null,
              lastName: u.lastName ?? null,
              isBot: Boolean(u.isBot),
            },
            create: {
              telegramId: BigInt(u.telegramId),
              username: u.username ?? null,
              firstName: u.firstName ?? null,
              lastName: u.lastName ?? null,
              isBot: Boolean(u.isBot),
            },
          })
          .catch(() => {});
        stats.users!++;
      }
    }

    if (Array.isArray(d.chats)) {
      for (const c of d.chats) {
        if (!c.telegramChatId) continue;
        await prisma.chat
          .upsert({
            where: { telegramChatId: BigInt(c.telegramChatId) },
            update: {
              type: c.type || 'private',
              title: c.title ?? null,
              username: c.username ?? null,
              autoReplyEnabled: Boolean(c.autoReplyEnabled),
              fileProtectionEnabled: c.fileProtectionEnabled !== false,
              archiveScanningEnabled: c.archiveScanningEnabled !== false,
              adminNotificationsEnabled: c.adminNotificationsEnabled !== false,
            },
            create: {
              telegramChatId: BigInt(c.telegramChatId),
              type: c.type || 'private',
              title: c.title ?? null,
              username: c.username ?? null,
              autoReplyEnabled: Boolean(c.autoReplyEnabled),
              fileProtectionEnabled: c.fileProtectionEnabled !== false,
              archiveScanningEnabled: c.archiveScanningEnabled !== false,
              adminNotificationsEnabled: c.adminNotificationsEnabled !== false,
            },
          })
          .catch(() => {});
        stats.chats!++;
      }
    }

    if (Array.isArray(d.botSettings)) {
      for (const s of d.botSettings) {
        if (!s.key || s.value === undefined) continue;
        await prisma.botSetting
          .upsert({
            where: { key: String(s.key) },
            update: { value: String(s.value), description: s.description ?? null },
            create: { key: String(s.key), value: String(s.value), description: s.description ?? null },
          })
          .catch(() => {});
        stats.botSettings!++;
      }
    }

    if (Array.isArray(d.domainRules)) {
      for (const r of d.domainRules) {
        if (!r.domain || !r.ruleType) continue;
        await prisma.domainRule
          .upsert({
            where: { domain: String(r.domain).toLowerCase() },
            update: { ruleType: r.ruleType, note: r.note ?? null },
            create: { domain: String(r.domain).toLowerCase(), ruleType: r.ruleType, note: r.note ?? null },
          })
          .catch(() => {});
        stats.domainRules!++;
      }
    }

    if (Array.isArray(d.blockedExtensions)) {
      for (const b of d.blockedExtensions) {
        if (!b.extension) continue;
        await prisma.blockedExtension
          .upsert({
            where: { extension: String(b.extension) },
            update: {
              riskDefault: b.riskDefault || 'HIGH',
              description: b.description ?? null,
              enabled: b.enabled !== false,
            },
            create: {
              extension: String(b.extension),
              riskDefault: b.riskDefault || 'HIGH',
              description: b.description ?? null,
              enabled: b.enabled !== false,
            },
          })
          .catch(() => {});
        stats.blockedExtensions!++;
      }
    }

    if (Array.isArray(d.keywords)) {
      for (const k of d.keywords) {
        if (!k.id || !k.keyword || !k.reply) continue;
        await prisma.keyword
          .upsert({
            where: { id: String(k.id) },
            update: {
              keyword: k.keyword,
              reply: k.reply,
              matchType: k.matchType || 'CONTAINS',
              priority: Number(k.priority) || 10,
              enabled: k.enabled !== false,
            },
            create: {
              id: String(k.id),
              keyword: k.keyword,
              reply: k.reply,
              matchType: k.matchType || 'CONTAINS',
              priority: Number(k.priority) || 10,
              enabled: k.enabled !== false,
            },
          })
          .catch(() => {});
        stats.keywords!++;
      }
    }

    if (Array.isArray(d.reminders)) {
      for (const rem of d.reminders) {
        if (!rem.id || !rem.title) continue;
        await prisma.reminder
          .upsert({
            where: { id: String(rem.id) },
            update: {
              title: rem.title,
              details: rem.details ?? null,
              dueAt: rem.dueAt ? new Date(rem.dueAt) : null,
              isCompleted: Boolean(rem.isCompleted),
              notified: Boolean(rem.notified),
            },
            create: {
              id: String(rem.id),
              chatId: rem.chatId ?? null,
              userId: rem.userId ?? null,
              senderName: rem.senderName ?? null,
              title: rem.title,
              details: rem.details ?? null,
              dueAt: rem.dueAt ? new Date(rem.dueAt) : null,
              isCompleted: Boolean(rem.isCompleted),
              notified: Boolean(rem.notified),
              sourceText: rem.sourceText ?? null,
            },
          })
          .catch(() => {});
        stats.reminders!++;
      }
    }

    if (Array.isArray(d.messages)) {
      for (const m of d.messages) {
        if (!m.id || !m.chatId || m.telegramMessageId === undefined) continue;
        await prisma.messageEvent
          .upsert({
            where: { id: String(m.id) },
            update: {
              fullText: m.fullText ?? null,
              isDeleted: Boolean(m.isDeleted),
              deletedAt: m.deletedAt ? new Date(m.deletedAt) : null,
              isEdited: Boolean(m.isEdited),
              editedAt: m.editedAt ? new Date(m.editedAt) : null,
              originalText: m.originalText ?? null,
              voiceTranscript: m.voiceTranscript ?? null,
              scamFlagged: Boolean(m.scamFlagged),
              scamReason: m.scamReason ?? null,
            },
            create: {
              id: String(m.id),
              telegramMessageId: Number(m.telegramMessageId),
              chatId: String(m.chatId),
              userId: String(m.userId || 'UNKNOWN'),
              senderName: m.senderName ?? null,
              senderUsername: m.senderUsername ?? null,
              messageType: m.messageType || 'text',
              textPreview: m.textPreview ?? null,
              fullText: m.fullText ?? null,
              mediaFileId: m.mediaFileId ?? null,
              isDeleted: Boolean(m.isDeleted),
              deletedAt: m.deletedAt ? new Date(m.deletedAt) : null,
              isEdited: Boolean(m.isEdited),
              editedAt: m.editedAt ? new Date(m.editedAt) : null,
              originalText: m.originalText ?? null,
              voiceTranscript: m.voiceTranscript ?? null,
              scamFlagged: Boolean(m.scamFlagged),
              scamReason: m.scamReason ?? null,
              autoReplied: Boolean(m.autoReplied),
              createdAt: m.createdAt ? new Date(m.createdAt) : new Date(),
            },
          })
          .catch(() => {});
        stats.messages!++;
      }
    }

    return stats;
  }

  /**
   * Packages the backup JSON and uploads it as a document to the Private Archive Channel (or Admin PM).
   */
  async sendBackupToArchiveChannel(botApi: Api, label: string = 'Weekly Auto-Backup'): Promise<boolean> {
    const payload = await this.exportFullBackup();
    const jsonBuffer = Buffer.from(JSON.stringify(payload, null, 2), 'utf-8');
    const dateTag = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
    const filename = `socheat_assistant_backup_${dateTag}.json`;

    const caption =
      `💾 <b>[${label}]</b>\n\n` +
      `📅 <b>កាលបរិច្ឆេទ៖</b> <code>${dateTag}</code>\n` +
      `👥 <b>Users៖</b> ${payload.counts.users} | 💬 <b>Messages៖</b> ${payload.counts.messages}\n` +
      `📅 <b>Reminders៖</b> ${payload.counts.reminders} | 🌐 <b>Domain Rules៖</b> ${payload.counts.domainRules}\n\n` +
      `<i>ទាញយក File នេះទុកដើម្បី Restore ចូល Web Dashboard បានគ្រប់ពេល!</i>`;

    const channelId = await channelArchiveService.getChannelId();
    const env = getEnv();
    const targets: string[] = [];
    if (channelId) targets.push(channelId);
    else if (env.ADMIN_IDS[0]) targets.push(env.ADMIN_IDS[0].toString());

    let delivered = false;
    for (const target of targets) {
      try {
        await botApi.sendDocument(target, new InputFile(jsonBuffer, filename), {
          caption,
          parse_mode: 'HTML',
        });
        delivered = true;
      } catch (err) {
        logger.warn({ err, target }, 'Failed to send backup document');
      }
    }
    return delivered;
  }
}

export const backupService = new BackupService();
