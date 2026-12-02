import type { Api } from 'grammy';
import { getEnv } from '../config/env.js';
import { prisma } from '../database/prisma.js';
import { botSettingRepository } from '../database/repositories/botSetting.repository.js';
import { reminderRepository } from '../database/repositories/reminder.repository.js';
import { logger } from '../utils/logger.js';
import { autoReplyService } from './autoReply.service.js';
import { backupService } from './backup.service.js';
import { channelArchiveService } from './channelArchive.service.js';
import { rateLimitService } from './rateLimit.service.js';
import { virusTotalService } from './virusTotal.service.js';

export interface SystemHealthInfo {
  databaseConnected: boolean;
  dbSizeBytes: number;
  dbSizeMb: number;
  dbQuotaMb: number;
  dbUsagePercent: number;
  counts: {
    users: number;
    messages: number;
    deletedMessages: number;
    editedMessages: number;
    voiceTranscripts: number;
    scamMessages: number;
    fileEvents: number;
    remindersPending: number;
  };
  integrations: {
    botMode: string;
    autoReplyEnabled: boolean;
    geminiConfigured: boolean;
    virusTotalConfigured: boolean;
    archiveChannelConfigured: boolean;
    redisConnected: boolean;
  };
  runtime: {
    nodeVersion: string;
    uptimeSeconds: number;
    memoryRssMb: number;
  };
  webhook?: {
    url: string;
    pendingUpdateCount: number;
    lastErrorMessage?: string;
  };
  autoCleanupDays: number;
}

export interface CleanupResult {
  retentionDays: number;
  deletedMessagesCount: number;
  deletedAuditLogsCount: number;
  cleanedAt: string;
}

export class SystemMaintenanceService {
  private schedulerInterval: NodeJS.Timeout | null = null;
  private lastCleanupDateKey = '';
  private lastBackupDateKey = '';

  /**
   * Queries PostgreSQL database storage size, row counts, and integration status.
   */
  async getSystemHealthStatus(botApi?: Api): Promise<SystemHealthInfo> {
    const env = getEnv();
    let databaseConnected = false;
    let dbSizeBytes = 0;

    try {
      const result = await prisma.$queryRaw<Array<{ size: bigint | number }>>`
        SELECT pg_database_size(current_database()) AS size
      `;
      databaseConnected = true;
      if (result[0]?.size !== undefined) {
        dbSizeBytes = Number(result[0].size);
      }
    } catch (err) {
      logger.warn({ err }, 'Failed to query pg_database_size');
    }

    const dbQuotaMb = 500; // Neon Free tier limit (500 MB)
    const dbSizeMb = Number((dbSizeBytes / (1024 * 1024)).toFixed(2));
    const dbUsagePercent = Number(Math.min(100, (dbSizeMb / dbQuotaMb) * 100).toFixed(2));

    let counts = {
      users: 0,
      messages: 0,
      deletedMessages: 0,
      editedMessages: 0,
      voiceTranscripts: 0,
      scamMessages: 0,
      fileEvents: 0,
      remindersPending: 0,
    };

    if (databaseConnected) {
      try {
        const [users, messages, deletedMessages, editedMessages, voiceTranscripts, scamMessages, fileEvents, remindersPending] =
          await Promise.all([
            prisma.user.count(),
            prisma.messageEvent.count(),
            prisma.messageEvent.count({ where: { isDeleted: true } }),
            prisma.messageEvent.count({ where: { isEdited: true } }),
            prisma.messageEvent.count({ where: { voiceTranscript: { not: null } } }),
            prisma.messageEvent.count({ where: { scamFlagged: true } }),
            prisma.fileEvent.count(),
            prisma.reminder.count({ where: { isCompleted: false } }),
          ]);

        counts = {
          users,
          messages,
          deletedMessages,
          editedMessages,
          voiceTranscripts,
          scamMessages,
          fileEvents,
          remindersPending,
        };
      } catch (err) {
        logger.warn({ err }, 'Failed to query table row counts');
      }
    }

    let redisConnected = false;
    try {
      await rateLimitService.isRateLimited('user', 'sys-health-probe');
      redisConnected = true;
    } catch {
      redisConnected = false;
    }

    let autoCleanupDays = 0;
    try {
      const savedDays = await botSettingRepository.getSetting('AUTO_CLEANUP_DAYS');
      if (savedDays) autoCleanupDays = Math.max(0, Number(savedDays) || 0);
    } catch {
      // ignore
    }

    const autoReplyEnabled = await autoReplyService.isAutoReplyEnabled().catch(() => false);
    const archiveChannel = await channelArchiveService.getChannelId().catch(() => null);

    let webhook: SystemHealthInfo['webhook'] = undefined;
    if (botApi) {
      try {
        const info = await botApi.getWebhookInfo();
        webhook = {
          url: info.url || '(none)',
          pendingUpdateCount: info.pending_update_count || 0,
          lastErrorMessage: info.last_error_message,
        };
      } catch {
        // ignore
      }
    }

    return {
      databaseConnected,
      dbSizeBytes,
      dbSizeMb,
      dbQuotaMb,
      dbUsagePercent,
      counts,
      integrations: {
        botMode: env.BOT_MODE,
        autoReplyEnabled,
        geminiConfigured: Boolean(env.GEMINI_API_KEY),
        virusTotalConfigured: virusTotalService.isConfigured(),
        archiveChannelConfigured: Boolean(archiveChannel),
        redisConnected,
      },
      runtime: {
        nodeVersion: process.version,
        uptimeSeconds: Math.floor(process.uptime()),
        memoryRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
      },
      webhook,
      autoCleanupDays,
    };
  }

