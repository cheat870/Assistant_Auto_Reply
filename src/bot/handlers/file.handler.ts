import { InputFile } from 'grammy';
import { getEnv } from '../../config/env.js';
import { messageRepository } from '../../database/repositories/message.repository.js';
import { aiService, type VoiceTranscription } from '../../services/ai.service.js';
import { channelArchiveService } from '../../services/channelArchive.service.js';
import { fileProtectionService } from '../../services/fileProtection.service.js';
import { silentAnalyzerService } from '../../services/silentAnalyzer.service.js';
import type { BotContext } from '../../types/index.js';
import { auditLogger, logger } from '../../utils/logger.js';

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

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

  // AI Speech-to-Text Transcription for voice notes, round video notes, and audio files
  if (canTranscribeAudio && aiService.isAvailable()) {
    try {
      const tgFile = await ctx.api.getFile(media.file_id);
      if (tgFile.file_path) {
        const env = getEnv();
        const url = `https://api.telegram.org/file/bot${env.BOT_TOKEN}/${tgFile.file_path}`;
        const res = await fetch(url);
        if (res.ok) {
          const buffer = Buffer.from(await res.arrayBuffer());
          const mimeType = isVideoNote
            ? 'video/mp4'
            : isVoice
              ? 'audio/ogg'
              : (msg?.audio?.mime_type || 'audio/mpeg');
          const duration =
            'duration' in media && typeof media.duration === 'number' ? media.duration : undefined;

          const transcription = await aiService.transcribeVoiceNote(buffer, mimeType, duration);
          if (transcription) {
            const senderName =
              [msg?.from?.first_name, msg?.from?.last_name].filter(Boolean).join(' ') || 'ភ្ញៀវ';
            const senderHandle = msg?.from?.username ? `@${msg.from.username}` : `ID: ${msg?.from?.id || 'unknown'}`;

            const forwardOrigin = (msg as any)?.forward_origin;
            const forwardSource: string | undefined =
              forwardOrigin?.sender_user?.first_name ||
              forwardOrigin?.sender_user_name ||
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

            // Persist transcript to database for Web Dashboard viewing & searching
            if (ctx.chat && msg?.message_id) {
              await messageRepository
                .saveVoiceTranscript(String(ctx.chat.id), msg.message_id, formattedDbText)
                .catch(() => {});
            }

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

            // Deliver playable audio + rich transcription card silently to Private Archive Channel
            const channelId = await channelArchiveService.getChannelId();
            if (channelId) {
              const sendTextFallback = async () => {
                await ctx.api
                  .sendMessage(channelId, cardHtml, { parse_mode: 'HTML' })
                  .catch(() => {});
              };

              if (mediaKind === 'voice') {
                if (cardHtml.length <= 1000) {
                  await ctx.api
                    .sendVoice(channelId, new InputFile(buffer, 'voice_note.ogg'), {
                      caption: cardHtml,
                      parse_mode: 'HTML',
                    })
                    .catch(sendTextFallback);
                } else {
                  await ctx.api
                    .sendVoice(channelId, new InputFile(buffer, 'voice_note.ogg'), {
                      caption: `🎙️ សំឡេងពី ${escapeHtml(senderName)} (${escapeHtml(senderHandle)})`,
                      parse_mode: 'HTML',
                    })
                    .catch(() => {});
                  await sendTextFallback();
                }
              } else if (mediaKind === 'video_note') {
                await ctx.api
                  .sendVideoNote(channelId, new InputFile(buffer, 'video_note.mp4'))
                  .catch(() => {});
                await sendTextFallback();
              } else {
                const audioFilename =
                  ('file_name' in media && typeof media.file_name === 'string' && media.file_name) ||
                  'audio_note.mp3';
                if (cardHtml.length <= 1000) {
                  await ctx.api
                    .sendAudio(channelId, new InputFile(buffer, audioFilename), {
                      caption: cardHtml,
                      parse_mode: 'HTML',
                    })
                    .catch(sendTextFallback);
                } else {
                  await ctx.api
                    .sendAudio(channelId, new InputFile(buffer, audioFilename), {
                      caption: `🎵 សំឡេងពី ${escapeHtml(senderName)} (${escapeHtml(senderHandle)})`,
                      parse_mode: 'HTML',
                    })
                    .catch(() => {});
                  await sendTextFallback();
                }
              }
            }

            // If Admin sent or forwarded this voice/audio directly in Bot PM, reply right there
            if (ctx.isAdmin && ctx.chat?.type === 'private' && !ctx.businessMessage && msg?.message_id) {
              await ctx
                .reply(cardHtml, {
                  reply_to_message_id: msg.message_id,
                  parse_mode: 'HTML',
                })
                .catch(() => {});
            }

            // Run AI Scam Detector & Smart Reminder Extractor silently on transcribed voice content
            if (!ctx.isAdmin && ctx.chat && msg?.message_id) {
              const combinedText = [
                transcription.transcript,
                transcription.khmerTranslation,
                transcription.summaryKhmer,
                transcription.actionItemsKhmer,
              ]
                .filter(Boolean)
                .join('\n');

              await silentAnalyzerService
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
                .catch(err => logger.warn({ err }, 'Silent voice transcript analysis failed'));
            }

            return;
          }
        }
      }
    } catch (err) {
      logger.error({ err }, 'Error transcribing voice/audio message');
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
