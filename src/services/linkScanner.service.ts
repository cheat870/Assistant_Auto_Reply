import { domainRuleRepository } from '../database/repositories/domainRule.repository.js';
import { logger } from '../utils/logger.js';
import { virusTotalService } from './virusTotal.service.js';

export interface DomainAgeInfo {
  domain: string;
  createdAt?: string;
  ageDays?: number;
}

export interface UrlScanResult {
  url: string;
  resolvedUrl: string;
  wasShortened: boolean;
  redirectHops: number;
  domainAgeDays?: number;
  domainCreatedAt?: string;
  whitelisted?: boolean;
  isMaliciousOrPhishing: boolean;
  threatType?:
    | 'TELEGRAM_PHISHING'
    | 'SCAM_AIRDROP'
    | 'VIRUSTOTAL_MALICIOUS'
    | 'SUSPICIOUS_IP'
    | 'NEW_DOMAIN'
    | 'BLACKLISTED_DOMAIN'
    | 'PUNYCODE';
  riskLevel: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';
  detectionReason?: string;
  vtMaliciousCount?: number;
  vtTotalEngines?: number;
  vtPermalink?: string;
}

const KNOWN_SHORTENERS = new Set([
  'bit.ly',
  'tinyurl.com',
  't.co',
  'goo.gl',
  'rb.gy',
  'is.gd',
  'cutt.ly',
  'shorturl.at',
  'rebrand.ly',
  'ow.ly',
  'tiny.cc',
  'surl.li',
  'buff.ly',
  'v.gd',
  'short.io',
  'lnkd.in',
]);

const LEGITIMATE_TELEGRAM_HOSTS = [
  't.me',
  'telegram.org',
  'telegram.me',
  'web.telegram.org',
  'desktop.telegram.org',
];

const TRUSTED_MAJOR_DOMAINS = new Set([
  'google.com',
  'youtube.com',
  'youtu.be',
  'github.com',
  'facebook.com',
  'fb.com',
  'instagram.com',
  'x.com',
  'twitter.com',
  'linkedin.com',
  'apple.com',
  'microsoft.com',
  'render.com',
  'onrender.com',
  'neon.tech',
  'ababank.com',
  'acledabank.com.kh',
  't.me',
  'telegram.org',
]);

const domainAgeCache = new Map<string, { info: DomainAgeInfo | null; expiresAt: number }>();

