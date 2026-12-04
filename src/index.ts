import { run, type RunnerHandle } from '@grammyjs/runner';
import { createBot } from './bot/bot.js';
import { getEnv, resolveBotTransport } from './config/env.js';
import { prisma } from './database/prisma.js';
import { blockedExtensionRepository } from './database/repositories/blockedExtension.repository.js';
import { createHttpServer, type BotRuntimeStatus } from './server/health.js';
import { dailyReportService } from './services/dailyReport.service.js';
import { rateLimitService } from './services/rateLimit.service.js';
import { systemMaintenanceService } from './services/systemMaintenance.service.js';
import { auditLogger, logger } from './utils/logger.js';

async function bootstrap() {
  const env = getEnv();
  const transport = resolveBotTransport(env);
  logger.info(
    { mode: transport.mode, configuredMode: env.BOT_MODE, nodeEnv: env.NODE_ENV },
    '🚀 Initializing Telegram Security Bot...'
  );

  // 1. Initialize Bot instance & start HTTP Server immediately so /health & /telegram/webhook bind fast
  const bot = createBot();
  let isShuttingDown = false;
  let runner: RunnerHandle | null = null;
  let botRunning = false;

  const getBotStatus = (): BotRuntimeStatus => ({
    mode: transport.mode,
    running: botRunning,
    webhookUrl: transport.webhookUrl,
  });

  const server = createHttpServer(bot, getBotStatus);
  server.listen(env.PORT, () => {
    logger.info(`🌐 Health server listening on port ${env.PORT} (/health, /ready)`);
  });

  // 2. Seed default blocked extensions & settings in database (Silent Mode / No Auto-Reply by default)
  try {
    await blockedExtensionRepository.seedDefaultsIfEmpty();
    const busyMsg = 'សូមរង់ចាំការឆ្លើយតបពី SOCHEAT បន្តិច ពេលនេះគាត់កំពុងជាប់រវល់។';
    await prisma.botSetting.upsert({
      where: { key: 'AUTO_REPLY_ENABLED' },
      update: { value: 'false' },
      create: { key: 'AUTO_REPLY_ENABLED', value: 'false', description: 'Master switch for auto-replying in chats' },
    });
    await prisma.botSetting.upsert({
      where: { key: 'BUSY_MODE' },
      update: { value: 'false' },
      create: { key: 'BUSY_MODE', value: 'false', description: 'Enable universal busy auto-reply' },
    });
    const fallback = await prisma.botSetting.findUnique({ where: { key: 'FALLBACK_REPLY_TEXT' } });
    if (!fallback) {
      await prisma.botSetting.create({
        data: { key: 'FALLBACK_REPLY_TEXT', value: busyMsg, description: 'Fallback reply message' },
      });
    }
    logger.info('Default database records verified. Silent Mode active (Auto-Reply disabled).');
  } catch (err) {
    logger.warn({ err }, 'Could not seed defaults (database may not be connected yet)');
  }

  // 3. Start Daily 8:00 PM Summary Digest Scheduler & Smart Reminder / Maintenance Scheduler
  dailyReportService.startDailyScheduler(bot.api);
  systemMaintenanceService.startMaintenanceScheduler(bot.api);

  // 4. Start Telegram Bot according to resolved transport (webhook on Render/production, polling locally)
  const allowedUpdates = [
    'message',
    'edited_message',
    'callback_query',
    'business_connection',
    'business_message',
    'edited_business_message',
    'deleted_business_messages',
  ] as const;

  const startPollingLoop = async () => {
    if (isShuttingDown) return;
    try {
      await bot.api.deleteWebhook({ drop_pending_updates: false }).catch(() => {});
      runner = run(bot, {
        runner: {
          fetch: {
            allowed_updates: [...allowedUpdates],
          },
        },
      });
      botRunning = true;
      auditLogger.botStarted('polling', env.PORT);
      logger.info('🤖 Bot is running via long-polling with concurrent runner (Secretary/Business enabled)');

      const runnerTask = runner.task();
      if (runnerTask) {
        runnerTask
          .then(() => {
            if (!isShuttingDown) {
              botRunning = false;
              logger.warn('Polling runner stopped unexpectedly. Restarting in 5s...');
              setTimeout(() => void startPollingLoop(), 5000);
            }
          })
          .catch(err => {
            botRunning = false;
            if (!isShuttingDown) {
              logger.error({ err: err?.message || String(err) }, 'Polling runner error (e.g. 409 deploy overlap). Restarting in 5s...');
              setTimeout(() => void startPollingLoop(), 5000);
            }
          });
      }
    } catch (err: any) {
      botRunning = false;
      if (!isShuttingDown) {
        logger.error({ err: err?.message || String(err) }, 'Failed to start polling runner. Retrying in 5s...');
        setTimeout(() => void startPollingLoop(), 5000);
      }
    }
  };

  if (transport.mode === 'webhook' && transport.webhookUrl) {
    await bot.init().catch(err => logger.warn({ err }, 'bot.init warning'));
    const registerWebhook = async () => {
      try {
        await bot.api.setWebhook(transport.webhookUrl!, {
          secret_token: transport.webhookSecret,
          allowed_updates: [...allowedUpdates],
        });
        botRunning = true;
        auditLogger.botStarted('webhook', env.PORT);
        logger.info(`Webhook registered at: ${transport.webhookUrl}`);
      } catch (err: any) {
        logger.error({ err: err?.message || String(err) }, 'setWebhook failed, retrying in 3s...');
        setTimeout(() => void registerWebhook(), 3000);
      }
    };
    await registerWebhook();
  } else {
    await startPollingLoop();
  }

  // 5. Graceful Shutdown Handlers
  const shutdown = async (signal: string) => {
    isShuttingDown = true;
    botRunning = false;
    logger.info({ signal }, 'Graceful shutdown initiated...');

    try {
      if (runner) {
        await runner.stop();
        logger.info('Bot polling runner stopped.');
      }

      await new Promise<void>(resolve => {
        server.close(() => {
          logger.info('HTTP server closed.');
          resolve();
        });
      });

      await rateLimitService.close();
      logger.info('Redis connection closed.');

      await prisma.$disconnect();
      logger.info('PostgreSQL database disconnected.');

      logger.info('✅ Shutdown completed successfully.');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error occurred during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch(err => {
  logger.fatal({ err }, 'Fatal error during bootstrap');
  process.exit(1);
});
