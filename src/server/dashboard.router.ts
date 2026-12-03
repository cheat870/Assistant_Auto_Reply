import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Api } from 'grammy';
import { prisma } from '../database/prisma.js';
import { adminService } from '../services/admin.service.js';
import { keywordRepository } from '../database/repositories/keyword.repository.js';
import { messageRepository } from '../database/repositories/message.repository.js';
import { botSettingRepository } from '../database/repositories/botSetting.repository.js';
import { domainRuleRepository } from '../database/repositories/domainRule.repository.js';
import { reminderRepository } from '../database/repositories/reminder.repository.js';
import { userRepository } from '../database/repositories/user.repository.js';
import { autoReplyService } from '../services/autoReply.service.js';
import { backupService } from '../services/backup.service.js';
import { dailyReportService } from '../services/dailyReport.service.js';
import { dashboardAuthService } from '../services/dashboardAuth.service.js';
import { linkScannerService } from '../services/linkScanner.service.js';
import { ownerFaceService } from '../services/ownerFace.service.js';
import { systemMaintenanceService } from '../services/systemMaintenance.service.js';
import { webauthnService } from '../services/webauthn.service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function handleDashboardRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  botApi?: Api
): Promise<boolean> {
  // 0. Serve PWA Manifest, Icon & Lightweight Service Worker
  if (req.method === 'GET' && url.pathname === '/manifest.json') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
    res.end(
      JSON.stringify({
        name: 'SOCHEAT Assistant & Security Portal',
        short_name: 'SOCHEAT Bot',
        start_url: '/dashboard',
        display: 'standalone',
        background_color: '#090d16',
        theme_color: '#0f172a',
        icons: [
          {
            src: '/icon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
      })
    );
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/icon.svg') {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
    res.end(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">` +
        `<rect width="128" height="128" rx="28" fill="#0f172a"/>` +
        `<path d="M64 18L26 34v28c0 24.5 16.2 46.8 38 52 21.8-5.2 38-27.5 38-52V34L64 18z" fill="#3b82f6"/>` +
        `<path d="M56 76L42 62l5.6-5.6L56 64.8l24.4-24.4L86 46 56 76z" fill="#ffffff"/>` +
        `</svg>`
    );
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/sw.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(
      `self.addEventListener('install', () => self.skipWaiting());\n` +
        `self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));\n` +
        `self.addEventListener('fetch', () => {});\n`
    );
    return true;
  }

  // 1. Serve Dashboard HTML
  if (req.method === 'GET' && (url.pathname === '/dashboard' || url.pathname === '/admin-portal')) {
    try {
      const candidatePaths = [
        path.join(__dirname, 'dashboard.html'),
        path.resolve(process.cwd(), 'dist/server/dashboard.html'),
        path.resolve(process.cwd(), 'src/server/dashboard.html'),
      ];
      let htmlContent = '';
      for (const p of candidatePaths) {
        try {
          htmlContent = await fs.readFile(p, 'utf-8');
          if (htmlContent) break;
        } catch {
          // try next path
        }
      }
      if (!htmlContent) {
        throw new Error('Dashboard HTML file not found');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(htmlContent);
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Failed to load dashboard interface');
    }
    return true;
  }

  // 1.5. Dashboard Auth Endpoints (Public Login / 2FA Status / Logout)
  if (req.method === 'POST' && url.pathname === '/api/dashboard/auth/login') {
    try {
      const body = await parseJsonBody(req);
      const keyAttempt = String(body.key || '').trim();
      const faceImageBase64 = typeof body.faceImageBase64 === 'string' ? body.faceImageBase64 : undefined;
      const meta = dashboardAuthService.extractRequestMeta(req);
      const result = await dashboardAuthService.initiateLogin(keyAttempt, meta, botApi, faceImageBase64);

      if (!result.ok) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: result.message || 'លេខសម្ងាត់មិនត្រឹមត្រូវទេ!', status: result.status }));
        return true;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/dashboard/auth/status') {
    const requestId = url.searchParams.get('id') || '';
    const status = dashboardAuthService.checkPending2FA(requestId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status));
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/dashboard/auth/logout') {
    const token = dashboardAuthService.extractSessionToken(req, url);
    if (token) dashboardAuthService.revokeSession(token);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    return true;
  }

  // GET /api/dashboard/auth/methods (Public: checks if Face Scan / 2FA is active)
  if (req.method === 'GET' && url.pathname === '/api/dashboard/auth/methods') {
    try {
      const [hasPasskeys, requireFaceOnLogin, twoFactorEnabled] = await Promise.all([
        webauthnService.hasPasskeys(),
        webauthnService.isFaceRequiredOnLogin(),
        dashboardAuthService.isTwoFactorEnabled(),
      ]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hasPasskeys,
          requireFaceOnLogin,
          twoFactorEnabled,
          enrolledFacesCount: ownerFaceService.getEnrolledCount(),
        })
      );
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return true;
  }

  // POST /api/dashboard/auth/webauthn/login-options
  if (req.method === 'POST' && url.pathname === '/api/dashboard/auth/webauthn/login-options') {
    try {
      const rpId = webauthnService.getRpId(req.headers.host, url);
      const options = await webauthnService.generateAuthenticationOptions(rpId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(options));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return true;
  }

  // POST /api/dashboard/auth/face-camera (Public: Camera Face Scan login approval via Telegram Photo)
  if (req.method === 'POST' && url.pathname === '/api/dashboard/auth/face-camera') {
    try {
      const body = await parseJsonBody(req);
      const faceImageBase64 = typeof body.faceImageBase64 === 'string' ? body.faceImageBase64 : undefined;
      const meta = dashboardAuthService.extractRequestMeta(req);
      const result = await dashboardAuthService.initiateCameraFaceRequest(meta, botApi, faceImageBase64);
      if (!result.ok) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: result.message || 'មុខមិនត្រូវគ្នានឹងម្ចាស់គណនី!', status: result.status }));
        return true;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Camera face scan failed' }));
    }
    return true;
  }

  // POST /api/dashboard/auth/webauthn/login-verify
  if (req.method === 'POST' && url.pathname === '/api/dashboard/auth/webauthn/login-verify') {
    try {
      const body = await parseJsonBody(req);
      const rpId = webauthnService.getRpId(req.headers.host, url);
      const { deviceName } = await webauthnService.verifyAuthentication({
        credentialId: String(body.credentialId || ''),
        clientDataJSON: String(body.clientDataJSON || ''),
        authenticatorData: String(body.authenticatorData || ''),
        signature: String(body.signature || ''),
        rpId,
      });

      const meta = dashboardAuthService.extractRequestMeta(req);
      const faceImageBase64 = typeof body.faceImageBase64 === 'string' ? body.faceImageBase64 : undefined;
      const sessionToken = await dashboardAuthService.completeFaceLogin(meta, deviceName, botApi, faceImageBase64);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'APPROVED', sessionToken }));
    } catch (err: any) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Face verification failed' }));
    }
    return true;
  }

  // 2. Dashboard API Endpoints (Guarded by session token or key when 2FA is off)
  if (url.pathname.startsWith('/api/dashboard/')) {
    const authorized = await dashboardAuthService.isRequestAuthorized(req, url);
    if (!authorized) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized: Invalid session or dashboard key' }));
      return true;
    }

    // GET /api/dashboard/stats
    if (req.method === 'GET' && url.pathname === '/api/dashboard/stats') {
      try {
        const stats = await adminService.getStatistics();
        const deletedCount = await prisma.messageEvent.count({ where: { isDeleted: true } });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...stats, deletedMessagesCount: deletedCount }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/users
    if (req.method === 'GET' && url.pathname === '/api/dashboard/users') {
      try {
        const users = await userRepository.getAllUsers(100);
        const sanitized = users.map(u => ({
          id: u.id,
          telegramId: u.telegramId.toString(),
          firstName: u.firstName || '',
          lastName: u.lastName || '',
          fullName: [u.firstName, u.lastName].filter(Boolean).join(' ') || 'Anonymous',
          username: u.username ? `@${u.username}` : null,
          usernameRaw: u.username || null,
          isBot: u.isBot,
          messageCount: u.messageCount,
          fileCount: u.fileCount,
          createdAt: u.createdAt,
          updatedAt: u.updatedAt,
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(sanitized));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/deleted-messages
    if (req.method === 'GET' && url.pathname === '/api/dashboard/deleted-messages') {
      try {
        const list = await messageRepository.getRecentDeleted(50);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(list));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/security-events
    if (req.method === 'GET' && url.pathname === '/api/dashboard/security-events') {
      try {
        const events = await prisma.fileEvent.findMany({
          orderBy: { createdAt: 'desc' },
          take: 50,
        });
        // Safely format bigints
        const sanitized = events.map(e => ({
          ...e,
          size: e.size.toString(),
          reviewedBy: e.reviewedBy ? e.reviewedBy.toString() : null,
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(sanitized));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/keywords
    if (req.method === 'GET' && url.pathname === '/api/dashboard/keywords') {
      try {
        const kws = await keywordRepository.getActiveKeywords();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(kws));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/daily-stats
    if (req.method === 'GET' && url.pathname === '/api/dashboard/daily-stats') {
      try {
        const stats = await dailyReportService.getDailyStatistics();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stats));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // POST /api/dashboard/trigger-daily-report
    if (req.method === 'POST' && url.pathname === '/api/dashboard/trigger-daily-report') {
      try {
        if (botApi) {
          await dailyReportService.sendDailyReport(botApi);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, message: 'Daily report dispatched to Telegram' }));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Bot API not available on this server' }));
        }
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/export/users.csv
    if (req.method === 'GET' && url.pathname === '/api/dashboard/export/users.csv') {
      try {
        const users = await userRepository.getAllUsers(500);
        const headers = ['Telegram ID', 'Full Name', 'First Name', 'Last Name', 'Username', 'Is Bot', 'Messages Count', 'Files Count', 'Registered Date', 'Last Active'];
        const rows = users.map(u => [
          u.telegramId.toString(),
          [u.firstName, u.lastName].filter(Boolean).join(' ') || 'Anonymous',
          u.firstName || '',
          u.lastName || '',
          u.username ? `@${u.username}` : '',
          u.isBot ? 'Yes' : 'No',
          u.messageCount,
          u.fileCount,
          u.createdAt.toISOString(),
          u.updatedAt.toISOString(),
        ]);

        const csvContent = '\uFEFF' + [headers, ...rows].map(row => row.map(escapeCsvField).join(',')).join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="telegram_users_${Date.now()}.csv"`,
        });
        res.end(csvContent);
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/export/deleted.csv
    if (req.method === 'GET' && url.pathname === '/api/dashboard/export/deleted.csv') {
      try {
        const deleted = await messageRepository.getRecentDeleted(500);
        const headers = ['Sent Date', 'Deleted Date', 'Sender Name', 'Sender Username', 'User ID', 'Chat ID', 'Message Type', 'Full Text'];
        const rows = deleted.map(d => [
          d.createdAt.toISOString(),
          d.deletedAt ? d.deletedAt.toISOString() : '',
          d.senderName || 'Anonymous',
          d.senderUsername ? `@${d.senderUsername}` : '',
          d.userId,
          d.chatId,
          d.messageType,
          d.fullText || '[Media File]',
        ]);

        const csvContent = '\uFEFF' + [headers, ...rows].map(row => row.map(escapeCsvField).join(',')).join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="deleted_messages_${Date.now()}.csv"`,
        });
        res.end(csvContent);
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/export/threats.csv
    if (req.method === 'GET' && url.pathname === '/api/dashboard/export/threats.csv') {
      try {
        const events = await prisma.fileEvent.findMany({
          orderBy: { createdAt: 'desc' },
          take: 500,
        });
        const headers = ['Date', 'Filename', 'Extension', 'Risk Level', 'Status', 'Size (Bytes)', 'SHA256', 'User ID', 'Chat ID', 'Impact Summary'];
        const rows = events.map(e => [
          e.createdAt.toISOString(),
          e.filename,
          e.extension,
          e.riskLevel,
          e.status,
          e.size.toString(),
          e.sha256,
          e.userId,
          e.chatId,
          e.impactSummary,
        ]);

        const csvContent = '\uFEFF' + [headers, ...rows].map(row => row.map(escapeCsvField).join(',')).join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="security_threats_${Date.now()}.csv"`,
        });
        res.end(csvContent);
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // POST /api/dashboard/keywords
    if (req.method === 'POST' && url.pathname === '/api/dashboard/keywords') {
      try {
        const body = await parseJsonBody(req);
        if (!body.keyword || !body.reply) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Keyword and reply are required' }));
          return true;
        }

        const created = await keywordRepository.createKeyword({
          keyword: body.keyword,
          reply: body.reply,
          matchType: body.matchType || 'CONTAINS',
          priority: 10,
        });

        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(created));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // DELETE /api/dashboard/keywords/:id
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/dashboard/keywords/')) {
      const id = url.pathname.replace('/api/dashboard/keywords/', '');
      try {
        await keywordRepository.deleteKeyword(id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/settings
    if (req.method === 'GET' && url.pathname === '/api/dashboard/settings') {
      try {
        const autoReply = await autoReplyService.isAutoReplyEnabled();
        const busyMode = await autoReplyService.getBusyMode();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          autoReplyEnabled: autoReply,
          busyMode: busyMode.enabled,
          busyText: busyMode.text,
        }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // POST /api/dashboard/settings
    if (req.method === 'POST' && url.pathname === '/api/dashboard/settings') {
      try {
        const body = await parseJsonBody(req);
        if (body.key && body.value !== undefined) {
          await botSettingRepository.setSetting(body.key, String(body.value));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/messages (Full Chat History, Edited Log, Voice Transcripts, Scam Flags)
    if (req.method === 'GET' && url.pathname === '/api/dashboard/messages') {
      try {
        const query = url.searchParams.get('q') || undefined;
        const userId = url.searchParams.get('userId') || undefined;
        const filterParam = (url.searchParams.get('filter') || 'all') as
          | 'all'
          | 'edited'
          | 'voice'
          | 'scam'
          | 'deleted';
        const limit = Math.min(200, Math.max(10, Number(url.searchParams.get('limit')) || 100));

        const messages = await messageRepository.searchMessages({
          query,
          userId,
          filter: filterParam,
          limit,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(messages));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/export/messages.csv
    if (req.method === 'GET' && url.pathname === '/api/dashboard/export/messages.csv') {
      try {
        const messages = await messageRepository.searchMessages({ limit: 500 });
        const headers = [
          'Date',
          'Sender Name',
          'Username',
          'User ID',
          'Type',
          'Message Text',
          'Edited',
          'Original Text',
          'Voice Transcript',
          'Deleted',
          'Scam Flagged',
          'Scam Reason',
        ];
        const rows = messages.map(m => [
          m.createdAt.toISOString(),
          m.senderName || 'Anonymous',
          m.senderUsername ? `@${m.senderUsername}` : '',
          m.userId,
          m.messageType,
          m.fullText || '',
          m.isEdited ? 'Yes' : 'No',
          m.originalText || '',
          m.voiceTranscript || '',
          m.isDeleted ? 'Yes' : 'No',
          m.scamFlagged ? 'Yes' : 'No',
          m.scamReason || '',
        ]);
        const csvContent = '\uFEFF' + [headers, ...rows].map(row => row.map(escapeCsvField).join(',')).join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="chat_history_${Date.now()}.csv"`,
        });
        res.end(csvContent);
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/reminders
    if (req.method === 'GET' && url.pathname === '/api/dashboard/reminders') {
      try {
        const list = await reminderRepository.listReminders(true, 100);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(list));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // POST /api/dashboard/reminders
    if (req.method === 'POST' && url.pathname === '/api/dashboard/reminders') {
      try {
        const body = await parseJsonBody(req);
        if (!body.title) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Reminder title is required' }));
          return true;
        }
        const dueAt = body.dueAt ? new Date(body.dueAt) : null;
        const created = await reminderRepository.createReminder({
          title: String(body.title).trim(),
          details: body.details ? String(body.details).trim() : null,
          dueAt: dueAt && !Number.isNaN(dueAt.getTime()) ? dueAt : null,
          senderName: 'Manual (Dashboard)',
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(created));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // PATCH /api/dashboard/reminders/:id
    if (req.method === 'PATCH' && url.pathname.startsWith('/api/dashboard/reminders/')) {
      const id = url.pathname.replace('/api/dashboard/reminders/', '');
      try {
        const body = await parseJsonBody(req);
        const updated = await reminderRepository.toggleCompleted(id, Boolean(body.isCompleted));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(updated));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // DELETE /api/dashboard/reminders/:id
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/dashboard/reminders/')) {
      const id = url.pathname.replace('/api/dashboard/reminders/', '');
      try {
        await reminderRepository.deleteReminder(id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/system-health
    if (req.method === 'GET' && url.pathname === '/api/dashboard/system-health') {
      try {
        const health = await systemMaintenanceService.getSystemHealthStatus(botApi);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(health));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // POST /api/dashboard/cleanup
    if (req.method === 'POST' && url.pathname === '/api/dashboard/cleanup') {
      try {
        const body = await parseJsonBody(req);
        if (body.autoCleanupDays !== undefined) {
          await systemMaintenanceService.setAutoCleanupDays(Number(body.autoCleanupDays));
        }
        let result = null;
        if (body.runNow !== false) {
          const days = Number(body.retentionDays) || 60;
          result = await systemMaintenanceService.cleanupOldRecords(days, body.keepImportant !== false);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, result }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // POST /api/dashboard/scan-url
    if (req.method === 'POST' && url.pathname === '/api/dashboard/scan-url') {
      try {
        const body = await parseJsonBody(req);
        const targetUrl = String(body.url || '').trim();
        if (!targetUrl) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'URL is required' }));
          return true;
        }
        const normalizedUrl = /^https?:\/\//i.test(targetUrl) ? targetUrl : `https://${targetUrl}`;
        const scan = await linkScannerService.scanUrl(normalizedUrl);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(scan));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/security-settings
    if (req.method === 'GET' && url.pathname === '/api/dashboard/security-settings') {
      try {
        const [twoFactorEnabled, requireFaceOnLogin, passkeys] = await Promise.all([
          dashboardAuthService.isTwoFactorEnabled(),
          webauthnService.isFaceRequiredOnLogin(),
          webauthnService.listPasskeys(),
        ]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            twoFactorEnabled,
            requireFaceOnLogin,
            passkeys,
            enrolledFacesCount: ownerFaceService.getEnrolledCount(),
            faceReferences: ownerFaceService.listMetadata(),
          })
        );
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/face-references/image?file=... (Authenticated: returns stored owner face thumbnail)
    if (req.method === 'GET' && url.pathname === '/api/dashboard/face-references/image') {
      const file = url.searchParams.get('file') || '';
      const photo = ownerFaceService.getReferencePhoto(file);
      if (!photo) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Reference photo not found' }));
        return true;
      }
      res.writeHead(200, { 'Content-Type': photo.mimeType, 'Cache-Control': 'private, max-age=3600' });
      res.end(photo.buffer);
      return true;
    }

    // POST /api/dashboard/security-settings (2FA toggle, Face Scan toggle, or Change Secret Key)
    if (req.method === 'POST' && url.pathname === '/api/dashboard/security-settings') {
      try {
        const body = await parseJsonBody(req);
        let issuedSession: string | undefined;
        if (body.twoFactorEnabled !== undefined) {
          const next2fa = Boolean(body.twoFactorEnabled);
          await dashboardAuthService.setTwoFactorEnabled(next2fa);
          if (next2fa) {
            issuedSession = dashboardAuthService.issueSessionForRequest(req);
          }
        }
        if (body.requireFaceOnLogin !== undefined) {
          const nextFace = Boolean(body.requireFaceOnLogin);
          await webauthnService.setFaceRequiredOnLogin(nextFace);
          if (nextFace) {
            issuedSession = dashboardAuthService.issueSessionForRequest(req);
          }
        }
        if (body.newSecretKey) {
          await dashboardAuthService.setDashboardSecret(String(body.newSecretKey));
        }
        const [twoFactorEnabled, requireFaceOnLogin, passkeys] = await Promise.all([
          dashboardAuthService.isTwoFactorEnabled(),
          webauthnService.isFaceRequiredOnLogin(),
          webauthnService.listPasskeys(),
        ]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            twoFactorEnabled,
            requireFaceOnLogin,
            passkeys,
            keyChanged: Boolean(body.newSecretKey),
            ...(issuedSession ? { sessionToken: issuedSession } : {}),
          })
        );
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // POST /api/dashboard/auth/webauthn/register-options
    if (req.method === 'POST' && url.pathname === '/api/dashboard/auth/webauthn/register-options') {
      try {
        const rpId = webauthnService.getRpId(req.headers.host, url);
        const options = await webauthnService.generateRegistrationOptions(rpId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(options));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // POST /api/dashboard/auth/webauthn/register-verify
    if (req.method === 'POST' && url.pathname === '/api/dashboard/auth/webauthn/register-verify') {
      try {
        const body = await parseJsonBody(req);
        const saved = await webauthnService.verifyAndSaveRegistration({
          credentialId: String(body.credentialId || ''),
          publicKeyDerBase64: String(body.publicKeyDerBase64 || ''),
          algorithm: Number(body.algorithm) || -7,
          clientDataJSON: String(body.clientDataJSON || ''),
          deviceName: body.deviceName ? String(body.deviceName) : undefined,
        });
        await webauthnService.setFaceRequiredOnLogin(true);
        const sessionToken = dashboardAuthService.issueSessionForRequest(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, passkey: saved, sessionToken }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // DELETE /api/dashboard/auth/webauthn/:id
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/dashboard/auth/webauthn/')) {
      const id = url.pathname.replace('/api/dashboard/auth/webauthn/', '');
      try {
        await webauthnService.deletePasskey(id);
        if (!(await webauthnService.hasPasskeys())) {
          await webauthnService.setFaceRequiredOnLogin(false);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/backup/download
    if (req.method === 'GET' && url.pathname === '/api/dashboard/backup/download') {
      try {
        const backup = await backupService.exportFullBackup();
        const dateTag = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="socheat_backup_${dateTag}.json"`,
        });
        res.end(JSON.stringify(backup, null, 2));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // POST /api/dashboard/backup/send-telegram
    if (req.method === 'POST' && url.pathname === '/api/dashboard/backup/send-telegram') {
      try {
        if (!botApi) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Bot API not available' }));
          return true;
        }
        const ok = await backupService.sendBackupToArchiveChannel(botApi, 'Dashboard Manual Backup');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: ok }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // POST /api/dashboard/backup/restore
    if (req.method === 'POST' && url.pathname === '/api/dashboard/backup/restore') {
      try {
        const body = await parseJsonBody(req);
        const stats = await backupService.restoreFromBackup(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, restored: stats }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // GET /api/dashboard/domains
    if (req.method === 'GET' && url.pathname === '/api/dashboard/domains') {
      try {
        const rules = await domainRuleRepository.listRules();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(rules));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // POST /api/dashboard/domains
    if (req.method === 'POST' && url.pathname === '/api/dashboard/domains') {
      try {
        const body = await parseJsonBody(req);
        if (!body.domain || !['BLACKLIST', 'WHITELIST'].includes(body.ruleType)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Valid domain and ruleType (BLACKLIST or WHITELIST) are required' }));
          return true;
        }
        const created = await domainRuleRepository.upsertRule(body.domain, body.ruleType, body.note);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(created));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }

    // DELETE /api/dashboard/domains/:id
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/dashboard/domains/')) {
      const id = url.pathname.replace('/api/dashboard/domains/', '');
      try {
        await domainRuleRepository.deleteRule(id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return true;
    }
  }

  return false;
}

function parseJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 10 * 1024 * 1024) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function escapeCsvField(val: any): string {
  if (val === null || val === undefined) return '""';
  const str = String(val).replace(/"/g, '""');
  return `"${str}"`;
}

