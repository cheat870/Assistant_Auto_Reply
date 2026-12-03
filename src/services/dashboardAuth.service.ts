import crypto from 'node:crypto';
import type http from 'node:http';
import { InlineKeyboard, InputFile, type Api } from 'grammy';
import { getEnv } from '../config/env.js';
import { botSettingRepository } from '../database/repositories/botSetting.repository.js';
import { logger } from '../utils/logger.js';
import { ownerFaceService, type OwnerFaceVerificationResult } from './ownerFace.service.js';
import { webauthnService } from './webauthn.service.js';

interface SessionRecord {
  token: string;
  ip: string;
  userAgent: string;
  createdAt: number;
  expiresAt: number;
}

interface Pending2FARequest {
  id: string;
  status: 'PENDING' | 'APPROVED' | 'DENIED';
  sessionToken?: string;
  ip: string;
  userAgent: string;
  expiresAt: number;
}

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const PENDING_2FA_TTL_MS = 2 * 60 * 1000; // 2 minutes

export class DashboardAuthService {
  private sessions = new Map<string, SessionRecord>();
  private revokedTokens = new Set<string>();
  private pendingRequests = new Map<string, Pending2FARequest>();
  private cachedSecret: string | null = null;

  async getDashboardSecret(): Promise<string> {
    try {
      const dbSecret = await botSettingRepository.getSetting('DASHBOARD_SECRET');
      if (dbSecret && dbSecret.trim()) {
        this.cachedSecret = dbSecret.trim();
        return this.cachedSecret;
      }
    } catch {
      // fallback to env
    }
    const envSecret = getEnv().DASHBOARD_SECRET;
    this.cachedSecret = envSecret;
    return envSecret;
  }

  async setDashboardSecret(newSecret: string): Promise<void> {
    const clean = newSecret.trim();
    if (clean.length < 6) {
      throw new Error('Secret key must be at least 6 characters long');
    }
    await botSettingRepository.setSetting('DASHBOARD_SECRET', clean, 'Web Dashboard Secret Key');
    this.cachedSecret = clean;
    this.sessions.clear();
  }

  async isTwoFactorEnabled(): Promise<boolean> {
    try {
      const val = await botSettingRepository.getSetting('DASHBOARD_2FA_ENABLED');
      return val === 'true' || val === '1';
    } catch {
      return false;
    }
  }

  async setTwoFactorEnabled(enabled: boolean): Promise<void> {
    await botSettingRepository.setSetting(
      'DASHBOARD_2FA_ENABLED',
      enabled ? 'true' : 'false',
      'Require Telegram 2FA approval for Web Dashboard logins'
    );
  }

  extractRequestMeta(req: http.IncomingMessage): { ip: string; userAgent: string } {
    const forwarded = req.headers['x-forwarded-for'];
    const ip =
      (typeof forwarded === 'string' ? forwarded.split(',')[0]?.trim() : undefined) ||
      req.socket?.remoteAddress ||
      'Unknown IP';
    const userAgent = String(req.headers['user-agent'] || 'Unknown Browser').slice(0, 140);
    return { ip, userAgent };
  }

  private getHmacKey(): string {
    const secret = this.cachedSecret || getEnv().DASHBOARD_SECRET;
    const botToken = getEnv().BOT_TOKEN || '';
    return `${secret}:${botToken}`;
  }

  private createSession(ip: string, userAgent: string): string {
    const now = Date.now();
    const expiresAt = now + SESSION_TTL_MS;
    const nonce = crypto.randomBytes(16).toString('hex');
    const payload = `${expiresAt}.${nonce}`;
    const sig = crypto.createHmac('sha256', this.getHmacKey()).update(payload).digest('hex');
    const token = `${payload}.${sig}`;
    this.sessions.set(token, {
      token,
      ip,
      userAgent,
      createdAt: now,
      expiresAt,
    });
    return token;
  }

  issueSessionForRequest(req: http.IncomingMessage): string {
    const meta = this.extractRequestMeta(req);
    return this.createSession(meta.ip, meta.userAgent);
  }

