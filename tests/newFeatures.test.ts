import { describe, expect, it } from 'vitest';
import { aiService } from '../src/services/ai.service.js';
import { linkScannerService } from '../src/services/linkScanner.service.js';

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
});
