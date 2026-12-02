import { getEnv } from '../../config/env.js';
import { aiService } from '../../services/ai.service.js';
import { autoReplyService } from '../../services/autoReply.service.js';
import { linkScannerService } from '../../services/linkScanner.service.js';
import { silentAnalyzerService } from '../../services/silentAnalyzer.service.js';
import type { BotContext } from '../../types/index.js';
import { auditLogger, logger } from '../../utils/logger.js';

export async function handleTextMessage(ctx: BotContext): Promise<void> {
  const text = ctx.message?.text || ctx.message?.caption;
  if (!text) return;

  // Ignore bot commands
  if (text.startsWith('/')) return;

  const isPrivateAdminLab =
    Boolean(ctx.isAdmin) && ctx.chat?.type === 'private' && !ctx.businessMessage;
  const isForwarded = Boolean((ctx.message as any)?.forward_origin || (ctx.message as any)?.forward_from);
  const extractedUrls = linkScannerService.extractUrls(text);

  // Forward-to-Scan Lab: When Admin forwards a message or pastes a URL directly to the Bot in private chat
  if (isPrivateAdminLab && (isForwarded || extractedUrls.length > 0)) {
    const reports: string[] = [];

    for (const u of extractedUrls.slice(0, 3)) {
      const scan = await linkScannerService.scanUrl(u);
      reports.push(linkScannerService.formatScanReport(scan));
    }

    const aiAnalysis = await aiService.analyzeIncomingTextSilently(text, 'Forwarded/Admin Input');
    if (aiAnalysis.scam.isScamOrOtpTheft) {
      const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      reports.push(
        `🕵️ <b>[ការវិភាគ AI Scam / OTP Detection]</b>\n` +
        `• <b>ប្រភេទ៖</b> <code>${aiAnalysis.scam.scamCategory}</code> (${aiAnalysis.scam.riskLevel})\n` +
        `• <b>លទ្ធផល៖</b> ${escape(aiAnalysis.scam.reasonKhmer)}`
      );
    } else if (reports.length === 0 && isForwarded) {
      reports.push(
        `✅ <b>[លទ្ធផល Forward-to-Scan]</b>\n\n` +
        `សារដែលបាន Forward មកនេះមិនមាន Link គ្រោះថ្នាក់ ឬសញ្ញាបោកប្រាស់ (OTP/Scam) ច្បាស់លាស់ឡើយ។`
      );
    }

    if (reports.length > 0) {
      await ctx.reply(reports.join('\n\n━━━━━━━━━━━━━━\n\n'), {
        reply_to_message_id: ctx.message?.message_id,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
      return;
    }
  }

  // Silent Security & Reminder Analysis for regular/non-admin messages
  if (!ctx.isAdmin && ctx.chat && ctx.message) {
    const senderName = [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' ') || 'ភ្ញៀវ';
    const silentResult = await silentAnalyzerService.processIncomingText({
      api: ctx.api,
      chatId: String(ctx.chat.id),
      messageId: ctx.message.message_id,
      senderId: String(ctx.from?.id || 'unknown'),
      senderName,
      senderUsername: ctx.from?.username,
      text,
      sourceLabel: ctx.chat.type === 'private' ? 'Bot PM' : 'Group Chat',
    });

    if (silentResult.hasLinkThreat || silentResult.hasScamThreat) {
      return;
    }
  }

  // Silent Mode check: Do not send any automated replies in chats unless explicitly enabled
  const isAutoReplyAllowed = await autoReplyService.isAutoReplyEnabled();
  if (!isAutoReplyAllowed) return;

  const env = getEnv();

  // 1. Try Smart AI Auto-Reply with Google Gemini if configured
  if (aiService.isAvailable() && env.AI_AUTO_REPLY_ENABLED) {
    try {
      const senderName = ctx.from?.first_name || 'ភ្ញៀវ';
      const aiReply = await aiService.generateSmartAutoReply(text, senderName);
      if (aiReply) {
        await ctx.reply(aiReply, {
          reply_to_message_id: ctx.message?.message_id,
          parse_mode: 'HTML',
        });
        if (ctx.chat) {
          auditLogger.autoReplySent(ctx.chat.id, 'GEMINI_AI', 'AI_GENERATED');
        }
        return;
      }
    } catch (err) {
      logger.warn({ err }, 'Gemini AI reply failed, falling back to standard auto-reply');
    }
  }

  // 2. Standard Busy Mode or Keyword matching
  const match = await autoReplyService.findReply(text, ctx.chat?.id ? String(ctx.chat.id) : null);
  if (match) {
    await ctx.reply(match.reply, {
      reply_to_message_id: ctx.message?.message_id,
    });

    if (ctx.chat) {
      auditLogger.autoReplySent(ctx.chat.id, match.matchedKeyword, match.matchType);
    }
  }
}
