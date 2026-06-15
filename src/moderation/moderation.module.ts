import {
  Module, Controller, Post, Body, Injectable,
  HttpException, HttpStatus, Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import Anthropic from '@anthropic-ai/sdk';

// ─── Moderation Service ───────────────────────────────────────────────────────
@Injectable()
export class ModerationService {
  private readonly logger = new Logger(ModerationService.name);
  private readonly anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  // Rate limiting: userId → { count, windowStart }
  private readonly requestWindows = new Map<string, { count: number; windowStart: number }>();

  // ── Anti-spam check ──────────────────────────────────────────────────────────
  checkRateLimit(userId: string, maxRequests = 10, windowMs = 3_600_000): void {
    const now = Date.now();
    const window = this.requestWindows.get(userId);

    if (!window || now - window.windowStart > windowMs) {
      this.requestWindows.set(userId, { count: 1, windowStart: now });
      return;
    }

    if (window.count >= maxRequests) {
      throw new HttpException(
        `Limite atteinte : ${maxRequests} demandes par heure`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    window.count++;
  }

  // ── AI content moderation ───────────────────────────────────────────────────
  async moderateContent(content: string): Promise<{
    safe: boolean;
    reason?: string;
    severity: 'none' | 'low' | 'medium' | 'high';
  }> {
    try {
      const response = await this.anthropic.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 200,
        system: `Tu es un système de modération de contenu pour une application sociale.
Analyse le texte suivant et réponds UNIQUEMENT en JSON avec:
{
  "safe": true/false,
  "reason": "raison si non sûr",
  "severity": "none|low|medium|high"
}

Marque comme non sûr: harcèlement, menaces, contenu sexuel explicite, spam, discrimination.`,
        messages: [{ role: 'user', content: `Texte à modérer: "${content}"` }],
      });

      const text = response.content[0].type === 'text' ? response.content[0].text : '{}';
      const clean = text.replace(/```json|```/g, '').trim();
      return JSON.parse(clean);
    } catch (err) {
      this.logger.error('Moderation AI error', err);
      return { safe: true, severity: 'none' }; // fail open for non-critical
    }
  }

  // ── Minor protection ─────────────────────────────────────────────────────────
  checkMinorProtection(senderAge: number, receiverAge: number, intention: string): void {
    const sensitiveIntentions = ['coffee', 'outing', 'solidarity'];
    if (
      (senderAge < 18 || receiverAge < 18) &&
      sensitiveIntentions.includes(intention)
    ) {
      throw new HttpException(
        'Cette interaction n\'est pas autorisée avec des mineurs',
        HttpStatus.FORBIDDEN,
      );
    }
  }

  // ── Harassment detection ─────────────────────────────────────────────────────
  async detectHarassmentPattern(userId: string, dataSource: DataSource): Promise<{
    score: number;
    flagged: boolean;
  }> {
    const result = await dataSource.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'declined') AS declined_count,
        COUNT(*) FILTER (WHERE status = 'pending' AND created_at > NOW() - INTERVAL '1 hour') AS recent_count,
        COUNT(DISTINCT receiver_id) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours') AS unique_targets
      FROM interactions
      WHERE sender_id = $1 AND created_at > NOW() - INTERVAL '7 days'
    `, [userId]);

    const { declined_count, recent_count, unique_targets } = result[0];
    const score = (declined_count * 2) + (recent_count * 1.5) + (unique_targets * 0.5);
    return { score, flagged: score > 15 };
  }

  // ── Report processing ────────────────────────────────────────────────────────
  async processReport(
    reporterId: string,
    reportedId: string,
    reason: string,
    details: string,
    dataSource: DataSource,
  ): Promise<void> {
    await dataSource.query(
      `INSERT INTO reports (reporter_id, reported_id, reason, details, status)
       VALUES ($1, $2, $3, $4, 'pending')`,
      [reporterId, reportedId, reason, details],
    );

    // Count recent reports against this user
    const [{ count }] = await dataSource.query(
      `SELECT COUNT(*) FROM reports WHERE reported_id = $1 AND created_at > NOW() - INTERVAL '30 days'`,
      [reportedId],
    );

    // Auto-suspend after 5 reports in 30 days
    if (parseInt(count) >= 5) {
      await dataSource.query(
        `UPDATE users SET is_suspended = true WHERE id = $1`,
        [reportedId],
      );
      this.logger.warn(`User ${reportedId} auto-suspended after ${count} reports`);
    }
  }
}

// ─── Controller ──────────────────────────────────────────────────────────────
@Controller('moderation')
export class ModerationController {
  constructor(private readonly moderationService: ModerationService) {}

  @Post('check')
  async check(@Body() body: { content: string }) {
    return this.moderationService.moderateContent(body.content);
  }
}

// ─── Module ──────────────────────────────────────────────────────────────────
@Module({
  controllers: [ModerationController],
  providers: [ModerationService],
  exports: [ModerationService],
})
export class ModerationModule {}