export class LinkScannerService {
  private urlRegex = /(https?:\/\/[^\s<>"{}|\\^`\[\]]+)/gi;

  /**
   * Extracts all HTTP/HTTPS URLs found in a text string.
   */
  extractUrls(text: string): string[] {
    if (!text || typeof text !== 'string') return [];
    const matches = text.match(this.urlRegex);
    if (!matches) return [];
    const cleaned = matches.map(u => u.replace(/[.,!?)]+$/, ''));
    return Array.from(new Set(cleaned));
  }

  /**
   * SSRF guard: ensures we never probe localhost, loopback, or private RFC1918/link-local networks.
   */
  isPrivateOrLocalHost(hostname: string): boolean {
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.internal')) {
      return true;
    }
    const ipv4Match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4Match) {
      const a = Number(ipv4Match[1]);
      const b = Number(ipv4Match[2]);
      if (a === 127 || a === 10 || a === 0) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
    }
    return false;
  }

  /**
   * Extracts approximate registrable domain (e.g. sub.example.com -> example.com) for RDAP lookup.
   */
  getRootDomain(hostname: string): string {
    const clean = hostname.toLowerCase().replace(/^www\./, '');
    const parts = clean.split('.').filter(Boolean);
    if (parts.length <= 2) return clean;
    const lastTwo = parts.slice(-2).join('.');
    // Handle common 2-level ccTLDs like .com.kh, .co.uk, .org.kh
    const secondLevelPrefixes = new Set(['com', 'co', 'org', 'net', 'gov', 'edu']);
    if (parts.length >= 3 && parts[parts.length - 1]!.length === 2 && secondLevelPrefixes.has(parts[parts.length - 2]!)) {
      return parts.slice(-3).join('.');
    }
    return lastTwo;
  }

  /**
   * Follows HTTP redirects safely (up to 5 hops) to reveal the real URL behind shorteners.
   */
  async unshortenUrl(targetUrl: string): Promise<{ resolvedUrl: string; hops: number; wasShortened: boolean }> {
    let current = targetUrl;
    let hops = 0;

    try {
      const initialHost = new URL(targetUrl).hostname.toLowerCase().replace(/^www\./, '');
      const isShortener = KNOWN_SHORTENERS.has(initialHost);

      if (this.isPrivateOrLocalHost(initialHost)) {
        return { resolvedUrl: targetUrl, hops: 0, wasShortened: false };
      }

      // Only follow redirects actively if it's a known shortener or looks like a tracking redirect
      if (!isShortener) {
        return { resolvedUrl: targetUrl, hops: 0, wasShortened: false };
      }

      for (let i = 0; i < 5; i++) {
        const parsed = new URL(current);
        if (this.isPrivateOrLocalHost(parsed.hostname)) break;

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3500);
        try {
          const res = await fetch(current, {
            method: 'HEAD',
            redirect: 'manual',
            signal: controller.signal,
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SocheatSecurityBot/1.0)' },
          });
          clearTimeout(timeout);

          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get('location');
            if (!loc) break;
            const nextUrl = new URL(loc, current).toString();
            if (nextUrl === current) break;
            current = nextUrl;
            hops++;
          } else {
            break;
          }
        } catch {
          clearTimeout(timeout);
          break;
        }
      }

      return {
        resolvedUrl: current,
        hops,
        wasShortened: current !== targetUrl || isShortener,
      };
    } catch {
      return { resolvedUrl: targetUrl, hops: 0, wasShortened: false };
    }
  }

  /**
   * Checks domain registration age via RDAP (public WHOIS replacement).
   */
  async checkDomainAge(hostname: string): Promise<DomainAgeInfo | null> {
    const cleanHost = hostname.toLowerCase();
    if (this.isPrivateOrLocalHost(cleanHost) || /^\d+\.\d+\.\d+\.\d+$/.test(cleanHost)) {
      return null;
    }

    const rootDomain = this.getRootDomain(cleanHost);
    if (TRUSTED_MAJOR_DOMAINS.has(rootDomain)) {
      return { domain: rootDomain };
    }

    const cached = domainAgeCache.get(rootDomain);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.info;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);

    try {
      const res = await fetch(`https://rdap.org/domain/${encodeURIComponent(rootDomain)}`, {
        signal: controller.signal,
        headers: { Accept: 'application/rdap+json, application/json' },
      });
      clearTimeout(timeout);

      if (!res.ok) {
        domainAgeCache.set(rootDomain, { info: null, expiresAt: Date.now() + 1800_000 });
        return null;
      }

      const data = (await res.json()) as { events?: Array<{ eventAction?: string; eventDate?: string }> };
      const regEvent = data.events?.find(
        e => e.eventAction === 'registration' || e.eventAction === 'registered'
      );

      if (!regEvent?.eventDate) {
        domainAgeCache.set(rootDomain, { info: null, expiresAt: Date.now() + 1800_000 });
        return null;
      }

      const createdMs = Date.parse(regEvent.eventDate);
      if (Number.isNaN(createdMs)) return null;

      const ageDays = Math.max(0, Math.floor((Date.now() - createdMs) / 86400_000));
      const info: DomainAgeInfo = {
        domain: rootDomain,
        createdAt: new Date(createdMs).toISOString().slice(0, 10),
        ageDays,
      };
      domainAgeCache.set(rootDomain, { info, expiresAt: Date.now() + 3600_000 });
      return info;
    } catch {
      clearTimeout(timeout);
      return null;
    }
  }

  /**
   * Scans a single URL (including unshortening, domain age, heuristics, and VirusTotal).
   */
  async scanUrl(targetUrl: string): Promise<UrlScanResult> {
    try {
      const { resolvedUrl, hops, wasShortened } = await this.unshortenUrl(targetUrl);
      const parsed = new URL(resolvedUrl);
      const hostname = parsed.hostname.toLowerCase();
      const rootDomain = this.getRootDomain(hostname);

      // 0. Personal Blacklist & Whitelist Check
      try {
        const domainRule = await domainRuleRepository.findMatchingRule(hostname);
        if (domainRule?.ruleType === 'BLACKLIST') {
          return {
            url: targetUrl,
            resolvedUrl,
            wasShortened,
            redirectHops: hops,
            isMaliciousOrPhishing: true,
            threatType: 'BLACKLISTED_DOMAIN',
            riskLevel: 'CRITICAL',
            detectionReason: `Domain ${domainRule.domain} ស្ថិតក្នុងបញ្ជីខ្មៅ (Personal Blacklist)${domainRule.note ? `: ${domainRule.note}` : '!'}`,
          };
        }
        if (domainRule?.ruleType === 'WHITELIST') {
          return {
            url: targetUrl,
            resolvedUrl,
            wasShortened,
            redirectHops: hops,
            whitelisted: true,
            isMaliciousOrPhishing: false,
            riskLevel: 'LOW',
            detectionReason: `Domain ${domainRule.domain} ស្ថិតក្នុងបញ្ជីសដែលទុកចិត្ត (Whitelisted)`,
          };
        }
      } catch {
        // Ignore if database unavailable (e.g., offline unit tests)
      }

      // 1. Punycode / Homograph IDN check
      if (hostname.includes('xn--')) {
        return {
          url: targetUrl,
          resolvedUrl,
          wasShortened,
          redirectHops: hops,
          isMaliciousOrPhishing: true,
          threatType: 'PUNYCODE',
          riskLevel: 'HIGH',
          detectionReason: `តំណភ្ជាប់ប្រើអក្សរក្លែងបន្លំ Punycode (${hostname}) ដែលជារឿយៗប្រើសម្រាប់បន្លំឈ្មោះវេបសាយល្បីៗ!`,
        };
      }

      // 2. Heuristic Phishing Check: Telegram Account Takeover Phishing
      const isSpoofingTelegram =
        !LEGITIMATE_TELEGRAM_HOSTS.includes(hostname) &&
        (hostname.includes('telegra') ||
          hostname.includes('t.me') ||
          hostname.includes('tg-') ||
          hostname.includes('-tg') ||
          hostname.includes('telegram-'));

      if (isSpoofingTelegram) {
        return {
          url: targetUrl,
          resolvedUrl,
          wasShortened,
          redirectHops: hops,
          isMaliciousOrPhishing: true,
          threatType: 'TELEGRAM_PHISHING',
          riskLevel: 'CRITICAL',
          detectionReason: `តំណភ្ជាប់ក្លែងបន្លំឈ្មោះ Telegram (${hostname}) ដើម្បីលួចយកគណនី (Telegram Account Phishing)!`,
        };
      }

      // 3. Heuristic Scam & Fake Airdrop Check
      const scamKeywords = [
        'airdrop',
        'free-stars',
        'telegram-gift',
        'claim-reward',
        'ton-airdrop',
        'connect-wallet',
        'login-verify',
        'verify-account',
        'aba-support',
        'wing-claim',
      ];

      const isScamMatch = scamKeywords.some(
        kw => hostname.includes(kw) || parsed.pathname.toLowerCase().includes(kw)
      );
      if (isScamMatch && !LEGITIMATE_TELEGRAM_HOSTS.includes(hostname)) {
        return {
          url: targetUrl,
          resolvedUrl,
          wasShortened,
          redirectHops: hops,
          isMaliciousOrPhishing: true,
          threatType: 'SCAM_AIRDROP',
          riskLevel: 'HIGH',
          detectionReason: `តំណភ្ជាប់សង្ស័យជាការបោកបញ្ឆោត (Scam / Fake Gift / Airdrop Phishing)!`,
        };
      }

      // 4. Raw IP Address URL Detection
      const ipRegex = /^(?:\d{1,3}\.){3}\d{1,3}$/;
      if (ipRegex.test(hostname)) {
        return {
          url: targetUrl,
          resolvedUrl,
          wasShortened,
          redirectHops: hops,
          isMaliciousOrPhishing: true,
          threatType: 'SUSPICIOUS_IP',
          riskLevel: 'HIGH',
          detectionReason: `តំណភ្ជាប់ប្រើប្រាស់ IP Address ដោយផ្ទាល់ (${hostname}) ដោយគ្មាន Domain Name ត្រឹមត្រូវ។`,
        };
      }

      // 5. Parallel VirusTotal + Domain Age (RDAP) Lookup
      const [vtReport, ageInfo] = await Promise.all([
        virusTotalService.getUrlReport(resolvedUrl),
        this.checkDomainAge(hostname),
      ]);

      if (vtReport && vtReport.isFound && vtReport.maliciousCount > 0) {
        return {
          url: targetUrl,
          resolvedUrl,
          wasShortened,
          redirectHops: hops,
          domainAgeDays: ageInfo?.ageDays,
          domainCreatedAt: ageInfo?.createdAt,
          isMaliciousOrPhishing: true,
          threatType: 'VIRUSTOTAL_MALICIOUS',
          riskLevel: vtReport.maliciousCount >= 2 ? 'CRITICAL' : 'HIGH',
          detectionReason: `រកឃើញដោយម៉ាស៊ីនប្រឆាំងមេរោគ VirusTotal ចំនួន ${vtReport.maliciousCount}/${vtReport.totalEngines} ថាជាវេបសាយគ្រោះថ្នាក់/Phishing!`,
          vtMaliciousCount: vtReport.maliciousCount,
          vtTotalEngines: vtReport.totalEngines,
          vtPermalink: vtReport.permalink,
        };
      }

      // 6. Newly Registered Domain (< 30 days) Flag
      if (
        ageInfo?.ageDays !== undefined &&
        ageInfo.ageDays < 30 &&
        !TRUSTED_MAJOR_DOMAINS.has(rootDomain)
      ) {
        return {
          url: targetUrl,
          resolvedUrl,
          wasShortened,
          redirectHops: hops,
          domainAgeDays: ageInfo.ageDays,
          domainCreatedAt: ageInfo.createdAt,
          isMaliciousOrPhishing: true,
          threatType: 'NEW_DOMAIN',
          riskLevel: 'HIGH',
          detectionReason: `វេបសាយ ${rootDomain} ទើបតែបង្កើតថ្មីបានត្រឹម ${ageInfo.ageDays} ថ្ងៃ (${ageInfo.createdAt}) — ហានិភ័យខ្ពស់ជា Scam/Phishing!`,
          vtMaliciousCount: vtReport?.maliciousCount,
          vtTotalEngines: vtReport?.totalEngines,
          vtPermalink: vtReport?.permalink,
        };
      }

      return {
        url: targetUrl,
        resolvedUrl,
        wasShortened,
        redirectHops: hops,
        domainAgeDays: ageInfo?.ageDays,
        domainCreatedAt: ageInfo?.createdAt,
        isMaliciousOrPhishing: false,
        riskLevel: 'LOW',
        vtMaliciousCount: vtReport?.maliciousCount,
        vtTotalEngines: vtReport?.totalEngines,
        vtPermalink: vtReport?.permalink,
      };
    } catch (err) {
      logger.warn({ err, targetUrl }, 'Failed to parse or scan URL');
      return {
        url: targetUrl,
        resolvedUrl: targetUrl,
        wasShortened: false,
        redirectHops: 0,
        isMaliciousOrPhishing: false,
        riskLevel: 'UNKNOWN',
      };
    }
  }

  /**
   * Scans a text message for any phishing or malicious URLs.
   * Returns array of detected malicious results.
   */
  async scanMessageText(text: string): Promise<UrlScanResult[]> {
    const urls = this.extractUrls(text);
    if (urls.length === 0) return [];

    const results: UrlScanResult[] = [];
    for (const u of urls.slice(0, 5)) {
      const scan = await this.scanUrl(u);
      if (scan.isMaliciousOrPhishing) {
        results.push(scan);
      }
    }
    return results;
  }

  /**
   * Formats a human-readable Khmer report for Admin Forward-to-Scan / /scan command.
   */
  formatScanReport(result: UrlScanResult): string {
    const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const statusHeader = result.isMaliciousOrPhishing
      ? `🚨 <b>[គ្រោះថ្នាក់ / SUSPICIOUS LINK DETECTED]</b>`
      : `✅ <b>[លទ្ធផលស្កេនតំណភ្ជាប់ - SAFE / LOW RISK]</b>`;

    const lines = [statusHeader, ``];
    lines.push(`🔗 <b>តំណភ្ជាប់ដើម៖</b> <code>${escape(result.url)}</code>`);
    if (result.wasShortened && result.resolvedUrl !== result.url) {
      lines.push(`↪️ <b>គោលដៅពិត (Unshortened ${result.redirectHops} hop)៖</b> <code>${escape(result.resolvedUrl)}</code>`);
    }
    lines.push(`⚠️ <b>កម្រិតហានិភ័យ៖</b> <b>${result.riskLevel}</b>`);

    if (result.domainAgeDays !== undefined) {
      const ageWarning = result.domainAgeDays < 30 ? ' ⚠️ (វេបសាយទើបបង្កើតថ្មី!)' : ' ✅';
      lines.push(`📅 <b>អាយុកាល Domain៖</b> ${result.domainAgeDays} ថ្ងៃ (បង្កើត: ${result.domainCreatedAt || 'N/A'})${ageWarning}`);
    } else {
      lines.push(`📅 <b>អាយុកាល Domain៖</b> <i>មិនមានទិន្នន័យ RDAP</i>`);
    }

    if (result.vtTotalEngines && result.vtTotalEngines > 0) {
      lines.push(`🛡️ <b>VirusTotal៖</b> ${result.vtMaliciousCount || 0}/${result.vtTotalEngines} ម៉ាស៊ីនរាយការណ៍គ្រោះថ្នាក់`);
    }

    if (result.detectionReason) {
      lines.push(``);
      lines.push(`🔍 <b>ការវិភាគ៖</b> ${escape(result.detectionReason)}`);
    }

    return lines.join('\n');
  }
}

export const linkScannerService = new LinkScannerService();
