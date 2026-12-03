import { Bot } from 'grammy';
import { getEnv } from '../config/env.js';
import type { BotContext } from '../types/index.js';
import { auditLogger, logger } from '../utils/logger.js';
import {
  handleAdminPanelCallback,
} from './callbacks/adminPanel.callback.js';
import { handleDashboardAuthCallback } from './callbacks/dashboardAuth.callback.js';
import {
  handleLanguageCallback,
  handleModerationCallback,
} from './callbacks/moderation.callback.js';
import {
  handle2FACommand,
  handleAdminCommand,
  handleArchiveCommand,
  handleBackupCommand,
  handleBusyCommand,
  handleDailyReportCommand,
  handleFaceCommand,
  handleLogsCommand,
  handlePendingCommand,
  handleRemindersCommand,
  handleScanCommand,
  handleSettingsCommand,
  handleSilentCommand,
  handleStatsCommand,
  handleUsersCommand,
} from './commands/admin.command.js';
import {
  handleAddBlockedCommand,
  handleBlockedCommand,
  handleDelBlockedCommand,
} from './commands/blocked.command.js';
import {
  handleAddKeywordCommand,
  handleDelKeywordCommand,
  handleKeywordsCommand,
} from './commands/keyword.command.js';
import {
  handleHelpCommand,
  handleLangCommand,
  handleMenuCommand,
  handleStartCommand,
} from './commands/user.command.js';
import {
  handleAudioOrVideoMessage,
  handleDocumentMessage,
  handlePhotoMessage,
} from './handlers/file.handler.js';
import { handleBusinessConnection, handleBusinessTextMessage } from './handlers/business.handler.js';
import { handleTextMessage } from './handlers/message.handler.js';
import {
  handleDeletedBusinessMessages,
  handleDeletedCommand,
  handleEditedBusinessMessage,
  handleEditedMessage,
} from './handlers/messageEvent.handler.js';
import { authMiddleware, requireAdmin } from './middleware/auth.middleware.js';
import { loggerMiddleware } from './middleware/logger.middleware.js';
import { rateLimitMiddleware } from './middleware/rateLimit.middleware.js';

export function createBot(): Bot<BotContext> {
  const env = getEnv();
  const bot = new Bot<BotContext>(env.BOT_TOKEN);

  // Centralized Error Handling - NEVER leak secrets or internal stack traces to users
  bot.catch(err => {
    const ctx = err.ctx;
    logger.error(
      {
        err: err.error instanceof Error ? err.error.message : String(err.error),
        updateId: ctx.update.update_id,
        chatId: ctx.chat?.id,
        userId: ctx.from?.id,
      },
      'Unhandled error in Telegram bot update'
    );

    auditLogger.error('Unhandled Telegram bot error', err.error, {
      updateId: ctx.update.update_id,
    });

    try {
      ctx
        .reply(
          '⚠️ An unexpected error occurred while processing your request. Please try again later.'
        )
        .catch(() => {});
    } catch {
      // ignore send error
    }
  });

  // Global Middlewares
  bot.use(authMiddleware);
  bot.use(rateLimitMiddleware);
  bot.use(loggerMiddleware);

  // Public User Commands
  bot.command('start', handleStartCommand);
  bot.command('help', handleHelpCommand);
  bot.command('menu', handleMenuCommand);
  bot.command('lang', handleLangCommand);
  bot.command('language', handleLangCommand);

  // Administrator Commands (Guarded by requireAdmin)
  bot.command('admin', requireAdmin, handleAdminCommand);
  bot.command('stats', requireAdmin, handleStatsCommand);
  bot.command('pending', requireAdmin, handlePendingCommand);
  bot.command('settings', requireAdmin, handleSettingsCommand);
  bot.command('logs', requireAdmin, handleLogsCommand);
  bot.command('busy', requireAdmin, handleBusyCommand);
  bot.command(['deleted', 'deleted_messages'], requireAdmin, handleDeletedCommand);
  bot.command('archive', requireAdmin, handleArchiveCommand);
  bot.command('users', requireAdmin, handleUsersCommand);
  bot.command(['report', 'daily'], requireAdmin, handleDailyReportCommand);
  bot.command(['silent', 'autoreply'], requireAdmin, handleSilentCommand);
  bot.command('scan', requireAdmin, handleScanCommand);
  bot.command(['reminders', 'todo'], requireAdmin, handleRemindersCommand);
  bot.command('backup', requireAdmin, handleBackupCommand);
  bot.command('2fa', requireAdmin, handle2FACommand);
  bot.command(['face', 'faceid'], requireAdmin, handleFaceCommand);

  // Keyword Management Commands
  bot.command('keywords', requireAdmin, handleKeywordsCommand);
  bot.command('replies', requireAdmin, handleKeywordsCommand);
  bot.command('addkeyword', requireAdmin, handleAddKeywordCommand);
  bot.command('addreply', requireAdmin, handleAddKeywordCommand);
  bot.command('delkeyword', requireAdmin, handleDelKeywordCommand);
  bot.command('delreply', requireAdmin, handleDelKeywordCommand);

  // Blocked Extension Management Commands
  bot.command('blocked', requireAdmin, handleBlockedCommand);
  bot.command('addblocked', requireAdmin, handleAddBlockedCommand);
  bot.command('delblocked', requireAdmin, handleDelBlockedCommand);

  // Callback Query Handlers
  bot.callbackQuery(/^mod:/, handleModerationCallback);
  bot.callbackQuery(/^admin:/, handleAdminPanelCallback);
  bot.callbackQuery(/^lang:/, handleLanguageCallback);
  bot.callbackQuery(/^dashauth:/, handleDashboardAuthCallback);

  // Message Handlers
  bot.on('business_connection', handleBusinessConnection);
  bot.on('deleted_business_messages', handleDeletedBusinessMessages);
  bot.on('edited_business_message', handleEditedBusinessMessage);
  bot.on('edited_message', handleEditedMessage);
  bot.on('business_message:text', handleBusinessTextMessage);
  bot.on('business_message:photo', handlePhotoMessage);
  bot.on('business_message:document', handleDocumentMessage);
  bot.on(
    ['business_message:video', 'business_message:audio', 'business_message:voice', 'business_message:video_note'],
    handleAudioOrVideoMessage
  );
  bot.on('message:photo', handlePhotoMessage);
  bot.on('message:document', handleDocumentMessage);
  bot.on(
    ['message:video', 'message:audio', 'message:voice', 'message:video_note'],
    handleAudioOrVideoMessage
  );
  bot.on('message:text', handleTextMessage);

  return bot;
}
