import fs from 'node:fs';
import path from 'node:path';
import { aiService } from './ai.service.js';
import { logger } from '../utils/logger.js';

export interface StoredFaceReference {
  filename: string;
  label: string;
  mimeType: string;
  sizeBytes: number;
  base64: string;
  buffer: Buffer;
}

export interface OwnerFaceVerificationResult {
  enrolledCount: number;
  checked: boolean;
  isMatch: boolean;
  confidence: number;
  livenessOk: boolean;
  matchedAngle?: string;
  reasonKhmer: string;
}

const ANGLE_LABELS: Record<string, string> = {
  face_01_front: 'មុខត្រង់ (Front)',
  face_02_right: 'មើលស្ដាំ (Right)',
  face_03_left: 'មើលឆ្វេង (Left)',
  face_04_up: 'ងើបឡើងលើ (Up)',
  face_05_down: 'ឱនចុះក្រោម (Down)',
  face_06_brows: 'លើកចិញ្ចើម (Brows)',
  face_07_smile: 'ញញឹម (Smile)',
  face_08_tilt_left: 'ផ្អៀងឆ្វេង (Tilt Left)',
  face_09_tilt_right: 'ផ្អៀងស្ដាំ (Tilt Right)',
};

export class OwnerFaceService {
  private cachedRefs: StoredFaceReference[] | null = null;

  private resolveAssetsDir(): string | null {
    const candidates = [
      path.resolve('dist/assets/owner-face'),
      path.resolve('src/assets/owner-face'),
    ];
    for (const dir of candidates) {
      if (fs.existsSync(dir)) return dir;
    }
    return null;
  }

  getEnrolledReferences(): StoredFaceReference[] {
    if (this.cachedRefs) return this.cachedRefs;
    const dir = this.resolveAssetsDir();
    if (!dir) {
      this.cachedRefs = [];
      return [];
    }

    try {
      const files = fs
        .readdirSync(dir)
        .filter(f => /\.(jpe?g|png|webp)$/i.test(f))
        .sort();

      const loaded: StoredFaceReference[] = [];
      for (const file of files) {
        const fullPath = path.join(dir, file);
        const buf = fs.readFileSync(fullPath);
        if (buf.length < 400) continue;
        const ext = path.extname(file).toLowerCase();
        const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        const stem = path.basename(file, ext);
        loaded.push({
          filename: file,
          label: ANGLE_LABELS[stem] || stem,
          mimeType,
          sizeBytes: buf.length,
          base64: buf.toString('base64'),
          buffer: buf,
        });
      }

      this.cachedRefs = loaded;
      logger.info({ count: loaded.length, dir }, 'Loaded enrolled owner face reference photos');
      return loaded;
    } catch (err) {
      logger.warn({ err }, 'Failed to load enrolled owner face photos');
      this.cachedRefs = [];
      return [];
    }
  }

  clearCache(): void {
    this.cachedRefs = null;
  }

  getEnrolledCount(): number {
    return this.getEnrolledReferences().length;
  }

  listMetadata(): Array<{ filename: string; label: string; sizeBytes: number }> {
    return this.getEnrolledReferences().map(r => ({
      filename: r.filename,
      label: r.label,
      sizeBytes: r.sizeBytes,
    }));
  }

  getReferencePhoto(filename: string): { buffer: Buffer; mimeType: string } | null {
    const safeName = path.basename(filename || '');
    const found = this.getEnrolledReferences().find(r => r.filename === safeName);
    if (!found) return null;
    return { buffer: found.buffer, mimeType: found.mimeType };
  }

  async verifyLiveFace(
    livePhotoBuffer: Buffer,
    mimeType: string = 'image/jpeg'
  ): Promise<OwnerFaceVerificationResult> {
    const refs = this.getEnrolledReferences();
    if (refs.length === 0) {
      return {
        enrolledCount: 0,
        checked: false,
        isMatch: true,
        confidence: 0,
        livenessOk: true,
        reasonKhmer: 'មិនទាន់មានរូបមុខគំរូ (រក្សាទុកសម្រាប់ Telegram Photo Alert)',
      };
    }

    if (!aiService.isAvailable()) {
      return {
        enrolledCount: refs.length,
        checked: false,
        isMatch: false,
        confidence: 0,
        livenessOk: true,
        reasonKhmer: 'Gemini AI មិនទាន់ភ្ជាប់ — សូមពិនិត្យរូបភាពតាម Telegram',
      };
    }

    const aiRes = await aiService.verifyFaceMatch(
      refs.map(r => ({ label: r.label, base64: r.base64, mimeType: r.mimeType })),
      livePhotoBuffer.toString('base64'),
      mimeType
    );

    if (!aiRes) {
      return {
        enrolledCount: refs.length,
        checked: false,
        isMatch: false,
        confidence: 0,
        livenessOk: true,
        reasonKhmer: 'AI ផ្ទៀងផ្ទាត់រវល់បណ្តោះអាសន្ន — សូមផ្ទៀងផ្ទាត់រូបភាពតាម Telegram',
      };
    }

    return {
      enrolledCount: refs.length,
      checked: true,
      isMatch: aiRes.isMatch,
      confidence: aiRes.confidence,
      livenessOk: aiRes.livenessOk,
      matchedAngle: aiRes.matchedAngle,
      reasonKhmer: aiRes.reasonKhmer,
    };
  }
}

export const ownerFaceService = new OwnerFaceService();
