import {
  Module, Controller, Get, Put, Body, Param, UseGuards, Injectable,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { JwtAuthGuard } from '../auth/auth.module';

@Injectable()
export class ProfilesService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async getProfile(userId: string, viewerId?: string): Promise<any> {
    const [user] = await this.dataSource.query(
      `SELECT
         u.id, u.first_name, u.last_name, u.bio, u.languages, u.skills,
         u.interests, u.reputation_score, u.verification_level, u.is_verified,
         u.travel_mode, u.country, u.city,
         u.last_seen, u.is_available,
         COALESCE(AVG(r.rating), 0) AS avg_rating,
         COUNT(DISTINCT i.id) AS total_interactions
       FROM users u
       LEFT JOIN ratings r ON r.rated_id = u.id
       LEFT JOIN interactions i ON (i.sender_id = u.id OR i.receiver_id = u.id) AND i.status = 'accepted'
       WHERE u.id = $1 AND u.is_suspended = false
       GROUP BY u.id`,
      [userId],
    );

    if (!user) throw new Error('Profil introuvable');

    // Distance if viewer provided
    if (viewerId) {
      const [dist] = await this.dataSource.query(
        `SELECT ST_Distance(
           (SELECT location FROM users WHERE id = $1)::geography,
           (SELECT location FROM users WHERE id = $2)::geography
         ) AS distance`,
        [userId, viewerId],
      );
      user.distanceMeters = Math.round(dist?.distance || 0);
    }

    // Remove sensitive fields
    delete user.password_hash;
    delete user.refresh_token_hash;

    return user;
  }

  async updateProfile(userId: string, updates: {
    bio?: string;
    languages?: string[];
    skills?: string[];
    interests?: string[];
    travelMode?: string;
    isAvailable?: boolean;
  }): Promise<any> {
    const fields: string[] = [];
    const values: any[] = [];
    let idx = 1;

    if (updates.bio !== undefined) { fields.push(`bio = $${idx++}`); values.push(updates.bio); }
    if (updates.languages) { fields.push(`languages = $${idx++}`); values.push(JSON.stringify(updates.languages)); }
    if (updates.skills) { fields.push(`skills = $${idx++}`); values.push(JSON.stringify(updates.skills)); }
    if (updates.interests) { fields.push(`interests = $${idx++}`); values.push(JSON.stringify(updates.interests)); }
    if (updates.travelMode !== undefined) { fields.push(`travel_mode = $${idx++}`); values.push(updates.travelMode); }
    if (updates.isAvailable !== undefined) { fields.push(`is_available = $${idx++}`); values.push(updates.isAvailable); }

    if (!fields.length) return this.getProfile(userId);

    fields.push(`updated_at = NOW()`);
    values.push(userId);

    const [updated] = await this.dataSource.query(
      `UPDATE users SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
      values,
    );
    delete updated.password_hash;
    return updated;
  }

  async rateUser(raterId: string, ratedId: string, rating: number, comment?: string): Promise<void> {
    if (raterId === ratedId) throw new Error('Vous ne pouvez pas vous noter vous-même');
    if (rating < 1 || rating > 5) throw new Error('Note invalide');

    await this.dataSource.query(
      `INSERT INTO ratings (rater_id, rated_id, rating, comment)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (rater_id, rated_id) DO UPDATE SET rating = $3, comment = $4, updated_at = NOW()`,
      [raterId, ratedId, rating, comment],
    );

    // Recompute reputation
    await this.dataSource.query('SELECT recalculate_reputation($1)', [ratedId]);
  }

  async blockUser(blockerId: string, blockedId: string): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [blockerId, blockedId],
    );
  }

  async getPublicUsers(limit = 20, offset = 0): Promise<any[]> {
    return this.dataSource.query(
      `SELECT id, first_name, last_name, bio, languages, skills, reputation_score,
              verification_level, is_available, country
       FROM users
       WHERE is_suspended = false AND is_available = true
       ORDER BY reputation_score DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
  }

  async deleteAccount(userId: string): Promise<void> {
    // GDPR: anonymize instead of hard delete
    await this.dataSource.query(
      `UPDATE users SET
         email = CONCAT('deleted_', id, '@deleted.invalid'),
         first_name = 'Utilisateur',
         last_name = 'Supprimé',
         bio = NULL,
         phone = NULL,
         location = NULL,
         avatar_url = NULL,
         is_suspended = true,
         deleted_at = NOW()
       WHERE id = $1`,
      [userId],
    );
    // Delete messages
    await this.dataSource.query(
      `UPDATE messages SET content = '[Message supprimé]' WHERE sender_id = $1`,
      [userId],
    );
  }
}

@Controller('profiles')
@UseGuards(JwtAuthGuard)
export class ProfilesController {
  constructor(private readonly profilesService: ProfilesService) {}

  @Get(':userId')
  getProfile(@Param('userId') userId: string, @Body('viewerId') viewerId?: string) {
    return this.profilesService.getProfile(userId, viewerId);
  }

  @Put(':userId')
  updateProfile(@Param('userId') userId: string, @Body() updates: any) {
    return this.profilesService.updateProfile(userId, updates);
  }

  @Put(':userId/rate')
  rateUser(
    @Param('userId') userId: string,
    @Body() body: { raterId: string; rating: number; comment?: string },
  ) {
    return this.profilesService.rateUser(body.raterId, userId, body.rating, body.comment);
  }

  @Put(':userId/block')
  blockUser(@Param('userId') userId: string, @Body('blockerId') blockerId: string) {
    return this.profilesService.blockUser(blockerId, userId);
  }

  @Get()
  getPublicUsers() {
    return this.profilesService.getPublicUsers();
  }
}

@Module({
  controllers: [ProfilesController],
  providers: [ProfilesService],
  exports: [ProfilesService],
})
export class ProfilesModule {}
