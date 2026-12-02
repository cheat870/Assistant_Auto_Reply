import type { DomainRuleType } from '@prisma/client';
import { prisma } from '../prisma.js';

export class DomainRuleRepository {
  /**
   * Normalizes a domain/URL input down to lowercase hostname without protocol or www.
   */
  normalizeDomain(input: string): string {
    let clean = input.trim().toLowerCase();
    clean = clean.replace(/^https?:\/\//, '');
    clean = clean.split('/')[0] || clean;
    clean = clean.split(':')[0] || clean;
    clean = clean.replace(/^www\./, '');
    return clean;
  }

  async listRules() {
    return prisma.domainRule.findMany({
      orderBy: [{ ruleType: 'asc' }, { createdAt: 'desc' }],
    });
  }

  async upsertRule(domainInput: string, ruleType: DomainRuleType, note?: string) {
    const domain = this.normalizeDomain(domainInput);
    if (!domain) throw new Error('Domain cannot be empty');

    return prisma.domainRule.upsert({
      where: { domain },
      update: { ruleType, note: note?.trim() || null },
      create: { domain, ruleType, note: note?.trim() || null },
    });
  }

  async deleteRule(id: string) {
    return prisma.domainRule.delete({ where: { id } });
  }

  /**
   * Finds a matching BLACKLIST or WHITELIST rule for a hostname (supports exact & parent-domain match).
   */
  async findMatchingRule(hostname: string) {
    const cleanHost = hostname.toLowerCase().replace(/^www\./, '');
    const allRules = await prisma.domainRule.findMany();
    for (const rule of allRules) {
      if (cleanHost === rule.domain || cleanHost.endsWith(`.${rule.domain}`)) {
        return rule;
      }
    }
    return null;
  }
}

export const domainRuleRepository = new DomainRuleRepository();
