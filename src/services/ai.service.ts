import { GoogleGenAI } from '@google/genai';
import { getEnv } from '../config/env.js';
import { logger } from '../utils/logger.js';

export interface BankSlipAnalysis {
  isBankSlip: boolean;
  bankName?: string;
  amount?: string;
  currency?: string;
  transactionId?: string;
  senderName?: string;
  receiverName?: string;
  dateTime?: string;
  status: 'VERIFIED' | 'SUSPICIOUS' | 'UNCLEAR' | 'NOT_A_SLIP';
  summaryKhmer: string;
}

export interface VoiceTranscription {
  transcript: string;
  khmerTranslation?: string;
  language: string;
  summaryKhmer: string;
  actionItemsKhmer?: string;
}

export interface QrCodeAnalysis {
  isQrCode: boolean;
  qrType: 'TELEGRAM_LOGIN' | 'PAYMENT_KHQR' | 'URL' | 'TEXT' | 'UNKNOWN' | 'NOT_A_QR';
  decodedContent?: string;
  isPhishingOrSuspicious: boolean;
  threatDetails?: string;
  summaryKhmer: string;
}

export interface ScamDetectionResult {
  isScamOrOtpTheft: boolean;
  scamCategory: 'OTP_THEFT' | 'IMPERSONATION' | 'FAKE_BANK_SUPPORT' | 'FINANCIAL_SCAM' | 'NONE';
  riskLevel: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  reasonKhmer: string;
}

export interface ExtractedReminderResult {
  hasScheduleOrTodo: boolean;
  title?: string;
  details?: string;
  dueIsoUtc?: string | null;
}

export interface SilentTextAnalysis {
  scam: ScamDetectionResult;
  reminder: ExtractedReminderResult;
}

export interface FaceMatchAnalysis {
  isMatch: boolean;
  confidence: number;
  livenessOk: boolean;
  matchedAngle?: string;
  reasonKhmer: string;
}

interface GenerateFallbackOptions {
  preferredModels?: string[];
  jsonMode?: boolean;
  disableThinking?: boolean;
  timeoutMs?: number;
}

export class AiService {
  private client: GoogleGenAI | null = null;
  private preferRestTransport = false;
  private unhealthyModels = new Map<string, number>();
  private modelsWithoutZeroThinking = new Set<string>();
  public lastErrorSummary: string | null = null;

  private getClient(): GoogleGenAI | null {
    const env = getEnv();
    if (!env.GEMINI_API_KEY) return null;
    if (!this.client) {
      this.client = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
    }
    return this.client;
  }

  isAvailable(): boolean {
    return Boolean(getEnv().GEMINI_API_KEY);
  }

  private getErrorStatus(err: any): number | undefined {
    const direct = Number(err?.status ?? err?.statusCode ?? err?.code);
    if (!Number.isNaN(direct) && direct >= 400 && direct < 600) {
      return direct;
    }
    const msg = String(err?.message || err || '');
    const match = msg.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
    return match ? Number(match[1]) : undefined;
  }

  private markModelCooldown(model: string, status?: number): void {
    if (status === 404) {
      this.unhealthyModels.set(model, Date.now() + 10 * 60_000);
    } else if (status === 429 || status === 503) {
      this.unhealthyModels.set(model, Date.now() + 20_000);
    }
  }

  private buildRestParts(contents: any): any[] {
    if (typeof contents === 'string') {
      return [{ text: contents }];
    }
    if (Array.isArray(contents)) {
      return contents.map(item => {
        if (item.text) return { text: item.text };
        if (item.inlineData) {
          return {
            inline_data: {
              mime_type: item.inlineData.mimeType,
              data: item.inlineData.data,
            },
          };
        }
        return item;
      });
    }
    return [];
  }

