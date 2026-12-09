import { InputFile } from 'grammy';
import { getEnv } from '../../config/env.js';
import { messageRepository } from '../../database/repositories/message.repository.js';
import { aiService, type VoiceTranscription } from '../../services/ai.service.js';
import { channelArchiveService } from '../../services/channelArchive.service.js';
import { fileProtectionService } from '../../services/fileProtection.service.js';
import { silentAnalyzerService } from '../../services/silentAnalyzer.service.js';
import type { BotContext } from '../../types/index.js';
import { auditLogger, logger } from '../../utils/logger.js';

function escapeHtml(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeDiagnosticError(err: unknown): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err || 'Unknown error');
  return raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[REDACTED]')
    .replace(/key=[A-Za-z0-9._-]+/g, 'key=[REDACTED]')
    .slice(0, 240);
}

export let lastVoiceHandlerError: string | null = null;

export function formatVoiceDurationKhmer(seconds?: number): string {
  if (!seconds || seconds <= 0) return '';
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins === 0) return `${secs} វិនាទី`;
  return secs > 0 ? `${mins} នាទី ${secs} វិនាទី` : `${mins} នាទី`;
}

export function formatVoiceCardHtml(params: {
  mediaKind: 'voice' | 'video_note' | 'audio';
  senderName: string;
  senderHandle: string;
  forwardSource?: string;
  durationSeconds?: number;
  transcription: VoiceTranscription;
}): string {
  const { mediaKind, senderName, senderHandle, forwardSource, durationSeconds, transcription } = params;
  const header =
    mediaKind === 'video_note'
      ? '🎥 <b>[វីដេអូសារជាអក្សរ - VIDEO NOTE TRANSCRIPTION]</b>'
      : mediaKind === 'audio'
        ? '🎵 <b>[ឯកសារសំឡេងជាអក្សរ - AUDIO TRANSCRIPTION]</b>'
        : '🎙️ <b>[សំឡេងជាអក្សរ - VOICE TRANSCRIPTION]</b>';

  const durationText = formatVoiceDurationKhmer(durationSeconds);
  const lines = [
    header,
    '',
    `👤 <b>អ្នកផ្ញើ៖</b> ${escapeHtml(senderName)} (${escapeHtml(senderHandle)})`,
  ];

  if (forwardSource) {
    lines.push(`↪️ <b>ប្រភពដើម៖</b> ${escapeHtml(forwardSource)}`);
  }

  lines.push(
    `🗣️ <b>ភាសា៖</b> ${escapeHtml(transcription.language)}${durationText ? ` | ⏱️ <b>រយៈពេល៖</b> ${durationText}` : ''}`
  );
  lines.push(`💬 <b>ខ្លឹមសារ៖</b>\n<blockquote>"${escapeHtml(transcription.transcript)}"</blockquote>`);

  if (transcription.khmerTranslation) {
    lines.push(`🇰🇭 <b>បកប្រែជាខ្មែរ៖</b> <i>${escapeHtml(transcription.khmerTranslation)}</i>`);
  }

  lines.push(`\n💡 <b>សេចក្តីសង្ខេប៖</b> ${escapeHtml(transcription.summaryKhmer)}`);

  if (transcription.actionItemsKhmer) {
    lines.push(`📌 <b>ចំណុចសំខាន់៖</b> ${escapeHtml(transcription.actionItemsKhmer)}`);
  }

  return lines.join('\n');
}

export async function handleDocumentMessage(ctx: BotContext): Promise<void> {
  const doc = ctx.message?.document || ctx.businessMessage?.document;
  if (!doc) return;

  const filename = doc.file_name || 'unnamed_file';
  const sizeBytes = doc.file_size || 0;
  const mimeType = doc.mime_type;
  const fileId = doc.file_id;

  if (ctx.chat && ctx.from) {
    auditLogger.fileReceived(ctx.chat.id, ctx.from.id, filename, sizeBytes);
  }

  try {
    await fileProtectionService.processIncomingFile(ctx, {
      fileId,
      filename,
      mimeType,
      sizeBytes,
    });
  } catch (err) {
    logger.error({ err, filename }, 'Error handling document message');
  }
}