  revokeSession(token: string): void {
    if (token) {
      this.sessions.delete(token);
      this.revokedTokens.add(token);
    }
  }

  isSessionValid(token: string | null | undefined): boolean {
    if (!token || this.revokedTokens.has(token)) return false;
    const rec = this.sessions.get(token);
    if (rec) {
      if (Date.now() > rec.expiresAt) {
        this.sessions.delete(token);
        return false;
      }
      return true;
    }

    // Fallback stateless HMAC verification (survives Render restarts/cold starts)
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [expStr, nonce, sig] = parts;
    const expiresAt = Number(expStr);
    if (!expStr || !nonce || !sig || Number.isNaN(expiresAt) || Date.now() > expiresAt) {
      return false;
    }
    const expectedSig = crypto.createHmac('sha256', this.getHmacKey()).update(`${expStr}.${nonce}`).digest('hex');
    if (sig.length !== expectedSig.length) return false;
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig));
  }

  extractSessionToken(req: http.IncomingMessage, url: URL): string | null {
    const headerSession = req.headers['x-dashboard-session'];
    if (typeof headerSession === 'string' && headerSession.trim()) {
      return headerSession.trim();
    }
    const authHeader = req.headers['authorization'];
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    const querySession = url.searchParams.get('session');
    if (querySession && querySession.trim()) {
      return querySession.trim();
    }
    return null;
  }

  async isRequestAuthorized(req: http.IncomingMessage, url: URL): Promise<boolean> {
    await this.getDashboardSecret();
    const sessionToken = this.extractSessionToken(req, url);
    if (this.isSessionValid(sessionToken)) {
      return true;
    }

    // When 2FA or Face Scan requirement is enabled, raw static key cannot bypass session verification
    const twoFa = await this.isTwoFactorEnabled();
    if (twoFa) {
      return false;
    }

    const faceReq = await webauthnService.isFaceRequiredOnLogin();
    if (faceReq) {
      return false;
    }

    const rawKey = req.headers['x-dashboard-key'] || url.searchParams.get('key');
    if (typeof rawKey === 'string' && rawKey.trim()) {
      const secret = await this.getDashboardSecret();
      return rawKey === secret;
    }

    return false;
  }

  private formatIctTime(): string {
    const ict = new Date(Date.now() + 7 * 3600000);
    return ict.toISOString().replace('T', ' ').slice(0, 19) + ' ICT';
  }

  parseFaceImageBuffer(base64Input?: string): Buffer | null {
    if (!base64Input || typeof base64Input !== 'string') return null;
    try {
      const stripped = base64Input.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim();
      if (!stripped || stripped.length > 3_000_000) return null;
      const buf = Buffer.from(stripped, 'base64');
      if (buf.length < 400 || buf.length > 2 * 1024 * 1024) return null;
      const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
      const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      if (!isJpeg && !isPng) return null;
      return buf;
    } catch {
      return null;
    }
  }

  private async notifyAdmins(
    botApi: Api | undefined,
    html: string,
    keyboard?: InlineKeyboard,
    facePhotoBuf?: Buffer | null
  ): Promise<void> {
    if (!botApi) return;
    const env = getEnv();
    for (const adminId of env.ADMIN_IDS) {
      if (facePhotoBuf) {
        try {
          await botApi.sendPhoto(adminId.toString(), new InputFile(facePhotoBuf, 'face_scan_login.jpg'), {
            caption: html.slice(0, 1024),
            parse_mode: 'HTML',
            ...(keyboard ? { reply_markup: keyboard } : {}),
          });
          continue;
        } catch (photoErr) {
          logger.warn({ photoErr }, 'Failed to send face photo alert, falling back to text alert');
        }
      }
      await botApi
        .sendMessage(adminId.toString(), html, {
          parse_mode: 'HTML',
          ...(keyboard ? { reply_markup: keyboard } : {}),
        })
        .catch(err => logger.warn({ err }, 'Failed to send dashboard auth notification'));
    }
  }

  private formatFaceCheckLine(
    faceCheck: OwnerFaceVerificationResult | null,
    escape: (s: string) => string
  ): string {
    if (!faceCheck || faceCheck.enrolledCount === 0) return '';
    if (faceCheck.checked && faceCheck.isMatch) {
      return `🧬 <b>AI ផ្ទៀងផ្ទាត់មុខ:</b> ✅ ត្រូវគ្នា (${faceCheck.confidence}%)\n`;
    }
    if (faceCheck.checked && !faceCheck.isMatch) {
      return `🧬 <b>AI ផ្ទៀងផ្ទាត់មុខ:</b> 🚨 មិនត្រូវគ្នា (${faceCheck.confidence}%) - ${escape(faceCheck.reasonKhmer)}\n`;
    }
    return `🧬 <b>AI ផ្ទៀងផ្ទាត់មុខ:</b> ⚠️ ${escape(faceCheck.reasonKhmer)}\n`;
  }

  async initiateLogin(
    secretAttempt: string,
    meta: { ip: string; userAgent: string },
    botApi?: Api,
    faceImageBase64?: string
  ): Promise<{
    ok: boolean;
    status: 'APPROVED' | 'PENDING_2FA' | 'REQUIRE_FACE' | 'REQUIRE_CAMERA_FACE' | 'INVALID_KEY' | 'FACE_MISMATCH';
    sessionToken?: string;
    requestId?: string;
    message?: string;
  }> {
    const currentSecret = await this.getDashboardSecret();
    const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const timeStr = this.formatIctTime();
    const facePhotoBuf = this.parseFaceImageBuffer(faceImageBase64);

    if (secretAttempt !== currentSecret) {
      await this.notifyAdmins(
        botApi,
        `🚨 <b>[DASHBOARD LOGIN FAILED!]</b>\n\n` +
          `⚠️ មានការព្យាយាមចូល Web Dashboard ដោយប្រើលេខសម្ងាត់ខុស!\n` +
          `🌐 <b>IP:</b> <code>${escape(meta.ip)}</code>\n` +
          `💻 <b>Browser:</b> <code>${escape(meta.userAgent)}</code>\n` +
          `🕒 <b>ម៉ោង:</b> <code>${timeStr}</code>`,
        undefined,
        facePhotoBuf
      );
      return { ok: false, status: 'INVALID_KEY' };
    }

    const faceRequired = await webauthnService.isFaceRequiredOnLogin();
    if (faceRequired && !facePhotoBuf) {
      return { ok: true, status: 'REQUIRE_CAMERA_FACE' };
    }

    let faceCheck: OwnerFaceVerificationResult | null = null;
    if (facePhotoBuf) {
      faceCheck = await ownerFaceService.verifyLiveFace(facePhotoBuf);
      if (faceCheck.checked && !faceCheck.isMatch) {
        await this.notifyAdmins(
          botApi,
          `🚨 <b>[INTRUDER ALERT: FACE MISMATCH!]</b>\n\n` +
            `⛔ មានការស្កេនមុខមិនត្រូវគ្នានឹងរូបម្ចាស់គណនី (SOCHEAT)!\n` +
            this.formatFaceCheckLine(faceCheck, escape) +
            `🌐 <b>IP Address:</b> <code>${escape(meta.ip)}</code>\n` +
            `💻 <b>Device/Browser:</b> <code>${escape(meta.userAgent)}</code>\n` +
            `🕒 <b>ម៉ោង:</b> <code>${timeStr}</code>`,
          undefined,
          facePhotoBuf
        );
        return {
          ok: false,
          status: 'FACE_MISMATCH',
          message: `❌ មុខមិនត្រូវគ្នានឹងម្ចាស់គណនី (${faceCheck.confidence}%)៖ ${faceCheck.reasonKhmer}`,
        };
      }
    }

    const aiLine = this.formatFaceCheckLine(faceCheck, escape);
    const twoFa = await this.isTwoFactorEnabled();
    if (!twoFa) {
      const sessionToken = this.createSession(meta.ip, meta.userAgent);
      await this.notifyAdmins(
        botApi,
        `🔐 <b>[WEB DASHBOARD LOGIN ALERT${facePhotoBuf ? ' + FACE PHOTO' : ''}]</b>\n\n` +
          `✅ មានការចូលប្រើប្រាស់ SOCHEAT Admin Portal ដោយជោគជ័យ។\n` +
          aiLine +
          `🌐 <b>IP Address:</b> <code>${escape(meta.ip)}</code>\n` +
          `💻 <b>Device/Browser:</b> <code>${escape(meta.userAgent)}</code>\n` +
          `🕒 <b>ពេលវេលា:</b> <code>${timeStr}</code>`,
        undefined,
        facePhotoBuf
      );
      return { ok: true, status: 'APPROVED', sessionToken };
    }

    // 2FA Approval Flow via Telegram Inline Buttons (with captured Face Photo & AI match verdict!)
    const requestId = crypto.randomBytes(10).toString('hex');
    this.pendingRequests.set(requestId, {
      id: requestId,
      status: 'PENDING',
      ip: meta.ip,
      userAgent: meta.userAgent,
      expiresAt: Date.now() + PENDING_2FA_TTL_MS,
    });

    const keyboard = new InlineKeyboard()
      .text('✅ អនុញ្ញាតឱ្យចូល', `dashauth:approve:${requestId}`)
      .text('❌ បដិសេធ', `dashauth:deny:${requestId}`);

    await this.notifyAdmins(
      botApi,
      `🔑 <b>[សំណើសុំចូល WEB DASHBOARD (2FA${facePhotoBuf ? ' + FACE PHOTO' : ''})]</b>\n\n` +
        `មានអ្នកកំពុងព្យាយាមបើក Web Dashboard៖\n` +
        aiLine +
        `🌐 <b>IP Address:</b> <code>${escape(meta.ip)}</code>\n` +
        `💻 <b>Device/Browser:</b> <code>${escape(meta.userAgent)}</code>\n` +
        `🕒 <b>ម៉ោង:</b> <code>${timeStr}</code>\n\n` +
        `<i>សូមពិនិត្យរូបភាព និងចុចប៊ូតុងខាងក្រោម (ផុតកំណត់ក្នុង ២ នាទី)៖</i>`,
      keyboard,
      facePhotoBuf
    );

    return { ok: true, status: 'PENDING_2FA', requestId };
  }

  checkPending2FA(requestId: string): {
    status: 'PENDING' | 'APPROVED' | 'DENIED' | 'EXPIRED';
    sessionToken?: string;
  } {
    const req = this.pendingRequests.get(requestId);
    if (!req) return { status: 'EXPIRED' };
    if (Date.now() > req.expiresAt && req.status === 'PENDING') {
      this.pendingRequests.delete(requestId);
      return { status: 'EXPIRED' };
    }
    return { status: req.status, sessionToken: req.sessionToken };
  }

  resolvePending2FA(requestId: string, approve: boolean): boolean {
    const req = this.pendingRequests.get(requestId);
    if (!req || req.status !== 'PENDING' || Date.now() > req.expiresAt) {
      return false;
    }
    if (approve) {
      req.status = 'APPROVED';
      req.sessionToken = this.createSession(req.ip, req.userAgent);
    } else {
      req.status = 'DENIED';
    }
    return true;
  }

  async initiateCameraFaceRequest(
    meta: { ip: string; userAgent: string },
    botApi?: Api,
    faceImageBase64?: string
  ): Promise<{ ok: boolean; status: 'PENDING_2FA' | 'FACE_MISMATCH'; requestId?: string; message?: string }> {
    await this.getDashboardSecret();
    const facePhotoBuf = this.parseFaceImageBuffer(faceImageBase64);
    if (!facePhotoBuf) {
      throw new Error('សូមបើកកាមេរ៉ា និងថតរូបមុខឱ្យបានច្បាស់ជាមុនសិន!');
    }

    const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const timeStr = this.formatIctTime();
    const faceCheck = await ownerFaceService.verifyLiveFace(facePhotoBuf);
    const aiLine = this.formatFaceCheckLine(faceCheck, escape);

    if (faceCheck.checked && !faceCheck.isMatch) {
      await this.notifyAdmins(
        botApi,
        `🚨 <b>[CAMERA FACE SCAN REJECTED!]</b>\n\n` +
          `⛔ មានអ្នកស្កេនមុខដោយកាមេរ៉ា តែមិនត្រូវគ្នានឹងរូបម្ចាស់គណនី (SOCHEAT)!\n` +
          aiLine +
          `🌐 <b>IP Address:</b> <code>${escape(meta.ip)}</code>\n` +
          `💻 <b>Device/Browser:</b> <code>${escape(meta.userAgent)}</code>\n` +
          `🕒 <b>ម៉ោង:</b> <code>${timeStr}</code>`,
        undefined,
        facePhotoBuf
      );
      return {
        ok: false,
        status: 'FACE_MISMATCH',
        message: `❌ មុខមិនត្រូវគ្នានឹងម្ចាស់គណនី (${faceCheck.confidence}%)៖ ${faceCheck.reasonKhmer}`,
      };
    }

    // Prune expired requests and prevent pending spam
    const now = Date.now();
    for (const [id, item] of this.pendingRequests.entries()) {
      if (now > item.expiresAt) this.pendingRequests.delete(id);
    }

    const requestId = crypto.randomBytes(10).toString('hex');
    this.pendingRequests.set(requestId, {
      id: requestId,
      status: 'PENDING',
      ip: meta.ip,
      userAgent: meta.userAgent,
      expiresAt: now + PENDING_2FA_TTL_MS,
    });

    const keyboard = new InlineKeyboard()
      .text('✅ អនុញ្ញាតឱ្យចូល', `dashauth:approve:${requestId}`)
      .text('❌ បដិសេធ', `dashauth:deny:${requestId}`);

    await this.notifyAdmins(
      botApi,
      `📸 <b>[សំណើសុំចូលដោយ CAMERA FACE SCAN]</b>\n\n` +
        `មានអ្នកស្កេនមុខតាមកាមេរ៉ាដើម្បីចូល Web Dashboard៖\n` +
        aiLine +
        `🌐 <b>IP Address:</b> <code>${escape(meta.ip)}</code>\n` +
        `💻 <b>Device/Browser:</b> <code>${escape(meta.userAgent)}</code>\n` +
        `🕒 <b>ម៉ោង:</b> <code>${timeStr}</code>\n\n` +
        `<i>សូមពិនិត្យរូបមុខខាងលើ រួចចុចប៊ូតុងអនុញ្ញាត (ផុតកំណត់ក្នុង ២ នាទី)៖</i>`,
      keyboard,
      facePhotoBuf
    );

    return { ok: true, status: 'PENDING_2FA', requestId };
  }

  async completeFaceLogin(
    meta: { ip: string; userAgent: string },
    deviceName: string,
    botApi?: Api,
    faceImageBase64?: string
  ): Promise<string> {
    await this.getDashboardSecret();
    const sessionToken = this.createSession(meta.ip, meta.userAgent);
    const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const timeStr = this.formatIctTime();
    const facePhotoBuf = this.parseFaceImageBuffer(faceImageBase64);
    const faceCheck = facePhotoBuf ? await ownerFaceService.verifyLiveFace(facePhotoBuf) : null;
    const aiLine = this.formatFaceCheckLine(faceCheck, escape);

    await this.notifyAdmins(
      botApi,
      `😊 <b>[WEB DASHBOARD FACE ID LOGIN]</b>\n\n` +
        `✅ បានស្កេនមុខ (Face Scan / Passkey) ចូល Dashboard ជោគជ័យ!\n` +
        aiLine +
        `📱 <b>ឧបករណ៍៖</b> <code>${escape(deviceName)}</code>\n` +
        `🌐 <b>IP Address:</b> <code>${escape(meta.ip)}</code>\n` +
        `🕒 <b>ពេលវេលា:</b> <code>${timeStr}</code>`,
      undefined,
      facePhotoBuf
    );

    return sessionToken;
  }
}

export const dashboardAuthService = new DashboardAuthService();