  private buildGenerationConfig(
    model: string,
    opts: GenerateFallbackOptions,
    allowThinkingConfig: boolean,
    allowJsonMode: boolean = true
  ): { sdkConfig: Record<string, any>; restGenConfig: Record<string, any> } {
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const sdkConfig: Record<string, any> = {
      httpOptions: { timeout: timeoutMs },
      abortSignal: AbortSignal.timeout(timeoutMs),
    };
    const restGenConfig: Record<string, any> = {};

    if (allowJsonMode && opts.jsonMode) {
      sdkConfig.responseMimeType = 'application/json';
      restGenConfig.responseMimeType = 'application/json';
    }

    if (
      allowThinkingConfig &&
      opts.disableThinking &&
      !model.includes('pro') &&
      !this.modelsWithoutZeroThinking.has(model)
    ) {
      sdkConfig.thinkingConfig = { thinkingBudget: 0 };
      restGenConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    return { sdkConfig, restGenConfig };
  }

  private async callDirectRest(
    model: string,
    apiKey: string,
    parts: any[],
    restGenConfig: Record<string, any>,
    timeoutMs: number
  ): Promise<{ ok: boolean; status: number; text?: string; errBody?: string }> {
    const restUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
    const body: Record<string, any> = { contents: [{ parts }] };
    if (Object.keys(restGenConfig).length > 0) {
      body.generationConfig = restGenConfig;
    }

    const restRes = await fetch(restUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (restRes.ok) {
      const data = (await restRes.json()) as any;
      const candidateParts = data.candidates?.[0]?.content?.parts;
      const text = Array.isArray(candidateParts)
        ? candidateParts
            .filter((p: any) => !p?.thought && typeof p?.text === 'string')
            .map((p: any) => p.text)
            .join('') || candidateParts[0]?.text
        : undefined;
      return { ok: Boolean(text), status: restRes.status, text };
    }

    const errBody = await restRes.text().catch(() => '');
    return { ok: false, status: restRes.status, errBody };
  }

  /**
   * Tries multiple Gemini models with fast timeouts, thinking optimization, and SDK/REST fallback.
   */
  private async generateWithFallback(
    contents: any,
    preferredModelsOrOptions?: string[] | GenerateFallbackOptions
  ): Promise<any> {
    const ai = this.getClient();
    if (!ai) return null;

    const opts: GenerateFallbackOptions = Array.isArray(preferredModelsOrOptions)
      ? { preferredModels: preferredModelsOrOptions }
      : preferredModelsOrOptions || {};

    const env = getEnv();
    const allModels = [
      ...(opts.preferredModels || []),
      env.GEMINI_MODEL,
      'gemini-3.5-flash-lite',
      'gemini-2.5-flash',
      'gemini-3.8-flash',
      'gemini-2.5-pro',
      'gemini-3.8-pro',
    ].filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx);

    const now = Date.now();
    const activeModels = allModels.filter(m => {
      const until = this.unhealthyModels.get(m);
      return !until || until <= now;
    });
    const candidateModels = activeModels.length > 0 ? activeModels : allModels;

    const apiKey = env.GEMINI_API_KEY?.trim();
    const restParts = this.buildRestParts(contents);
    const timeoutMs = opts.timeoutMs ?? 15_000;
    let lastError: any = null;

    for (const model of candidateModels) {
      let allowThinkingConfig = true;
      let allowJsonMode = true;

      for (let configPass = 0; configPass < 2; configPass++) {
        const { sdkConfig, restGenConfig } = this.buildGenerationConfig(
          model,
          opts,
          allowThinkingConfig,
          allowJsonMode
        );

        let shouldTryRest = this.preferRestTransport;

        // 1. Try via official Google GenAI SDK unless REST was already proven faster/required
        if (!shouldTryRest) {
          try {
            const response = await ai.models.generateContent({
              model,
              contents,
              config: sdkConfig,
            });
            if (response && response.text) {
              return response;
            }
          } catch (err: any) {
            lastError = err;
            const status = this.getErrorStatus(err);
            const errMsg = err?.message || String(err);

            if (status === 400 && configPass === 0 && (sdkConfig.thinkingConfig || sdkConfig.responseMimeType)) {
              if (/thinking/i.test(errMsg)) {
                this.modelsWithoutZeroThinking.add(model);
                allowThinkingConfig = false;
              } else {
                allowThinkingConfig = false;
                allowJsonMode = false;
              }
              continue;
            }

            logger.warn({ model, status, errMsg }, 'Gemini SDK attempt failed');

            // Model doesn't exist or rate-limited/overloaded -> move straight to next model
            if (status === 404 || status === 429 || status === 503) {
              this.markModelCooldown(model, status);
              break;
            }

            shouldTryRest = true;
          }
        }

        // 2. Direct REST path (if preferred or SDK failed with transport/auth error)
        if (shouldTryRest && apiKey) {
          try {
            let restResult = await this.callDirectRest(
              model,
              apiKey,
              restParts,
              restGenConfig,
              timeoutMs
            );

            if (
              !restResult.ok &&
              restResult.status === 400 &&
              configPass === 0 &&
              (restGenConfig.thinkingConfig || restGenConfig.responseMimeType)
            ) {
              if (/thinking/i.test(restResult.errBody || '')) {
                this.modelsWithoutZeroThinking.add(model);
                allowThinkingConfig = false;
              } else {
                allowThinkingConfig = false;
                allowJsonMode = false;
              }
              continue;
            }

            // Single brief retry on 503/429 only for the first candidate model
            if (
              !restResult.ok &&
              (restResult.status === 503 || restResult.status === 429) &&
              model === candidateModels[0]
            ) {
              await new Promise(r => setTimeout(r, 400));
              restResult = await this.callDirectRest(
                model,
                apiKey,
                restParts,
                restGenConfig,
                timeoutMs
              );
            }

            if (restResult.ok && restResult.text) {
              if (!this.preferRestTransport) {
                this.preferRestTransport = true;
              }
              return { text: restResult.text };
            }

            this.markModelCooldown(model, restResult.status);
            logger.warn(
              { model, status: restResult.status, errBody: restResult.errBody },
              'Gemini Direct REST returned error'
            );
          } catch (fetchErr: any) {
            lastError = fetchErr;
            logger.warn(
              { model, fetchErr: fetchErr?.message || String(fetchErr) },
              'Gemini Direct REST fetch error'
            );
          }
        }

        break;
      }
    }

    const errMsg = lastError?.message || String(lastError || 'All Gemini SDK and REST candidate models failed');
    this.lastErrorSummary = errMsg.slice(0, 300);
    logger.error({ lastError: this.lastErrorSummary }, 'All Gemini SDK and REST candidate models failed');
    return null;
  }

  /**
   * Generates a context-aware polite auto-reply using Gemini AI.
   * Answers user's question in natural Khmer/English and clarifies Socheat is currently occupied.
   */
  async generateSmartAutoReply(
    userText: string,
    senderName: string = 'ភ្ញៀវ'
  ): Promise<string | null> {
    const env = getEnv();
    if (!env.AI_AUTO_REPLY_ENABLED) return null;

    try {
      const prompt = `
You are the personal AI Assistant for SOCHEAT on Telegram.
The user "${senderName}" just sent this message:
"${userText}"

Instructions:
1. Respond politely, helpfully, and concisely strictly in Cambodian Khmer (ភាសាខ្មែរ) using only standard Khmer script (or English if the user wrote in English). NEVER use Burmese, Thai, or any non-Khmer scripts.
2. If the user asks a question (such as prices, services, greeting, status, or basic math/queries), provide a direct, helpful, and courteous response.
3. Inform the user respectfully that SOCHEAT is currently occupied and will reply personally as soon as available.
4. Keep the tone friendly, professional, and trustworthy.
5. End the reply with:
"\n\n🤖 <i>AI Assistant ជំនួស SOCHEAT (គាត់នឹងឆ្លើយតបផ្ទាល់ពេលទំនេរ)</i>"

Output only the reply text formatted cleanly for Telegram.`;

      const response = await this.generateWithFallback(prompt, {
        disableThinking: true,
        timeoutMs: 12_000,
      });
      return response?.text?.trim() || null;
    } catch (err) {
      logger.error({ err }, 'Gemini AI Smart Auto-Reply generation failed');
      return null;
    }
  }

  /**
   * Transcribes a Telegram voice note, video note, or audio file to accurate verbatim text + Khmer translation/summary.
   */
  async transcribeVoiceNote(
    audioBuffer: Buffer,
    mimeType: string = 'audio/ogg',
    durationSeconds?: number
  ): Promise<VoiceTranscription | null> {
    try {
      const durNote = durationSeconds ? ` (Duration: ${durationSeconds} seconds)` : '';
      const prompt = `
You are an expert multilingual & Cambodian Khmer Speech-to-Text AI transcriptionist.
Listen carefully to the ENTIRE audio track${durNote} from start to finish and transcribe it with high precision.

CRITICAL RULES:
1. "transcript": Transcribe the EXACT words spoken verbatim in the ORIGINAL spoken language(s):
   - Speakers are frequently Cambodian speaking conversational Khmer (ភាសាខ្មែរ), Phnom Penh casual dialect, or Khmer mixed with English loanwords (e.g., "OK", "transfer", "send", "ម៉ោង ២", numbers, prices, locations).
   - If the speaker speaks Khmer, write those Khmer words accurately in standard Khmer Unicode script (អក្សរខ្មែរ). NEVER silently translate Khmer speech into English inside "transcript".
   - If the speaker speaks English (or Thai/Chinese/etc.), write those spoken words verbatim in their original language.
   - Pay special attention to short phrases, times (e.g. ម៉ោង 2), dates, amounts, phone numbers, and names. Do NOT invent or repeat duplicate phrases unless actually spoken twice.
   - If the audio contains only silence, breathing, or unintelligible noise with no spoken words, set "transcript": "(គ្មានសំឡេងនិយាយច្បាស់លាស់)".
2. "language": Concise language label in Khmer (e.g., "ខ្មែរ", "English", "ខ្មែរ + English", "ថៃ", "ចិន").
3. "khmerTranslation": If any spoken words are in English or another non-Khmer language, translate the full message into natural, accurate Cambodian Khmer. If the transcript is already purely in Khmer, set this to "".
4. "summaryKhmer": Brief 1-2 sentence accurate summary in natural Cambodian Khmer explaining what the speaker says or wants.
5. "actionItemsKhmer": If there is a concrete request, schedule/time/date, amount, phone number, or next step, summarize it briefly in Khmer (otherwise "").

Output strictly valid JSON (no markdown fences):
{
  "transcript": "...",
  "language": "...",
  "khmerTranslation": "",
  "summaryKhmer": "...",
  "actionItemsKhmer": ""
}`;

      const response = await this.generateWithFallback(
        [
          {
            inlineData: {
              data: audioBuffer.toString('base64'),
              mimeType,
            },
          },
          { text: prompt },
        ],
        {
          preferredModels: [getEnv().GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-3.8-flash'],
          jsonMode: true,
          disableThinking: true,
          timeoutMs: 18_000,
        }
      );

      const raw = response?.text || '';
      if (!raw) return null;
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      const cleanJson = (jsonMatch ? jsonMatch[0] : raw).replace(/```json/g, '').replace(/```/g, '').trim();
      const parsed = JSON.parse(cleanJson) as Partial<VoiceTranscription>;

      const transcript = (parsed.transcript || raw).trim();
      const khmerTranslation = (parsed.khmerTranslation || '').trim();
      const actionItemsKhmer = (parsed.actionItemsKhmer || '').trim();

      return {
        transcript,
        khmerTranslation: khmerTranslation && khmerTranslation !== transcript ? khmerTranslation : undefined,
        language: (parsed.language || 'មិនស្គាល់').trim(),
        summaryKhmer: (parsed.summaryKhmer || 'សារសំឡេងទទួលបានជោគជ័យ។').trim(),
        actionItemsKhmer: actionItemsKhmer || undefined,
      };
    } catch (err) {
      logger.error({ err }, 'Gemini AI Voice Transcription failed');
      return null;
    }
  }

  /**
   * Performs OCR and structure extraction on bank slips and payment receipts (ABA, Bakong KHQR, etc.).
   */
  async analyzeBankSlip(
    imageBuffer: Buffer,
    mimeType: string = 'image/jpeg'
  ): Promise<BankSlipAnalysis | null> {
    try {
      const prompt = `
Analyze this image to determine if it is a bank transfer slip or payment receipt (e.g. ABA Bank, Bakong KHQR, ACLEDA, Wing, Canadia Bank, etc.).
Extract the details accurately into JSON:
{
  "isBankSlip": true,
  "bankName": "Bank name (e.g. ABA Bank / Bakong / Wing)",
  "amount": "Transfer amount (e.g. 50.00)",
  "currency": "USD or KHR",
  "transactionId": "Transaction ID or Ref Number",
  "senderName": "Name of sender if visible",
  "receiverName": "Name of recipient if visible",
  "dateTime": "Date and time of transaction",
  "status": "VERIFIED" | "SUSPICIOUS" | "UNCLEAR" | "NOT_A_SLIP",
  "summaryKhmer": "ការផ្ទេរប្រាក់ចំនួន $X ទៅកាន់ Y តាមរយៈធនាគារ Z"
}
If this image is not a payment receipt/bank slip, set "isBankSlip": false and "status": "NOT_A_SLIP".`;

      const response = await this.generateWithFallback(
        [
          {
            inlineData: {
              data: imageBuffer.toString('base64'),
              mimeType,
            },
          },
          { text: prompt },
        ],
        { jsonMode: true, disableThinking: true, timeoutMs: 15_000 }
      );

      const raw = response?.text || '';
      if (!raw) return null;
      const cleanJson = raw.replace(/```json/g, '').replace(/```/g, '').trim();
      const parsed: BankSlipAnalysis = JSON.parse(cleanJson);
      return parsed;
    } catch (err) {
      logger.error({ err }, 'Gemini AI Bank Slip Analysis failed');
      return null;
    }
  }

  /**
   * Decodes and inspects a QR code image to detect phishing, Telegram session hijacking, or payment codes.
   */
  async analyzeQrCode(
    imageBuffer: Buffer,
    mimeType: string = 'image/jpeg'
  ): Promise<QrCodeAnalysis | null> {
    try {
      const prompt = `
Carefully examine this image to determine if it contains a QR code.
If a QR code is detected:
1. Decode the content inside the QR code (extract the URL, login token, text, or payment string).
2. Classify its type:
   - "TELEGRAM_LOGIN": If it looks like a Telegram login QR code (tg://login?token=..., web.telegram.org login, or QR login for Telegram desktop/web). CRITICAL: Unknown Telegram login QRs are used by hackers to hijack personal accounts!
   - "PAYMENT_KHQR": If it is a Cambodian Bakong KHQR, ABA KHQR, or bank payment code.
   - "URL": Any other general website URL.
   - "TEXT": Plain text or data.
   - "UNKNOWN": Other unidentifiable format.
3. Assess if it is a phishing link, malicious URL, or account takeover threat.
4. Output strictly in JSON format:
{
  "isQrCode": true,
  "qrType": "TELEGRAM_LOGIN" | "PAYMENT_KHQR" | "URL" | "TEXT" | "UNKNOWN",
  "decodedContent": "Extracted URL or raw string",
  "isPhishingOrSuspicious": true/false,
  "threatDetails": "Detailed reason why it is safe or dangerous",
  "summaryKhmer": "ការពន្យល់ជាភាសាខ្មែរសុទ្ធសាធ (ហាមប្រើភាសាផ្សេង)"
}
If NO QR code is found in the image, output:
{
  "isQrCode": false,
  "qrType": "NOT_A_QR",
  "isPhishingOrSuspicious": false,
  "summaryKhmer": "មិនមែនជារូបភាព QR Code ឡើយ។"
}`;

      const response = await this.generateWithFallback(
        [
          {
            inlineData: {
              data: imageBuffer.toString('base64'),
              mimeType,
            },
          },
          { text: prompt },
        ],
        { jsonMode: true, disableThinking: true, timeoutMs: 15_000 }
      );

      const raw = response?.text || '';
      if (!raw) return null;
      const cleanJson = raw.replace(/```json/g, '').replace(/```/g, '').trim();
      const parsed: QrCodeAnalysis = JSON.parse(cleanJson);
      return parsed;
    } catch (err) {
      logger.error({ err }, 'Gemini AI QR Code Analysis failed');
      return null;
    }
  }

  /**
   * Fast deterministic check for high-confidence OTP theft / account takeover phrases.
   */
  detectHeuristicScam(text: string): ScamDetectionResult {
    const lower = text.toLowerCase();

    const otpTriggers = [
      'send me the code',
      'send code',
      'verification code',
      'login code',
      'telegram code',
      'otp',
      '2fa code',
      'កូដ otp',
      'លេខកូដផ្ទៀងផ្ទាត់',
      'ផ្ញើកូដ',
      'កូដ telegram',
      'សុំកូដ',
      'កូដ ៥ ខ្ទង់',
      'កូដ 5 ខ្ទង់',
      'កូដ 6 ខ្ទង់',
    ];

    if (otpTriggers.some(t => lower.includes(t))) {
      return {
        isScamOrOtpTheft: true,
        scamCategory: 'OTP_THEFT',
        riskLevel: 'CRITICAL',
        reasonKhmer:
          'សារនេះមានសញ្ញាស្នើសុំលេខកូដសម្ងាត់ (OTP / Verification Code) — ហាមផ្តល់លេខកូដ Telegram ឬធនាគារទៅឱ្យនរណាម្នាក់ជាដាច់ខាត!',
      };
    }

    const impersonationTriggers = [
      'account will be suspended',
      'account suspended',
      'verify your telegram',
      'aba support',
      'wing support',
      'គណនីរបស់អ្នកត្រូវបានផ្អាក',
      'គណនីមានបញ្ហា',
      'ឈ្នះរង្វាន់',
    ];

    if (impersonationTriggers.some(t => lower.includes(t))) {
      return {
        isScamOrOtpTheft: true,
        scamCategory: 'FAKE_BANK_SUPPORT',
        riskLevel: 'HIGH',
        reasonKhmer:
          'សារនេះមានលក្ខណៈបន្លំជាបុគ្គលិកគាំទ្រ (Fake Support / Account Suspension Scam)។ សូមប្រុងប្រយ័ត្នខ្ពស់!',
      };
    }

    return {
      isScamOrOtpTheft: false,
      scamCategory: 'NONE',
      riskLevel: 'LOW',
      reasonKhmer: '',
    };
  }

  /**
   * Silently analyzes incoming personal text in ONE Gemini pass for:
   * 1) Social engineering / Scam / OTP Theft detection
   * 2) Appointment / Schedule / Reminder extraction
   */
  async analyzeIncomingTextSilently(
    text: string,
    senderName: string = 'User'
  ): Promise<SilentTextAnalysis> {
    const heuristicScam = this.detectHeuristicScam(text);
    const defaultResult: SilentTextAnalysis = {
      scam: heuristicScam,
      reminder: { hasScheduleOrTodo: false },
    };

    const trimmed = text.trim();
    if (!trimmed || trimmed.length < 6) {
      return defaultResult;
    }

    if (!this.isAvailable()) {
      return defaultResult;
    }

    try {
      const nowUtc = new Date();
      const ictNow = new Date(nowUtc.getTime() + 7 * 3600000);
      const ictString = ictNow.toISOString().replace('T', ' ').slice(0, 19) + ' (UTC+7 Cambodia Time)';

      const prompt = `
You are a silent personal security & executive assistant AI protecting SOCHEAT's Telegram account.
Current Cambodia local date & time: ${ictString}
Sender name: "${senderName}"
Message text: "${trimmed.replace(/"/g, '\\"')}"

Analyze this single message carefully for TWO tasks:

TASK 1 - SCAM / OTP THEFT / SOCIAL ENGINEERING DETECTION:
Detect if the sender is trying to:
- Ask for Telegram login codes, OTPs, 2FA passwords, or verification codes ("OTP_THEFT")
- Impersonate a friend/relative urgently asking to borrow/transfer money ("IMPERSONATION")
- Impersonate bank staff (ABA, ACLEDA, Wing) or Telegram Support ("FAKE_BANK_SUPPORT")
- Pitch investment/crypto/airdrop/prize/job scams ("FINANCIAL_SCAM")
Be careful NOT to false-positive on normal friendly chats, casual greetings, or normal work/school coordination.

TASK 2 - SMART REMINDER / SCHEDULE EXTRACTION:
Detect if the message proposes or mentions a concrete meeting, appointment, deadline, event, or important follow-up task with a date/time (e.g., "ស្អែកម៉ោង ២ រសៀល ជួបគ្នានៅ...", "tomorrow at 3pm", "ជួយផ្ញើឯកសារមុនម៉ោង 5 ល្ងាច", "ថ្ងៃសុក្រ ម៉ោង 9 ព្រឹក").
If a date/time is mentioned, convert it from Cambodia Time (UTC+7) to an exact ISO-8601 UTC string in "dueIsoUtc" (e.g. "2026-12-03T07:00:00.000Z"). If no specific time is mentioned but it's a clear task/appointment, set "dueIsoUtc": null.

Respond strictly with valid JSON only (no markdown fences):
{
  "scam": {
    "isScamOrOtpTheft": false,
    "scamCategory": "NONE",
    "riskLevel": "LOW",
    "reasonKhmer": ""
  },
  "reminder": {
    "hasScheduleOrTodo": false,
    "title": "",
    "details": "",
    "dueIsoUtc": null
  }
}
All Khmer text fields ("reasonKhmer", "title", "details") MUST be written strictly in natural Cambodian Khmer (or English if the message is English).`;

      const response = await this.generateWithFallback(prompt, {
        jsonMode: true,
        disableThinking: true,
        timeoutMs: 12_000,
      });
      const raw = response?.text || '';
      if (!raw) return defaultResult;

      const cleanJson = raw.replace(/```json/g, '').replace(/```/g, '').trim();
      const parsed = JSON.parse(cleanJson) as Partial<SilentTextAnalysis>;

      const aiScam = parsed.scam;
      const finalScam: ScamDetectionResult = heuristicScam.isScamOrOtpTheft
        ? heuristicScam
        : {
            isScamOrOtpTheft: Boolean(aiScam?.isScamOrOtpTheft),
            scamCategory: aiScam?.scamCategory || 'NONE',
            riskLevel: aiScam?.riskLevel || 'LOW',
            reasonKhmer: aiScam?.reasonKhmer || '',
          };

      const aiRem = parsed.reminder;
      const finalReminder: ExtractedReminderResult = {
        hasScheduleOrTodo: Boolean(aiRem?.hasScheduleOrTodo && aiRem?.title),
        title: aiRem?.title?.trim() || undefined,
        details: aiRem?.details?.trim() || undefined,
        dueIsoUtc: aiRem?.dueIsoUtc || null,
      };

      return { scam: finalScam, reminder: finalReminder };
    } catch (err) {
      logger.warn({ err }, 'Gemini silent text analysis failed, falling back to heuristic check');
      return defaultResult;
    }
  }

  /**
   * Compares a live login camera snapshot against enrolled reference photos of the owner (SOCHEAT).
   */
  async verifyFaceMatch(
    referenceImages: Array<{ label: string; base64: string; mimeType: string }>,
    liveImageBase64: string,
    liveMimeType: string = 'image/jpeg'
  ): Promise<FaceMatchAnalysis | null> {
    if (!referenceImages.length || !liveImageBase64 || !this.isAvailable()) {
      return null;
    }

    try {
      const prompt = `
You are performing biometric face verification for personal security portal login.
The first ${referenceImages.length} image(s) (${referenceImages.map((r, i) => `#${i + 1}:${r.label}`).join(', ')}) are ENROLLED REFERENCE PHOTOS of the authorized owner (SOCHEAT) across multiple angles.
The LAST image is the LIVE CAMERA SNAPSHOT captured right now during login.

Carefully compare stable facial biometrics (eye geometry, eyebrow ridge/markings, nose bridge/tip shape, lip structure, jawline, cheekbone proportions, ear/chin structure) while ignoring lighting, camera lens distortion, clothing, background, hair styling, or facial expression.
Also check livenessOk: verify the last image shows an actual human face in front of a camera (not dark/covered, ceiling, wall, or obvious digital screen bezel photo-spoof).

Rules:
- Set "isMatch": true ONLY if the person in the last image is clearly the SAME person as the enrolled reference photos.
- Set "isMatch": false if it is a different person, if no clear face is visible, or if uncertain.
- Confidence should be 0 to 100.

Output strictly JSON (no markdown fences):
{
  "isMatch": true or false,
  "confidence": 0-100,
  "livenessOk": true or false,
  "matchedAngle": "front|left|right|up|down|smile|other",
  "reasonKhmer": "ការពន្យល់ខ្លីជាភាសាខ្មែរ (ហាមប្រើភាសាផ្សេងក្រៅពីខ្មែរ)"
}`;

      const contents: any[] = [];
      for (const ref of referenceImages) {
        contents.push({
          inlineData: {
            data: ref.base64,
            mimeType: ref.mimeType || 'image/jpeg',
          },
        });
      }
      contents.push({
        inlineData: {
          data: liveImageBase64,
          mimeType: liveMimeType,
        },
      });
      contents.push({ text: prompt });

      const response = await this.generateWithFallback(contents, {
        jsonMode: true,
        disableThinking: true,
        timeoutMs: 18_000,
      });
      const raw = response?.text || '';
      if (!raw) return null;

      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      const cleanJson = (jsonMatch ? jsonMatch[0] : raw).replace(/```json/g, '').replace(/```/g, '').trim();
      const parsed = JSON.parse(cleanJson) as Partial<FaceMatchAnalysis>;

      const confidence = Math.max(0, Math.min(100, Number(parsed.confidence ?? 0) || 0));
      const livenessOk = parsed.livenessOk !== false;
      const isMatch = Boolean(parsed.isMatch) && livenessOk && confidence >= 65;

      return {
        isMatch,
        confidence,
        livenessOk,
        matchedAngle: parsed.matchedAngle,
        reasonKhmer:
          parsed.reasonKhmer?.trim() ||
          (isMatch ? 'ផ្ទៀងផ្ទាត់មុខត្រូវគ្នានឹងម្ចាស់គណនី' : 'មុខមិនត្រូវគ្នានឹងម្ចាស់គណនីទេ'),
      };
    } catch (err) {
      logger.warn({ err }, 'Gemini face verification failed');
      return null;
    }
  }
}

export const aiService = new AiService();
