import crypto from 'node:crypto';
import { prisma } from '../database/prisma.js';
import { botSettingRepository } from '../database/repositories/botSetting.repository.js';

interface ChallengeEntry {
  challenge: string;
  rpId: string;
  purpose: 'register' | 'login';
  expiresAt: number;
}

const CHALLENGE_TTL_MS = 2 * 60 * 1000; // 2 minutes

export class WebAuthnService {
  private challenges = new Map<string, ChallengeEntry>();

  getRpId(hostHeader: string | undefined, url: URL): string {
    const rawHost = hostHeader || url.hostname || 'localhost';
    return rawHost.split(':')[0]!.toLowerCase();
  }

  async isFaceRequiredOnLogin(): Promise<boolean> {
    try {
      const val = await botSettingRepository.getSetting('DASHBOARD_FACE_REQUIRED');
      // Default to true when unset so Camera Face Scan is active across all devices unless disabled via /face off
      if (val === null) return true;
      return val === 'true' || val === '1';
    } catch {
      return false;
    }
  }

  async setFaceRequiredOnLogin(required: boolean): Promise<void> {
    await botSettingRepository.setSetting(
      'DASHBOARD_FACE_REQUIRED',
      required ? 'true' : 'false',
      'Require Face Scan / Passkey verification on Web Dashboard login'
    );
  }

