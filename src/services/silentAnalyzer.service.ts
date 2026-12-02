import type { Api } from 'grammy';
import { getEnv } from '../config/env.js';
import { messageRepository } from '../database/repositories/message.repository.js';
import { reminderRepository } from '../database/repositories/reminder.repository.js';
import { logger } from '../utils/logger.js';
import { aiService } from './ai.service.js';
import { channelArchiveService } from './channelArchive.service.js';
import { linkScannerService } from './linkScanner.service.js';

export interface SilentTextContext {
  api: Api;
  chatId: string;
  messageId: number;
  senderId: string;
  senderName: string;
  senderUsername?: string;
  text: string;
  sourceLabel: string; // e.g. "Business Chat" or "Private/Group Chat"
}

export class SilentAnalyzerService {
  /**
   * Runs silent security & assistant analysis on incoming text messages:
   * 1. Phishing / Short-link / New Domain scanning
   * 2. AI Scam & OTP theft detection
   * 3. AI Smart Reminder & schedule extraction
   * Never sends replies back into the sender's chat!
   */
  async processIncomingText(ctx: SilentTextContext): Promise<{ hasLinkThreat: boolean; hasScamThreat: boolean }> {
    const env = getEnv();
    const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const senderHandle = ctx.senderUsername ? `@${ctx.senderUsername}` : `ID: ${ctx.senderId}`;

    let hasLinkThreat = false;
    let hasScamThreat = false;

    // 1. Phishing, Short-link Unshortening & Domain Age Scan
    try {
      const linkThreats = await linkScannerService.scanMessageText(ctx.text);
      if (linkThreats.length > 0) {
        hasLinkThreat = true;
        const t = linkThreats[0]!;
        logger.warn({ url: t.url, resolvedUrl: t.resolvedUrl, risk: t.riskLevel, from: ctx.senderId }, 'Malicious/Phishing link detected');

        const redirectNote =
          t.wasShortened && t.resolvedUrl !== t.url
            ? `\n↪️ <b>គោលដៅពិត (Unshortened)៖</b> <code>${escape(t.resolvedUrl)}</code>`
            : '';
        const ageNote =
          t.domainAgeDays !== undefined
            ? `\n📅 <b>អាយុកាល Domain៖</b> ${t.domainAgeDays} ថ្ងៃ`
            : '';

        const alertHtml =
          `🚨 <b>ការព្រមាន PHISHING LINK (${escape(ctx.sourceLabel)})!</b>\n\n` +
          `👤 <b>អ្នកផ្ញើ៖</b> ${escape(ctx.senderName)} (${escape(senderHandle)})\n` +
          `🔗 <b>តំណភ្ជាប់៖</b> <code>${escape(t.url)}</code>${redirectNote}${ageNote}\n` +
          `🔴 <b>កម្រិតហានិភ័យ៖</b> <b>${t.riskLevel}</b>\n` +
          `🔍 <b>មូលហេតុ៖</b> ${escape(t.detectionReason || 'Phishing / Suspicious URL')}\n\n` +
          `❌ <i>សូមកុំចុចបើកតំណភ្ជាប់នេះក្នុង Telegram របស់អ្នកឱ្យសោះ!</i>`;

        for (const adminId of env.ADMIN_IDS) {
          await ctx.api.sendMessage(adminId.toString(), alertHtml, { parse_mode: 'HTML' }).catch(() => {});
        }

        await channelArchiveService.archiveSecurityThreat(ctx.api, {
          type: 'PHISHING_LINK',
          title: `${ctx.sourceLabel} Phishing Link`,
          item: t.wasShortened ? `${t.url} -> ${t.resolvedUrl}` : t.url,
          riskLevel: t.riskLevel,
          detectionReason: t.detectionReason || 'Phishing scam link',
          senderId: ctx.senderId,
          chatId: ctx.chatId,
        });
      }
    } catch (err) {
      logger.warn({ err }, 'Link scanning error during silent analysis');
    }

    // 2. AI Scam / OTP Theft Detection + Smart Reminder Extraction
    try {
      const analysis = await aiService.analyzeIncomingTextSilently(ctx.text, ctx.senderName);

      if (analysis.scam.isScamOrOtpTheft) {
        hasScamThreat = true;
        const reason = analysis.scam.reasonKhmer || 'សង្ស័យជាសារបោកប្រាស់ ឬលួចយកគណនី!';

        await messageRepository.flagScamMessage(ctx.chatId, ctx.messageId, reason).catch(() => {});

        const scamAlertHtml =
          `🕵️ <b>ការព្រមានសារបោកប្រាស់ / OTP THEFT (${analysis.scam.scamCategory})!</b>\n\n` +
          `👤 <b>អ្នកផ្ញើ៖</b> ${escape(ctx.senderName)} (${escape(senderHandle)})\n` +
          `🔴 <b>កម្រិតហានិភ័យ៖</b> <b>${analysis.scam.riskLevel}</b>\n` +
          `💬 <b>សារដើម៖</b> <blockquote>${escape(ctx.text.substring(0, 300))}</blockquote>\n` +
          `🔍 <b>ការវិភាគ AI៖</b> ${escape(reason)}\n\n` +
          `❌ <i>ហាមផ្ញើលេខកូដ OTP, ពាក្យសម្ងាត់ ឬផ្ទេរប្រាក់ជាដាច់ខាត!</i>`;

        for (const adminId of env.ADMIN_IDS) {
          await ctx.api.sendMessage(adminId.toString(), scamAlertHtml, { parse_mode: 'HTML' }).catch(() => {});
        }

        await channelArchiveService.archiveSecurityThreat(ctx.api, {
          type: 'SCAM_MESSAGE',
          title: `AI Scam / OTP Alert (${analysis.scam.scamCategory})`,
          item: ctx.text.substring(0, 120),
          riskLevel: analysis.scam.riskLevel,
          detectionReason: reason,
          senderId: ctx.senderId,
          chatId: ctx.chatId,
        });
      }

      if (analysis.reminder.hasScheduleOrTodo && analysis.reminder.title) {
        let dueAt: Date | null = null;
        if (analysis.reminder.dueIsoUtc) {
          const parsed = new Date(analysis.reminder.dueIsoUtc);
          if (!Number.isNaN(parsed.getTime())) {
            dueAt = parsed;
          }
        }

        const savedReminder = await reminderRepository.createReminder({
          chatId: ctx.chatId,
          userId: ctx.senderId,
          senderName: ctx.senderName,
          title: analysis.reminder.title,
          details: analysis.reminder.details || null,
          dueAt,
          sourceText: ctx.text.substring(0, 500),
        });

        const dueLabel = dueAt
          ? new Date(dueAt.getTime() + 7 * 3600000).toISOString().replace('T', ' ').slice(0, 16) + ' (ICT)'
          : 'មិនបានកំណត់ម៉ោងជាក់លាក់';

        const reminderNotice =
          `📅 <b>បានកត់ត្រាកាលវិភាគ / ការងារថ្មី (Smart Reminder)</b>\n\n` +
          `• <b>ចំណងជើង៖</b> ${escape(savedReminder.title)}\n` +
          `• <b>មកពី៖</b> ${escape(ctx.senderName)} (${escape(senderHandle)})\n` +
          `• <b>ពេលវេលា៖</b> <code>${dueLabel}</code>\n` +
          (savedReminder.details ? `• <b>ព័ត៌មានលម្អិត៖</b> ${escape(savedReminder.details)}\n` : '') +
          `\n🌐 <i>មើល ឬគ្រប់គ្រងលើ Web Dashboard → កាលវិភាគ (Reminders)</i>`;

        for (const adminId of env.ADMIN_IDS) {
          await ctx.api.sendMessage(adminId.toString(), reminderNotice, { parse_mode: 'HTML' }).catch(() => {});
        }
      }
    } catch (err) {
      logger.warn({ err }, 'AI silent text analysis failed');
    }

    return { hasLinkThreat, hasScamThreat };
  }
}

export const silentAnalyzerService = new SilentAnalyzerService();
