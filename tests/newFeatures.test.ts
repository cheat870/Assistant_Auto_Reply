import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { formatVoiceCardHtml, formatVoiceDurationKhmer, handleAudioOrVideoMessage } from '../src/bot/handlers/file.handler.js';
import { resolveBotTransport } from '../src/config/env.js';
import { prisma } from '../src/database/prisma.js';
import { botSettingRepository } from '../src/database/repositories/botSetting.repository.js';
import { domainRuleRepository } from '../src/database/repositories/domainRule.repository.js';
import { messageRepository } from '../src/database/repositories/message.repository.js';
import { aiService } from '../src/services/ai.service.js';
import { channelArchiveService } from '../src/services/channelArchive.service.js';
import { DashboardAuthService } from '../src/services/dashboardAuth.service.js';
import { linkScannerService } from '../src/services/linkScanner.service.js';
import { ownerFaceService } from '../src/services/ownerFace.service.js';
import { WebAuthnService, webauthnService } from '../src/services/webauthn.service.js';

describe('Personal Security & Silent Assistant Features Suite', () => {
  describe('Link Scanner Enhancements (Unshortener, SSRF, Punycode, Domain Utils)', () => {
    it('should block private/loopback IPv4 and localhost addresses against SSRF', () => {
      expect(linkScannerService.isPrivateOrLocalHost('localhost')).toBe(true);
      expect(linkScannerService.isPrivateOrLocalHost('127.0.0.1')).toBe(true);
      expect(linkScannerService.isPrivateOrLocalHost('10.0.0.1')).toBe(true);
      expect(linkScannerService.isPrivateOrLocalHost('172.16.5.4')).toBe(true);
      expect(linkScannerService.isPrivateOrLocalHost('192.168.1.1')).toBe(true);
      expect(linkScannerService.isPrivateOrLocalHost('169.254.169.254')).toBe(true);
      expect(linkScannerService.isPrivateOrLocalHost('google.com')).toBe(false);
    });

    it('should extract root domain accurately including 2-level ccTLDs', () => {
      expect(linkScannerService.getRootDomain('www.example.com')).toBe('example.com');
      expect(linkScannerService.getRootDomain('login.sub.ababank.com')).toBe('ababank.com');
      expect(linkScannerService.getRootDomain('portal.acledabank.com.kh')).toBe('acledabank.com.kh');
    });

    it('should flag punycode/IDN homograph URLs as HIGH risk', async () => {
      const scan = await linkScannerService.scanUrl('https://xn--tlegrm-bua.com/login');
      expect(scan.isMaliciousOrPhishing).toBe(true);
      expect(scan.threatType).toBe('PUNYCODE');
      expect(scan.riskLevel).toBe('HIGH');
    });

    it('should format readable Khmer Forward-to-Scan report', () => {
      const report = linkScannerService.formatScanReport({
        url: 'https://bit.ly/fake123',
        resolvedUrl: 'https://telegram-verify-gift.xyz',
        wasShortened: true,
        redirectHops: 1,
        domainAgeDays: 4,
        domainCreatedAt: '2026-11-28',
        isMaliciousOrPhishing: true,
        threatType: 'TELEGRAM_PHISHING',
        riskLevel: 'CRITICAL',
        detectionReason: 'ក្លែងបន្លំ Telegram',
      });
      expect(report).toContain('SUSPICIOUS LINK DETECTED');
      expect(report).toContain('bit.ly/fake123');
      expect(report).toContain('telegram-verify-gift.xyz');
      expect(report).toContain('4 ថ្ងៃ');
    });
  });

  describe('AI Scam & OTP Theft Detection', () => {
    it('should detect OTP theft and Telegram login code scams heuristically', () => {
      const res1 = aiService.detectHeuristicScam('បងជួយផ្ញើកូដ ៥ ខ្ទង់ Telegram មកឱ្យប្អូនបន្តិច');
      expect(res1.isScamOrOtpTheft).toBe(true);
      expect(res1.scamCategory).toBe('OTP_THEFT');
      expect(res1.riskLevel).toBe('CRITICAL');

      const res2 = aiService.detectHeuristicScam('Please send me the verification code right now');
      expect(res2.isScamOrOtpTheft).toBe(true);
      expect(res2.scamCategory).toBe('OTP_THEFT');
    });

    it('should detect fake bank/telegram support scams heuristically', () => {
      const res = aiService.detectHeuristicScam('Your Telegram account will be suspended, please verify your telegram!');
      expect(res.isScamOrOtpTheft).toBe(true);
      expect(res.scamCategory).toBe('FAKE_BANK_SUPPORT');
    });

    it('should NOT flag normal friendly messages as scams', () => {
      const res = aiService.detectHeuristicScam('សួស្តីសុជាតិ ស្អែកម៉ោង ២ រសៀលជួបគ្នានៅកាហ្វេណា');
      expect(res.isScamOrOtpTheft).toBe(false);
      expect(res.scamCategory).toBe('NONE');
    });
  });

  describe('Domain Blacklist / Whitelist & Dashboard Security', () => {
    it('should normalize domain inputs cleanly', () => {
      expect(domainRuleRepository.normalizeDomain('https://WWW.Example.COM/path')).toBe('example.com');
      expect(domainRuleRepository.normalizeDomain('http://sub.scam.xyz:8080/login')).toBe('sub.scam.xyz');
    });

    it('should prioritize personal blacklist & whitelist in URL scanner', async () => {
      const spy = vi.spyOn(domainRuleRepository, 'findMatchingRule').mockResolvedValueOnce({
        id: 'r1',
        domain: 'bad-scam.xyz',
        ruleType: 'BLACKLIST',
        note: 'Known scam',
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const blacklisted = await linkScannerService.scanUrl('https://bad-scam.xyz/login');
      expect(blacklisted.isMaliciousOrPhishing).toBe(true);
      expect(blacklisted.threatType).toBe('BLACKLISTED_DOMAIN');
      expect(blacklisted.riskLevel).toBe('CRITICAL');

      spy.mockResolvedValueOnce({
        id: 'r2',
        domain: 'trusted-work.kh',
        ruleType: 'WHITELIST',
        note: 'Trusted portal',
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const whitelisted = await linkScannerService.scanUrl('https://portal.trusted-work.kh');
      expect(whitelisted.isMaliciousOrPhishing).toBe(false);
      expect(whitelisted.whitelisted).toBe(true);
      spy.mockRestore();
    });

    it('should issue session token on valid login and revoke on logout', async () => {
      const auth = new DashboardAuthService();
      vi.spyOn(auth, 'getDashboardSecret').mockResolvedValue('secret123');
      vi.spyOn(auth, 'isTwoFactorEnabled').mockResolvedValue(false);
      const faceSpy = vi.spyOn(webauthnService, 'isFaceRequiredOnLogin').mockResolvedValue(false);

      const fail = await auth.initiateLogin('wrong', { ip: '1.2.3.4', userAgent: 'Chrome' });
      expect(fail.ok).toBe(false);
      expect(fail.status).toBe('INVALID_KEY');

      const success = await auth.initiateLogin('secret123', { ip: '1.2.3.4', userAgent: 'Chrome' });
      expect(success.ok).toBe(true);
      expect(success.status).toBe('APPROVED');
      expect(success.sessionToken).toBeTruthy();
      expect(auth.isSessionValid(success.sessionToken)).toBe(true);

      auth.revokeSession(success.sessionToken!);
      expect(auth.isSessionValid(success.sessionToken)).toBe(false);
      faceSpy.mockRestore();
    });

    it('should handle 2FA pending approval flow properly', async () => {
      const auth = new DashboardAuthService();
      vi.spyOn(auth, 'getDashboardSecret').mockResolvedValue('secret123');
      vi.spyOn(auth, 'isTwoFactorEnabled').mockResolvedValue(true);
      const faceSpy = vi.spyOn(webauthnService, 'isFaceRequiredOnLogin').mockResolvedValue(false);

      const pending = await auth.initiateLogin('secret123', { ip: '1.2.3.4', userAgent: 'Safari' });
      expect(pending.ok).toBe(true);
      expect(pending.status).toBe('PENDING_2FA');
      expect(pending.requestId).toBeTruthy();

      expect(auth.checkPending2FA(pending.requestId!).status).toBe('PENDING');
      const resolved = auth.resolvePending2FA(pending.requestId!, true);
      expect(resolved).toBe(true);

      const done = auth.checkPending2FA(pending.requestId!);
      expect(done.status).toBe('APPROVED');
      expect(done.sessionToken).toBeTruthy();
      expect(auth.isSessionValid(done.sessionToken)).toBe(true);
      faceSpy.mockRestore();
    });

    it('should register and cryptographically verify ECDSA P-256 WebAuthn Face Scan assertion', async () => {
      const webauthn = new WebAuthnService();
      const rpId = 'assistant-auto-reply.onrender.com';

      const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
      const spkiPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();

      vi.spyOn(prisma.dashboardPasskey, 'findMany').mockResolvedValueOnce([]);
      const regOpts = await webauthn.generateRegistrationOptions(rpId);

      const regClientData = Buffer.from(
        JSON.stringify({
          type: 'webauthn.create',
          challenge: regOpts.challenge,
          origin: `https://${rpId}`,
        })
      ).toString('base64url');

      const mockPasskey = {
        id: 'pk-1',
        credentialId: 'cred-face-123',
        publicKeyPem: spkiPem,
        algorithm: -7,
        counter: 0,
        deviceName: 'iPhone Face ID',
        createdAt: new Date(),
        lastUsedAt: null,
      };
      vi.spyOn(prisma.dashboardPasskey, 'upsert').mockResolvedValueOnce(mockPasskey);

      const saved = await webauthn.verifyAndSaveRegistration({
        credentialId: 'cred-face-123',
        publicKeyDerBase64: spkiDer.toString('base64url'),
        algorithm: -7,
        clientDataJSON: regClientData,
        deviceName: 'iPhone Face ID',
      });
      expect(saved.credentialId).toBe('cred-face-123');

      // Authentication assertion flow
      vi.spyOn(prisma.dashboardPasskey, 'findMany').mockResolvedValueOnce([{ credentialId: 'cred-face-123' } as any]);
      const authOpts = await webauthn.generateAuthenticationOptions(rpId);

      const authClientDataBuf = Buffer.from(
        JSON.stringify({
          type: 'webauthn.get',
          challenge: authOpts.challenge,
          origin: `https://${rpId}`,
        })
      );
      const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
      const flagsAndCounter = Buffer.from([0x05, 0x00, 0x00, 0x00, 0x01]); // UP (0x01) + UV (0x04) = 0x05
      const authenticatorDataBuf = Buffer.concat([rpIdHash, flagsAndCounter]);

      const clientDataHash = crypto.createHash('sha256').update(authClientDataBuf).digest();
      const signedData = Buffer.concat([authenticatorDataBuf, clientDataHash]);
      const signatureBuf = crypto.sign('sha256', signedData, privateKey);

      vi.spyOn(prisma.dashboardPasskey, 'findUnique').mockResolvedValueOnce(mockPasskey);
      vi.spyOn(prisma.dashboardPasskey, 'update').mockResolvedValueOnce(mockPasskey);

      const verified = await webauthn.verifyAuthentication({
        credentialId: 'cred-face-123',
        clientDataJSON: authClientDataBuf.toString('base64url'),
        authenticatorData: authenticatorDataBuf.toString('base64url'),
        signature: signatureBuf.toString('base64url'),
        rpId,
      });

      expect(verified.verified).toBe(true);
      expect(verified.deviceName).toBe('iPhone Face ID');
    });

    it('should validate face image buffer magic bytes and size limits', () => {
      const auth = new DashboardAuthService();
      const validJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 0xaa)]);
      const dataUrl = `data:image/jpeg;base64,${validJpeg.toString('base64')}`;

      const parsed = auth.parseFaceImageBuffer(dataUrl);
      expect(parsed).toBeInstanceOf(Buffer);
      expect(parsed?.length).toBe(validJpeg.length);

      expect(auth.parseFaceImageBuffer('not-valid')).toBeNull();
      const tooSmall = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01]).toString('base64');
      expect(auth.parseFaceImageBuffer(`data:image/jpeg;base64,${tooSmall}`)).toBeNull();

      const badHeader = Buffer.alloc(600, 0x41).toString('base64');
      expect(auth.parseFaceImageBuffer(`data:image/jpeg;base64,${badHeader}`)).toBeNull();
    });

    it('should require camera face snapshot and send photo to Telegram admins on login', async () => {
      const auth = new DashboardAuthService();
      vi.spyOn(auth, 'getDashboardSecret').mockResolvedValue('secret123');
      vi.spyOn(auth, 'isTwoFactorEnabled').mockResolvedValue(false);
      const faceReqSpy = vi.spyOn(webauthnService, 'isFaceRequiredOnLogin').mockResolvedValue(true);
      const passkeySpy = vi.spyOn(webauthnService, 'hasPasskeys').mockResolvedValue(false);
      const verifySpy = vi.spyOn(ownerFaceService, 'verifyLiveFace').mockResolvedValue({
        enrolledCount: 9,
        checked: true,
        isMatch: true,
        confidence: 95,
        livenessOk: true,
        matchedAngle: 'front',
        reasonKhmer: 'ត្រូវគ្នា',
      });

      const needCam = await auth.initiateLogin('secret123', { ip: '1.2.3.4', userAgent: 'Chrome' });
      expect(needCam.ok).toBe(true);
      expect(needCam.status).toBe('REQUIRE_CAMERA_FACE');

      const sendPhoto = vi.fn().mockResolvedValue({});
      const sendMessage = vi.fn().mockResolvedValue({});
      const mockBotApi = { sendPhoto, sendMessage } as any;

      const validJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 0xbb)]);
      const faceDataUrl = `data:image/jpeg;base64,${validJpeg.toString('base64')}`;

      const approved = await auth.initiateLogin(
        'secret123',
        { ip: '1.2.3.4', userAgent: 'Chrome' },
        mockBotApi,
        faceDataUrl
      );
      expect(approved.ok).toBe(true);
      expect(approved.status).toBe('APPROVED');
      expect(approved.sessionToken).toBeTruthy();
      expect(sendPhoto).toHaveBeenCalled();

      const faceToken = await auth.completeFaceLogin(
        { ip: '5.6.7.8', userAgent: 'Edge' },
        'Windows Hello',
        mockBotApi,
        faceDataUrl
      );
      expect(auth.isSessionValid(faceToken)).toBe(true);
      expect(sendPhoto).toHaveBeenCalledTimes(2);

      verifySpy.mockRestore();
      faceReqSpy.mockRestore();
      passkeySpy.mockRestore();
    });

    it('should support cross-device camera face request approval via Telegram photo', async () => {
      const auth = new DashboardAuthService();
      vi.spyOn(auth, 'getDashboardSecret').mockResolvedValue('secret123');
      const getSettingSpy = vi.spyOn(botSettingRepository, 'getSetting');

      getSettingSpy.mockResolvedValueOnce(null);
      expect(await webauthnService.isFaceRequiredOnLogin()).toBe(true);

      getSettingSpy.mockResolvedValueOnce('false');
      expect(await webauthnService.isFaceRequiredOnLogin()).toBe(false);
      getSettingSpy.mockRestore();

      const faceReqSpy = vi.spyOn(webauthnService, 'isFaceRequiredOnLogin').mockResolvedValue(true);
      const passkeySpy = vi.spyOn(webauthnService, 'hasPasskeys').mockResolvedValue(true);
      const crossDeviceCam = await auth.initiateLogin('secret123', { ip: '9.9.9.9', userAgent: 'iPhone Safari' });
      expect(crossDeviceCam.status).toBe('REQUIRE_CAMERA_FACE');
      faceReqSpy.mockRestore();
      passkeySpy.mockRestore();

      await expect(auth.initiateCameraFaceRequest({ ip: '9.9.9.9', userAgent: 'Android Chrome' })).rejects.toThrow();

      const verifySpy = vi.spyOn(ownerFaceService, 'verifyLiveFace').mockResolvedValue({
        enrolledCount: 9,
        checked: true,
        isMatch: true,
        confidence: 92,
        livenessOk: true,
        matchedAngle: 'front',
        reasonKhmer: 'ត្រូវគ្នានឹងម្ចាស់គណនី',
      });

      const sendPhoto = vi.fn().mockResolvedValue({});
      const mockBotApi = { sendPhoto, sendMessage: vi.fn() } as any;
      const validJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 0xcc)]);
      const faceDataUrl = `data:image/jpeg;base64,${validJpeg.toString('base64')}`;

      const reqRes = await auth.initiateCameraFaceRequest(
        { ip: '9.9.9.9', userAgent: 'Android Chrome' },
        mockBotApi,
        faceDataUrl
      );
      expect(reqRes.ok).toBe(true);
      expect(reqRes.status).toBe('PENDING_2FA');
      expect(reqRes.requestId).toBeTruthy();
      expect(sendPhoto).toHaveBeenCalledTimes(1);

      expect(auth.resolvePending2FA(reqRes.requestId!, true)).toBe(true);
      const st = auth.checkPending2FA(reqRes.requestId!);
      expect(st.status).toBe('APPROVED');
      expect(auth.isSessionValid(st.sessionToken)).toBe(true);

      verifySpy.mockRestore();
    });

    it('should load 9 enrolled owner face reference photos and block mismatches', async () => {
      ownerFaceService.clearCache();
      expect(ownerFaceService.getEnrolledCount()).toBe(9);
      const meta = ownerFaceService.listMetadata();
      expect(meta).toHaveLength(9);
      const firstPhoto = ownerFaceService.getReferencePhoto('face_01_front.jpg');
      expect(firstPhoto).toBeTruthy();
      expect(firstPhoto!.buffer[0]).toBe(0xff);
      expect(firstPhoto!.buffer[1]).toBe(0xd8);
      expect(ownerFaceService.getReferencePhoto('../package.json')).toBeNull();

      const auth = new DashboardAuthService();
      vi.spyOn(auth, 'getDashboardSecret').mockResolvedValue('secret123');
      vi.spyOn(webauthnService, 'isFaceRequiredOnLogin').mockResolvedValue(true);
      const mismatchSpy = vi.spyOn(ownerFaceService, 'verifyLiveFace').mockResolvedValue({
        enrolledCount: 9,
        checked: true,
        isMatch: false,
        confidence: 18,
        livenessOk: true,
        reasonKhmer: 'ទម្រង់មុខខុសពីម្ចាស់គណនី',
      });

      const sendPhoto = vi.fn().mockResolvedValue({});
      const mockBotApi = { sendPhoto, sendMessage: vi.fn() } as any;
      const validJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 0xdd)]);
      const faceDataUrl = `data:image/jpeg;base64,${validJpeg.toString('base64')}`;

      const blockedLogin = await auth.initiateLogin(
        'secret123',
        { ip: '10.0.0.5', userAgent: 'Chrome' },
        mockBotApi,
        faceDataUrl
      );
      expect(blockedLogin.ok).toBe(false);
      expect(blockedLogin.status).toBe('FACE_MISMATCH');
      expect(sendPhoto).toHaveBeenCalledTimes(1);

      const blockedCam = await auth.initiateCameraFaceRequest(
        { ip: '10.0.0.5', userAgent: 'Chrome' },
        mockBotApi,
        faceDataUrl
      );
      expect(blockedCam.ok).toBe(false);
      expect(blockedCam.status).toBe('FACE_MISMATCH');
      expect(sendPhoto).toHaveBeenCalledTimes(2);

      mismatchSpy.mockRestore();
    });

    it('should automatically select webhook transport on Render even when BOT_MODE defaults to polling', () => {
      const renderRes = resolveBotTransport({
        BOT_TOKEN: 'dummy-token',
        BOT_MODE: 'polling',
        RENDER: 'true',
        RENDER_EXTERNAL_URL: 'https://assistant-auto-reply.onrender.com',
      } as any);
      expect(renderRes.mode).toBe('webhook');
      expect(renderRes.webhookUrl).toBe('https://assistant-auto-reply.onrender.com/telegram/webhook');
      expect(renderRes.webhookSecret).toBeTruthy();

      const localRes = resolveBotTransport({
        BOT_TOKEN: 'dummy-token',
        BOT_MODE: 'polling',
      } as any);
      expect(localRes.mode).toBe('polling');
      expect(localRes.webhookUrl).toBeUndefined();
    });

    it('should format voice duration and escaped HTML transcription card with translation and action items', () => {
      expect(formatVoiceDurationKhmer(8)).toBe('8 វិនាទី');
      expect(formatVoiceDurationKhmer(75)).toBe('1 នាទី 15 វិនាទី');
      expect(formatVoiceDurationKhmer(0)).toBe('');

      const html = formatVoiceCardHtml({
        mediaKind: 'voice',
        senderName: 'NAREAN <シ>',
        senderHandle: 'ID: 5267843076',
        forwardSource: 'Telegram Private',
        durationSeconds: 14,
        transcription: {
          transcript: 'Okay, see you at 2 PM <tomorrow>',
          language: 'English',
          khmerTranslation: 'អូខេ ជួបគ្នាម៉ោង ២ រសៀលថ្ងៃស្អែក',
          summaryKhmer: 'អ្នកផ្ញើណាត់ជួបម៉ោង ២ រសៀលស្អែក។',
          actionItemsKhmer: 'ណាត់ជួបម៉ោង 2:00 PM',
        },
      });

      expect(html).toContain('NAREAN &lt;シ&gt;');
      expect(html).toContain('Okay, see you at 2 PM &lt;tomorrow&gt;');
      expect(html).toContain('⏱️ <b>រយៈពេល៖</b> 14 វិនាទី');
      expect(html).toContain('🇰🇭 <b>បកប្រែជាខ្មែរ៖</b>');
      expect(html).toContain('📌 <b>ចំណុចសំខាន់៖</b>');
      expect(html).toContain('↪️ <b>ប្រភពដើម៖</b> Telegram Private');
    });

    it('should parse multilingual Khmer voice transcription JSON with translation and action items', async () => {
      const spy = vi.spyOn(aiService as any, 'generateWithFallback').mockResolvedValueOnce({
        text: '```json\n{"transcript":"ស្អែកម៉ោង 2 ជួបគ្នានៅសាលា","language":"ខ្មែរ","khmerTranslation":"","summaryKhmer":"ណាត់ជួបម៉ោង ២ ស្អែកនៅសាលា។","actionItemsKhmer":"ជួបម៉ោង 2 PM"}\n```',
      });
      const res = await aiService.transcribeVoiceNote(Buffer.from('dummy-audio'), 'audio/ogg', 9);
      expect(res).not.toBeNull();
      expect(res?.transcript).toBe('ស្អែកម៉ោង 2 ជួបគ្នានៅសាលា');
      expect(res?.language).toBe('ខ្មែរ');
      expect(res?.khmerTranslation).toBeUndefined();
      expect(res?.actionItemsKhmer).toBe('ជួបម៉ោង 2 PM');
      expect(spy).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({
          jsonMode: true,
          disableThinking: true,
          preferredModels: expect.arrayContaining(['gemini-3.5-flash-lite']),
        })
      );
      const optsArg = spy.mock.calls[0]?.[1] as { preferredModels?: string[] };
      expect(optsArg.preferredModels?.[0]).toBe('gemini-3.5-flash-lite');
      spy.mockRestore();
    });

    it('should send immediate status placeholder and edit it into voice card or failure message in Admin PM', async () => {
      const origFetch = globalThis.fetch;
      const availSpy = vi.spyOn(aiService, 'isAvailable').mockReturnValue(true);
      const transcribeSpy = vi.spyOn(aiService, 'transcribeVoiceNote').mockResolvedValueOnce({
        transcript: 'សួស្តីមិត្តភក្តិ',
        language: 'ខ្មែរ',
        summaryKhmer: 'អ្នកផ្ញើសួរសុខទុក្ខ។',
      });
      const saveSpy = vi.spyOn(messageRepository, 'saveVoiceTranscript').mockResolvedValue(undefined);
      const chSpy = vi.spyOn(channelArchiveService, 'getChannelId').mockResolvedValue(null);
      globalThis.fetch = vi
        .fn()
        .mockImplementation(() => Promise.resolve(new Response(Buffer.from('ogg-bytes'), { status: 200 }))) as any;

      const editMessageText = vi.fn().mockResolvedValue({});
      const sendChatAction = vi.fn().mockResolvedValue(true);
      const reply = vi.fn().mockResolvedValue({ message_id: 999 });
      const ctx: any = {
        isAdmin: true,
        chat: { id: 1667275809, type: 'private' },
        message: {
          message_id: 50,
          from: { id: 1667275809, first_name: 'SOCHEAT', username: 'CHEAT182006' },
          voice: { file_id: 'voice-file-id-1', duration: 3, file_size: 1200 },
        },
        reply,
        api: {
          sendChatAction,
          getFile: vi.fn().mockResolvedValue({ file_path: 'voice/file_1.oga' }),
          editMessageText,
        },
      };

      await handleAudioOrVideoMessage(ctx);

      expect(sendChatAction).toHaveBeenCalledWith(1667275809, 'typing');
      expect(reply).toHaveBeenCalledWith('⏳ កំពុងបំប្លែងសំឡេង...', { reply_to_message_id: 50 });
      expect(editMessageText).toHaveBeenCalledWith(
        1667275809,
        999,
        expect.stringContaining('សួស្តីមិត្តភក្តិ'),
        { parse_mode: 'HTML' }
      );

      // Verify failure path notifies Admin PM instead of staying silent
      transcribeSpy.mockResolvedValueOnce(null);
      editMessageText.mockClear();
      await handleAudioOrVideoMessage(ctx);
      expect(editMessageText).toHaveBeenCalledWith(
        1667275809,
        999,
        expect.stringContaining('មិនអាចបំប្លែងសំឡេងបានទេ'),
        { parse_mode: 'HTML' }
      );

      globalThis.fetch = origFetch;
      availSpy.mockRestore();
      transcribeSpy.mockRestore();
      saveSpy.mockRestore();
      chSpy.mockRestore();
    });
  });
});