export async function handleAudioOrVideoMessage(ctx: BotContext): Promise<void> {
  const msg = ctx.message || ctx.businessMessage;
  const isVoice = Boolean(msg?.voice);
  const isVideoNote = Boolean(msg?.video_note);
  const isAudio = Boolean(msg?.audio);
  const media = msg?.video || msg?.video_note || msg?.audio || msg?.voice;
  if (!media) return;

  const canTranscribeAudio =
    isVoice ||
    isVideoNote ||
    (isAudio && (media.file_size || 0) <= 15 * 1024 * 1024);

  const isAdminPm = Boolean(
    ctx.isAdmin && ctx.chat?.type === 'private' && !ctx.businessMessage && msg?.message_id
  );

  // AI Speech-to-Text Transcription for voice notes, round video notes, and audio files
  if (canTranscribeAudio && aiService.isAvailable()) {
    let statusMsgId: number | undefined;

    try {
      if (ctx.chat) {
        void ctx.api.sendChatAction(ctx.chat.id, 'typing').catch(() => {});
      }

      const statusPromise = isAdminPm
        ? ctx
            .reply('⏳ កំពុងបំប្លែងសំឡេង...', {
              reply_to_message_id: msg!.message_id,
            })
            .then(sent => {
              statusMsgId = sent.message_id;
            })
            .catch(() => {})
        : Promise.resolve();

      const [tgFile] = await Promise.all([ctx.api.getFile(media.file_id), statusPromise]);

      let transcription: VoiceTranscription | null = null;
      let buffer: Buffer | null = null;

      if (tgFile.file_path) {
        const env = getEnv();
        const url = `https://api.telegram.org/file/bot${env.BOT_TOKEN}/${tgFile.file_path}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (res.ok) {
          buffer = Buffer.from(await res.arrayBuffer());
          const mimeType = isVideoNote
            ? 'video/mp4'
            : isVoice
              ? 'audio/ogg'
              : (msg?.audio?.mime_type || 'audio/mpeg');
          const duration =
            'duration' in media && typeof media.duration === 'number' ? media.duration : undefined;

          transcription = await aiService.transcribeVoiceNote(buffer, mimeType, duration);
        }
      }

      if (transcription && buffer) {
        const senderName =
          [msg?.from?.first_name, msg?.from?.last_name].filter(Boolean).join(' ') || 'ភ្ញៀវ';
        const senderHandle = msg?.from?.username ? `@${msg.from.username}` : `ID: ${msg?.from?.id || 'unknown'}`;
        const duration =
          'duration' in media && typeof media.duration === 'number' ? media.duration : undefined;

        const forwardOrigin = (msg as any)?.forward_origin;
        const forwardSource: string | undefined =
          forwardOrigin?.sender_user?.first_name ||
          forwardOrigin?.sender_user_name ||
          forwardOrigin?.sender_chat?.title ||
          forwardOrigin?.chat?.title ||
          (msg as any)?.forward_from?.first_name ||
          undefined;

        const dbParts = [
          transcription.transcript,
          transcription.khmerTranslation ? `(បកប្រែ: ${transcription.khmerTranslation})` : '',
          `(សង្ខេប: ${transcription.summaryKhmer})`,
          transcription.actionItemsKhmer ? `(ចំណុចសំខាន់: ${transcription.actionItemsKhmer})` : '',
        ].filter(Boolean);
        const formattedDbText = dbParts.join('\n');

        const mediaKind: 'voice' | 'video_note' | 'audio' = isVideoNote
          ? 'video_note'
          : isAudio
            ? 'audio'
            : 'voice';

        const cardHtml = formatVoiceCardHtml({
          mediaKind,
          senderName,
          senderHandle,
          forwardSource,
          durationSeconds: duration,
          transcription,
        });

        // 1. Reply to Admin PM IMMEDIATELY (do not wait on DB or Archive Channel upload)
        if (isAdminPm && ctx.chat && msg?.message_id) {
          if (statusMsgId) {
            const edited = await ctx.api
              .editMessageText(ctx.chat.id, statusMsgId, cardHtml, { parse_mode: 'HTML' })
              .then(() => true)
              .catch(() => false);
            if (!edited) {
              await ctx
                .reply(cardHtml, {
                  reply_to_message_id: msg.message_id,
                  parse_mode: 'HTML',
                })
                .catch(() => {});
            }
          } else {
            await ctx
              .reply(cardHtml, {
                reply_to_message_id: msg.message_id,
                parse_mode: 'HTML',
              })
              .catch(() => {});
          }
        }

        // 2. Persist DB transcript, deliver to Archive Channel (preferring file_id), and run silent analysis in parallel
        const backgroundTasks: Promise<unknown>[] = [];

        if (ctx.chat && msg?.message_id) {
          backgroundTasks.push(
            messageRepository
              .saveVoiceTranscript(String(ctx.chat.id), msg.message_id, formattedDbText)
              .catch(() => {})
          );
        }

        backgroundTasks.push(
          (async () => {
            const channelId = await channelArchiveService.getChannelId();
            if (!channelId) return;

            const sendTextFallback = async () => {
              await ctx.api
                .sendMessage(channelId, cardHtml, { parse_mode: 'HTML' })
                .catch(() => {});
            };

            if (mediaKind === 'voice') {
              if (cardHtml.length <= 1000) {
                await ctx.api
                  .sendVoice(channelId, media.file_id, {
                    caption: cardHtml,
                    parse_mode: 'HTML',
                  })
                  .catch(() =>
                    ctx.api.sendVoice(channelId, new InputFile(buffer!, 'voice_note.ogg'), {
                      caption: cardHtml,
                      parse_mode: 'HTML',
                    })
                  )
                  .catch(sendTextFallback);
              } else {
                await ctx.api
                  .sendVoice(channelId, media.file_id, {
                    caption: `🎙️ សំឡេងពី ${escapeHtml(senderName)} (${escapeHtml(senderHandle)})`,
                    parse_mode: 'HTML',
                  })
                  .catch(() =>
                    ctx.api.sendVoice(channelId, new InputFile(buffer!, 'voice_note.ogg'), {
                      caption: `🎙️ សំឡេងពី ${escapeHtml(senderName)} (${escapeHtml(senderHandle)})`,
                      parse_mode: 'HTML',
                    })
                  )
                  .catch(() => {});
                await sendTextFallback();
              }
            } else if (mediaKind === 'video_note') {
              await ctx.api
                .sendVideoNote(channelId, media.file_id)
                .catch(() => ctx.api.sendVideoNote(channelId, new InputFile(buffer!, 'video_note.mp4')))
                .catch(() => {});
              await sendTextFallback();
            } else {
              const audioFilename =
                ('file_name' in media && typeof media.file_name === 'string' && media.file_name) ||
                'audio_note.mp3';
              if (cardHtml.length <= 1000) {
                await ctx.api
                  .sendAudio(channelId, media.file_id, {
                    caption: cardHtml,
                    parse_mode: 'HTML',
                  })
                  .catch(() =>
                    ctx.api.sendAudio(channelId, new InputFile(buffer!, audioFilename), {
                      caption: cardHtml,
                      parse_mode: 'HTML',
                    })
                  )
                  .catch(sendTextFallback);
              } else {
                await ctx.api
                  .sendAudio(channelId, media.file_id, {
                    caption: `🎵 សំឡេងពី ${escapeHtml(senderName)} (${escapeHtml(senderHandle)})`,
                    parse_mode: 'HTML',
                  })
                  .catch(() =>
                    ctx.api.sendAudio(channelId, new InputFile(buffer!, audioFilename), {
                      caption: `🎵 សំឡេងពី ${escapeHtml(senderName)} (${escapeHtml(senderHandle)})`,
                      parse_mode: 'HTML',
                    })
                  )
                  .catch(() => {});
                await sendTextFallback();
              }
            }
          })()
        );

        if (!ctx.isAdmin && ctx.chat && msg?.message_id) {
          const combinedText = [
            transcription.transcript,
            transcription.khmerTranslation,
            transcription.summaryKhmer,
            transcription.actionItemsKhmer,
          ]
            .filter(Boolean)
            .join('\n');

          backgroundTasks.push(
            silentAnalyzerService
              .processIncomingText({
                api: ctx.api,
                chatId: String(ctx.chat.id),
                messageId: msg.message_id,
                senderId: String(msg.from?.id || 'unknown'),
                senderName,
                senderUsername: msg.from?.username,
                text: combinedText,
                sourceLabel: ctx.businessMessage ? 'Voice Note (Business)' : 'Voice Note',
              })
              .catch(err => logger.warn({ err }, 'Silent voice transcript analysis failed'))
          );
        }

        await Promise.allSettled(backgroundTasks);
        return;
      }

      // Transcription returned null -> notify Admin PM instead of staying silent
      if (isAdminPm && ctx.chat && msg?.message_id) {
        const aiHint = aiService.lastErrorSummary ? `\n<code>${escapeHtml(sanitizeDiagnosticError(aiService.lastErrorSummary))}</code>` : '';
        const failText = `⚠️ មិនអាចបំប្លែងសំឡេងបានទេនៅពេលនេះ (AI ឆ្លើយតបយឺត ឬសំឡេងមិនច្បាស់)។ សូមសាកល្បងម្ដងទៀត។${aiHint}`;
        if (statusMsgId) {
          await ctx.api
            .editMessageText(ctx.chat.id, statusMsgId, failText, { parse_mode: 'HTML' })
            .catch(() => {});
        } else {
          await ctx.reply(failText, { reply_to_message_id: msg.message_id, parse_mode: 'HTML' }).catch(() => {});
        }
      }
    } catch (err) {
      const safeErr = sanitizeDiagnosticError(err);
      lastVoiceHandlerError = safeErr;
      logger.error({ err, safeErr }, 'Error transcribing voice/audio message');
      if (isAdminPm && ctx.chat && msg?.message_id) {
        const errText = `⚠️ មានបញ្ហាក្នុងការបំប្លែងសំឡេង។ សូមសាកល្បងម្ដងទៀត។\n<code>${escapeHtml(safeErr)}</code>`;
        if (statusMsgId) {
          await ctx.api.editMessageText(ctx.chat.id, statusMsgId, errText, { parse_mode: 'HTML' }).catch(() => {});
        } else {
          await ctx.reply(errText, { reply_to_message_id: msg.message_id, parse_mode: 'HTML' }).catch(() => {});
        }
      }
    }
  }

  let filename: string | undefined;
  if ('file_name' in media && typeof media.file_name === 'string') {
    filename = media.file_name;
  } else if ('title' in media && typeof media.title === 'string') {
    filename = `${media.title}.mp3`;
  } else if (isVoice) {
    filename = 'voice_note.ogg';
  }

  if (!filename) return;

  const sizeBytes = media.file_size || 0;
  const mimeType = 'mime_type' in media ? media.mime_type : undefined;
  const fileId = media.file_id;

  try {
    await fileProtectionService.processIncomingFile(ctx, {
      fileId,
      filename,
      mimeType,
      sizeBytes,
    });
  } catch (err) {
    logger.error({ err, filename }, 'Error handling audio/video message');
  }
}

export async function handlePhotoMessage(ctx: BotContext): Promise<void> {
  const incoming = ctx.message || ctx.businessMessage;
  const photos = incoming?.photo;
  if (!photos || photos.length === 0) return;

  if (!aiService.isAvailable()) return;

  try {
    // Get highest resolution photo (last element in array)
    const photo = photos[photos.length - 1]!;
    const tgFile = await ctx.api.getFile(photo.file_id);
    if (!tgFile.file_path) return;

    const env = getEnv();
    const url = `https://api.telegram.org/file/bot${env.BOT_TOKEN}/${tgFile.file_path}`;
    const res = await fetch(url);
    if (!res.ok) return;

    const buffer = Buffer.from(await res.arrayBuffer());

    // 1. Check for Bank Slip / Payment Receipt
    const slip = await aiService.analyzeBankSlip(buffer, 'image/jpeg');

    if (slip && slip.isBankSlip && slip.status === 'VERIFIED') {
      // Archive bank slip silently to Private Channel (Do NOT reply into user chat)
      if (ctx.chat) {
        await channelArchiveService.archiveBankSlip(
          ctx.api,
          slip,
          photo.file_id,
          incoming?.from?.first_name || 'ភ្ញៀវ',
          String(ctx.chat.id)
        );
      }
      return;
    }

    // 2. Check for QR Code (Phishing, Telegram Login Hijacking, or Bakong Payment)
    const qr = await aiService.analyzeQrCode(buffer, 'image/jpeg');
    if (qr && qr.isQrCode) {
      const escape = (s?: string) => (s ? s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : 'N/A');

      if (qr.qrType === 'TELEGRAM_LOGIN' || qr.isPhishingOrSuspicious) {
        // Alert Admin directly in Telegram PM so SOCHEAT knows without replying in chat
        const sender = incoming?.from?.first_name || 'ភ្ញៀវ';
        const senderHandle = incoming?.from?.username ? `@${incoming.from.username}` : `ID: ${incoming?.from?.id || 'unknown'}`;

        for (const adminId of env.ADMIN_IDS) {
          try {
            await ctx.api.sendMessage(
              adminId.toString(),
              `🚨 <b>ការព្រមាន DANGEROUS QR CODE!</b>\n\n` +
              `👤 <b>អ្នកផ្ញើ៖</b> ${sender} (${senderHandle})\n` +
              `⚠️ <b>ប្រភេទ QR៖</b> <code>${qr.qrType}</code>\n` +
              `🔴 <b>កម្រិតគ្រោះថ្នាក់៖</b> <b>CRITICAL (លួចគណនី Telegram Login)</b>\n` +
              `🔍 <b>កូដ៖</b> <code>${escape(qr.decodedContent)}</code>\n` +
              `💡 <b>វិភាគ៖</b> ${qr.summaryKhmer}\n\n` +
              `❌ <i>សូមកុំស្កេនរូបភាព QR នេះជាដាច់ខាត!</i>`,
              { parse_mode: 'HTML' }
            );
          } catch {
            // ignore send error
          }
        }

        if (ctx.chat) {
          await channelArchiveService.archiveSecurityThreat(ctx.api, {
            type: 'MALICIOUS_QR',
            title: 'Dangerous QR Code Detected',
            item: qr.decodedContent || 'Telegram Login QR',
            riskLevel: 'CRITICAL',
            detectionReason: qr.threatDetails || qr.summaryKhmer,
            senderId: String(incoming?.from?.id || 'unknown'),
            chatId: String(ctx.chat.id),
          });
        }
        return;
      }

      if (qr.qrType === 'PAYMENT_KHQR') {
        // KHQR payment code recognized - silently record or ignore (No reply in chat)
        return;
      }
    }
  } catch (err) {
    logger.error({ err }, 'Error in handlePhotoMessage');
  }
}
