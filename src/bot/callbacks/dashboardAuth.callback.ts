import { InlineKeyboard } from 'grammy';
import { dashboardAuthService } from '../../services/dashboardAuth.service.js';
import type { BotContext } from '../../types/index.js';

export async function handleDashboardAuthCallback(ctx: BotContext): Promise<void> {
  if (!ctx.isAdmin) {
    await ctx.answerCallbackQuery({ text: '⛔ Unauthorized', show_alert: true });
    return;
  }

  const data = ctx.callbackQuery?.data || '';
  const [, action, requestId] = data.split(':');
  if (!action || !requestId) return;

  const approve = action === 'approve';
  const ok = dashboardAuthService.resolvePending2FA(requestId, approve);

  if (!ok) {
    await ctx.answerCallbackQuery({ text: '⏰ សំណើនេះផុតកំណត់ ឬត្រូវបានដោះស្រាយរួចហើយ។', show_alert: true });
    await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() }).catch(() => {});
    return;
  }

  await ctx.answerCallbackQuery({
    text: approve ? '✅ បានអនុញ្ញាតឱ្យចូល Dashboard!' : '❌ បានបដិសេធការចូល Dashboard!',
  });

  await ctx
    .editMessageText(
      approve
        ? `✅ <b>[2FA APPROVED]</b>\nលោកអ្នកបានអនុញ្ញាតឱ្យចូល Web Dashboard ដោយជោគជ័យ! (ID: <code>${requestId}</code>)`
        : `❌ <b>[2FA DENIED]</b>\nលោកអ្នកបានបដិសេធការចូល Web Dashboard ហើយ! (ID: <code>${requestId}</code>)`,
      { parse_mode: 'HTML' }
    )
    .catch(() => {});
}