  /**
   * Removes old routine MessageEvent and AuditLog records older than retentionDays
   * to keep Neon PostgreSQL storage well within the 500MB free tier.
   */
  async cleanupOldRecords(retentionDays: number = 60, keepImportantRecords: boolean = true): Promise<CleanupResult> {
    const safeDays = Math.min(365, Math.max(7, Math.floor(retentionDays)));
    const cutoffDate = new Date(Date.now() - safeDays * 86400_000);

    const msgWhere: any = {
      createdAt: { lt: cutoffDate },
    };

    if (keepImportantRecords) {
      msgWhere.isDeleted = false;
      msgWhere.scamFlagged = false;
    }

    const [msgDel, auditDel] = await Promise.all([
      prisma.messageEvent.deleteMany({ where: msgWhere }),
      prisma.auditLog.deleteMany({ where: { createdAt: { lt: cutoffDate } } }),
    ]);

    logger.info(
      { retentionDays: safeDays, deletedMessages: msgDel.count, deletedAuditLogs: auditDel.count },
      'Database retention cleanup completed'
    );

    return {
      retentionDays: safeDays,
      deletedMessagesCount: msgDel.count,
      deletedAuditLogsCount: auditDel.count,
      cleanedAt: new Date().toISOString(),
    };
  }

  async setAutoCleanupDays(days: number): Promise<void> {
    const safeDays = days <= 0 ? 0 : Math.min(365, Math.max(7, Math.floor(days)));
    await botSettingRepository.setSetting(
      'AUTO_CLEANUP_DAYS',
      String(safeDays),
      'Automatic database cleanup retention window in days (0 = disabled)'
    );
  }

  /**
   * Dispatches Telegram PM alerts for due Smart Reminders and runs scheduled daily auto-cleanup at 3:00 AM ICT.
   */
  startMaintenanceScheduler(botApi: Api): void {
    if (this.schedulerInterval) clearInterval(this.schedulerInterval);

    this.schedulerInterval = setInterval(async () => {
      // 1. Check due Smart Reminders
      try {
        const dueReminders = await reminderRepository.getDuePendingReminders(new Date());
        if (dueReminders.length > 0) {
          const env = getEnv();
          const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

          for (const rem of dueReminders) {
            const msg =
              `⏰ <b>[ការដាស់តឿនកាលវិភាគ - SMART REMINDER DUE!]</b>\n\n` +
              `📌 <b>ការងារ/ណាត់ជួប៖</b> ${escape(rem.title)}\n` +
              (rem.senderName ? `👤 <b>ពាក់ព័ន្ធនឹង៖</b> ${escape(rem.senderName)}\n` : '') +
              (rem.details ? `📝 <b>ព័ត៌មានបន្ថែម៖</b> ${escape(rem.details)}\n` : '') +
              `\n✅ <i>លោកអ្នកអាចចុចបញ្ចប់ (Done) នៅលើ Web Dashboard → កាលវិភាគ។</i>`;

            for (const adminId of env.ADMIN_IDS) {
              await botApi.sendMessage(adminId.toString(), msg, { parse_mode: 'HTML' }).catch(() => {});
            }
            await reminderRepository.markNotified(rem.id);
          }
        }
      } catch (err) {
        logger.warn({ err }, 'Reminder scheduler tick error');
      }

      // 2. Check Daily Auto-Cleanup at 03:00 AM ICT (UTC+7)
      try {
        const now = new Date();
        const ict = new Date(now.getTime() + now.getTimezoneOffset() * 60000 + 7 * 3600000);
        const dateKey = `${ict.getFullYear()}-${ict.getMonth() + 1}-${ict.getDate()}`;
        if (ict.getHours() === 3 && ict.getMinutes() === 0 && this.lastCleanupDateKey !== dateKey) {
          this.lastCleanupDateKey = dateKey;
          const setting = await botSettingRepository.getSetting('AUTO_CLEANUP_DAYS');
          const days = Number(setting || 0);
          if (days >= 7) {
            await this.cleanupOldRecords(days, true);
          }
        }
      } catch (err) {
        logger.warn({ err }, 'Auto-cleanup scheduler tick error');
      }

      // 3. Weekly Auto-Backup every Sunday at 02:00 AM ICT (UTC+7)
      try {
        const now = new Date();
        const ict = new Date(now.getTime() + now.getTimezoneOffset() * 60000 + 7 * 3600000);
        const dateKey = `${ict.getFullYear()}-${ict.getMonth() + 1}-${ict.getDate()}`;
        if (ict.getDay() === 0 && ict.getHours() === 2 && ict.getMinutes() === 0 && this.lastBackupDateKey !== dateKey) {
          this.lastBackupDateKey = dateKey;
          await backupService.sendBackupToArchiveChannel(botApi, 'Weekly Auto-Backup (រៀងរាល់ថ្ងៃអាទិត្យ)');
        }
      } catch (err) {
        logger.warn({ err }, 'Weekly auto-backup tick error');
      }
    }, 30000);

    logger.info('🛠️ System Maintenance & Smart Reminder Scheduler started');
  }
}

export const systemMaintenanceService = new SystemMaintenanceService();