  async listPasskeys() {
    return prisma.dashboardPasskey.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        credentialId: true,
        deviceName: true,
        algorithm: true,
        createdAt: true,
        lastUsedAt: true,
      },
    });
  }

  async hasPasskeys(): Promise<boolean> {
    try {
      const count = await prisma.dashboardPasskey.count();
      return count > 0;
    } catch {
      return false;
    }
  }

  async deletePasskey(id: string) {
    return prisma.dashboardPasskey.delete({ where: { id } });
  }

  private issueChallenge(rpId: string, purpose: 'register' | 'login'): string {
    // Prune expired challenges
    const now = Date.now();
    for (const [k, v] of this.challenges.entries()) {
      if (now > v.expiresAt) this.challenges.delete(k);
    }
    const challenge = crypto.randomBytes(32).toString('base64url');
    this.challenges.set(challenge, {
      challenge,
      rpId,
      purpose,
      expiresAt: now + CHALLENGE_TTL_MS,
    });
    return challenge;
  }

  private consumeChallenge(challenge: string, expectedPurpose: 'register' | 'login'): ChallengeEntry | null {
    const entry = this.challenges.get(challenge);
    if (!entry) return null;
    this.challenges.delete(challenge);
    if (Date.now() > entry.expiresAt || entry.purpose !== expectedPurpose) {
      return null;
    }
    return entry;
  }

  async generateRegistrationOptions(rpId: string) {
    const existing = await prisma.dashboardPasskey.findMany({ select: { credentialId: true } });
    const challenge = this.issueChallenge(rpId, 'register');

    return {
      challenge,
      rp: {
        name: 'SOCHEAT Assistant Security Portal',
        id: rpId,
      },
      user: {
        id: Buffer.from('socheat-admin-owner').toString('base64url'),
        name: 'SOCHEAT',
        displayName: 'SOCHEAT (Admin Owner)',
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 }, // ES256 (ECDSA P-256)
        { type: 'public-key', alg: -257 }, // RS256 (RSA PKCS#1 v1.5)
      ],
      timeout: 60000,
      attestation: 'none',
      excludeCredentials: existing.map(c => ({
        type: 'public-key',
        id: c.credentialId,
      })),
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'preferred',
      },
    };
  }

  async verifyAndSaveRegistration(params: {
    credentialId: string;
    publicKeyDerBase64: string;
    algorithm: number;
    clientDataJSON: string;
    deviceName?: string;
  }) {
    const clientJsonRaw = Buffer.from(params.clientDataJSON, 'base64url').toString('utf8');
    const clientData = JSON.parse(clientJsonRaw) as { type?: string; challenge?: string; origin?: string };

    if (clientData.type !== 'webauthn.create' || !clientData.challenge) {
      throw new Error('Invalid WebAuthn registration clientData type');
    }

    const challengeEntry = this.consumeChallenge(clientData.challenge, 'register');
    if (!challengeEntry) {
      throw new Error('Registration challenge expired or invalid');
    }

    if (clientData.origin) {
      const originHost = new URL(clientData.origin).hostname.toLowerCase();
      if (originHost !== challengeEntry.rpId) {
        throw new Error('Origin mismatch during passkey registration');
      }
    }

    const spkiBuf = Buffer.from(params.publicKeyDerBase64, 'base64url');
    const keyObj = crypto.createPublicKey({ key: spkiBuf, format: 'der', type: 'spki' });
    const publicKeyPem = keyObj.export({ format: 'pem', type: 'spki' }).toString();

    return prisma.dashboardPasskey.upsert({
      where: { credentialId: params.credentialId },
      update: {
        publicKeyPem,
        algorithm: Number(params.algorithm) || -7,
        deviceName: params.deviceName?.slice(0, 80) || 'Face ID / Biometric Device',
      },
      create: {
        credentialId: params.credentialId,
        publicKeyPem,
        algorithm: Number(params.algorithm) || -7,
        deviceName: params.deviceName?.slice(0, 80) || 'Face ID / Biometric Device',
      },
    });
  }

  async generateAuthenticationOptions(rpId: string) {
    const passkeys = await prisma.dashboardPasskey.findMany({ select: { credentialId: true } });
    if (passkeys.length === 0) {
      throw new Error('No registered Face ID / Passkey devices found');
    }

    const challenge = this.issueChallenge(rpId, 'login');
    return {
      challenge,
      rpId,
      timeout: 60000,
      userVerification: 'required',
      allowCredentials: passkeys.map(p => ({
        type: 'public-key',
        id: p.credentialId,
      })),
    };
  }

  async verifyAuthentication(params: {
    credentialId: string;
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    rpId: string;
  }): Promise<{ verified: boolean; deviceName: string }> {
    const passkey = await prisma.dashboardPasskey.findUnique({
      where: { credentialId: params.credentialId },
    });
    if (!passkey) {
      throw new Error('Unrecognized Face ID / Passkey device');
    }

    const clientDataBuf = Buffer.from(params.clientDataJSON, 'base64url');
    const clientData = JSON.parse(clientDataBuf.toString('utf8')) as {
      type?: string;
      challenge?: string;
      origin?: string;
    };

    if (clientData.type !== 'webauthn.get' || !clientData.challenge) {
      throw new Error('Invalid WebAuthn assertion type');
    }

    const challengeEntry = this.consumeChallenge(clientData.challenge, 'login');
    if (!challengeEntry) {
      throw new Error('Authentication challenge expired or invalid');
    }

    if (!clientData.origin || new URL(clientData.origin).hostname.toLowerCase() !== params.rpId) {
      throw new Error('Origin mismatch during Face Scan verification');
    }

    const authDataBuf = Buffer.from(params.authenticatorData, 'base64url');
    if (authDataBuf.length < 37) {
      throw new Error('Malformed authenticatorData');
    }

    // Verify rpIdHash (bytes 0..32)
    const expectedRpIdHash = crypto.createHash('sha256').update(params.rpId).digest();
    const actualRpIdHash = authDataBuf.subarray(0, 32);
    if (!crypto.timingSafeEqual(expectedRpIdHash, actualRpIdHash)) {
      throw new Error('RP ID hash mismatch');
    }

    // Verify flags: bit 0 = User Present (0x01), bit 2 = User Verified / Biometric (0x04)
    const flags = authDataBuf[32]!;
    const isUserPresent = (flags & 0x01) !== 0;
    const isUserVerified = (flags & 0x04) !== 0;
    if (!isUserPresent || !isUserVerified) {
      throw new Error('Biometric face verification (UV flag) was not completed');
    }

    // Verify signature over authenticatorData || sha256(clientDataJSON)
    const clientDataHash = crypto.createHash('sha256').update(clientDataBuf).digest();
    const signedData = Buffer.concat([authDataBuf, clientDataHash]);
    const signatureBuf = Buffer.from(params.signature, 'base64url');
    const publicKey = crypto.createPublicKey(passkey.publicKeyPem);

    const isSignatureValid = crypto.verify('sha256', signedData, publicKey, signatureBuf);
    if (!isSignatureValid) {
      throw new Error('Invalid Face ID / Passkey cryptographic signature');
    }

    const newCounter = authDataBuf.readUInt32BE(33);
    await prisma.dashboardPasskey
      .update({
        where: { id: passkey.id },
        data: {
          counter: Math.max(passkey.counter, newCounter),
          lastUsedAt: new Date(),
        },
      })
      .catch(() => {});

    return {
      verified: true,
      deviceName: passkey.deviceName || 'Face ID / Biometric Device',
    };
  }
}

export const webauthnService = new WebAuthnService();
