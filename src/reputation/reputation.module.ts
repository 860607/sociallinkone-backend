// ============================================================
// RÉPUTATION MODULE — Système de confiance SocialLinkOne
// ============================================================

import {
  Module, Injectable, Controller, Get,
  UseGuards, Req, Param,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { JwtAuthGuard } from '../auth/auth.module';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';

type ReputationAction =
  | 'interaction_completed'
  | 'rating_received'
  | 'verified_selfie'
  | 'verified_video'
  | 'report_filed'
  | 'report_received'
  | 'account_flagged';

const REPUTATION_DELTAS: Record<ReputationAction, number> = {
  interaction_completed: 2,
  rating_received: 0, // calculé dynamiquement
  verified_selfie: 8,
  verified_video: 12,
  report_filed: 0,
  report_received: -5,
  account_flagged: -15,
};

@Injectable()
export class ReputationService {
  constructor(@InjectDataSource() private db: DataSource) {}

  async recordEvent(
    userId: string,
    action: ReputationAction,
    customDelta?: number,
  ) {
    const delta = customDelta ?? REPUTATION_DELTAS[action];

    await this.db.query(
      `INSERT INTO reputation_events (user_id, action, delta, created_at)
       VALUES ($1, $2, $3, NOW())`,
      [userId, action, delta],
    );

    // Recalculer le score
    const result = await this.db.query(
      `SELECT recalculate_reputation($1) AS score`,
      [userId],
    );

    const newScore = result[0]?.score || 50;
    await this.db.query(
      `UPDATE users SET reputation_score = $1 WHERE id = $2`,
      [newScore, userId],
    );

    return newScore;
  }

  async getReputationHistory(userId: string) {
    return this.db.query(
      `SELECT action, delta, reason, created_at
       FROM reputation_events
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [userId],
    );
  }

  async getLeaderboard(country?: string, limit = 20) {
    return this.db.query(
      `SELECT id, display_name, reputation_score, verification_level,
              interaction_count, rating_avg, country_code
       FROM users
       WHERE deleted_at IS NULL
         AND status != 'invisible'
         ${country ? "AND country_code = $2" : ""}
       ORDER BY reputation_score DESC
       LIMIT $1`,
      country ? [limit, country] : [limit],
    );
  }

  getVerificationLabel(level: string): string {
    const labels: Record<string, string> = {
      none: 'Non vérifié',
      email: 'Email vérifié',
      phone: 'Téléphone vérifié',
      selfie: 'Selfie vérifié',
      video: 'Vidéo vérifiée',
      id: 'Identité vérifiée',
    };
    return labels[level] || 'Non vérifié';
  }

  getTrustColor(score: number): string {
    if (score >= 80) return '#22c55e'; // vert
    if (score >= 60) return '#3b82f6'; // bleu
    if (score >= 40) return '#f59e0b'; // orange
    return '#ef4444'; // rouge
  }
}

@ApiTags('Reputation')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('reputation')
export class ReputationController {
  constructor(private svc: ReputationService) {}

  @Get('me')
  myReputation(@Req() req: any) {
    return this.svc.getReputationHistory(req.user.id);
  }

  @Get('leaderboard')
  leaderboard() {
    return this.svc.getLeaderboard();
  }

  @Get('user/:id')
  userReputation(@Param('id') id: string) {
    return this.svc.getReputationHistory(id);
  }
}

@Module({
  controllers: [ReputationController],
  providers: [ReputationService],
  exports: [ReputationService],
})
export class ReputationModule {}
