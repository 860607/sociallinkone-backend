// ============================================================
// GEO MODULE — Recherche géospatiale PostGIS
// "Qui peut m'aider maintenant ?"
// ============================================================

import {
  Module, Controller, Get, Post, Body, Query,
  UseGuards, Req, Injectable,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { IsNumber, IsOptional, IsString, IsArray, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/auth.module';

// ── DTOs ──────────────────────────────────────────────────

export class UpdateLocationDto {
  @IsNumber() lat: number;
  @IsNumber() lng: number;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() country_code?: string;
}

export class NearbyQueryDto {
  @IsNumber() @Type(() => Number) lat: number;
  @IsNumber() @Type(() => Number) lng: number;
  @IsOptional() @IsNumber() @Min(100) @Max(50000) @Type(() => Number)
  radius?: number = 5000;
  @IsOptional() @IsString() intent?: string;
  @IsOptional() @IsArray() languages?: string[];
  @IsOptional() @IsArray() skills?: string[];
  @IsOptional() @IsNumber() @Type(() => Number) limit?: number = 50;
}

// ── Service ───────────────────────────────────────────────

@Injectable()
export class GeoService {
  constructor(@InjectDataSource() private db: DataSource) {}

  async updateLocation(userId: string, dto: UpdateLocationDto) {
    await this.db.query(
      `UPDATE users SET
        location = ST_SetSRID(ST_MakePoint($1, $2), 4326),
        location_updated_at = NOW(),
        city = COALESCE($3, city),
        country_code = COALESCE($4, country_code),
        status = CASE WHEN status = 'offline' THEN 'active' ELSE status END
       WHERE id = $5`,
      [dto.lng, dto.lat, dto.city, dto.country_code, userId],
    );

    // Refresh cache matérialisé (async, non bloquant)
    this.refreshNearbyCache().catch(() => {});

    return { updated: true };
  }

  async findNearby(userId: string, q: NearbyQueryDto) {
    const rows = await this.db.query(
      `SELECT * FROM find_nearby_users($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        q.lat, q.lng,
        q.radius || 5000,
        q.limit || 50,
        userId,
        q.languages || null,
        q.skills || null,
        q.intent || null,
      ],
    );

    return rows.map((r: any) => this.sanitizeUser(r));
  }

  async findBestMatch(userId: string, need: string, lat: number, lng: number) {
    // Requête IA-guidée : trouver la meilleure correspondance
    const rows = await this.db.query(
      `SELECT
        u.id, u.display_name, u.reputation_score, u.verification_level,
        u.spoken_languages, u.skills, u.status,
        ROUND(ST_Distance(u.location::GEOGRAPHY,
          ST_SetSRID(ST_MakePoint($3, $2), 4326)::GEOGRAPHY)::DECIMAL, 0) AS distance_meters,
        (
          u.reputation_score * 0.5
          + CASE WHEN u.status = 'active' THEN 20 ELSE 5 END
          + CASE WHEN u.verification_level != 'none' THEN 10 ELSE 0 END
          - ROUND(ST_Distance(u.location::GEOGRAPHY,
              ST_SetSRID(ST_MakePoint($3, $2), 4326)::GEOGRAPHY) / 100, 0)
        ) AS match_score
       FROM users u
       WHERE u.deleted_at IS NULL
         AND u.status != 'invisible'
         AND u.location IS NOT NULL
         AND u.id != $1
         AND ST_DWithin(u.location::GEOGRAPHY,
             ST_SetSRID(ST_MakePoint($3, $2), 4326)::GEOGRAPHY, 10000)
         AND NOT EXISTS (
           SELECT 1 FROM blocks b
           WHERE (b.blocker_id = $1 AND b.blocked_id = u.id)
              OR (b.blocker_id = u.id AND b.blocked_id = $1)
         )
       ORDER BY match_score DESC
       LIMIT 10`,
      [userId, lat, lng],
    );

    return rows.map((r: any) => this.sanitizeUser(r));
  }

  private sanitizeUser(r: any) {
    return {
      id: r.user_id || r.id,
      display_name: r.display_name,
      distance_meters: r.distance_meters,
      reputation_score: r.reputation_score,
      verification_level: r.verification_level,
      spoken_languages: r.spoken_languages,
      skills: r.skills,
      status: r.status,
      travel_mode: r.travel_mode,
      match_score: r.match_score,
    };
  }

  private async refreshNearbyCache() {
    await this.db.query(
      `REFRESH MATERIALIZED VIEW CONCURRENTLY nearby_users_cache`,
    );
  }

  async getUsersInArea(lat: number, lng: number, radiusKm: number) {
    // Pour la carte mondiale
    const rows = await this.db.query(
      `SELECT
        u.id,
        CASE WHEN u.location_precision = 'exact'
             THEN ST_AsGeoJSON(u.location)::jsonb
             WHEN u.location_precision = 'approximate'
             THEN ST_AsGeoJSON(
               ST_SetSRID(
                 ST_MakePoint(
                   ROUND(ST_X(u.location)::NUMERIC, 2),
                   ROUND(ST_Y(u.location)::NUMERIC, 2)
                 ), 4326
               )
             )::jsonb
             ELSE NULL END AS location_json,
        u.status,
        u.verification_level,
        u.reputation_score,
        u.spoken_languages,
        u.travel_mode,
        ARRAY_LENGTH(u.skills, 1) AS skill_count
       FROM users u
       WHERE u.deleted_at IS NULL
         AND u.status != 'invisible'
         AND u.location IS NOT NULL
         AND ST_DWithin(
           u.location::GEOGRAPHY,
           ST_SetSRID(ST_MakePoint($2, $1), 4326)::GEOGRAPHY,
           $3
         )
       LIMIT 200`,
      [lat, lng, radiusKm * 1000],
    );

    return rows;
  }
}

// ── Controller ────────────────────────────────────────────

@ApiTags('Geo')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('geo')
export class GeoController {
  constructor(private geo: GeoService) {}

  @Post('location')
  updateLocation(@Req() req: any, @Body() dto: UpdateLocationDto) {
    return this.geo.updateLocation(req.user.id, dto);
  }

  @Get('nearby')
  findNearby(@Req() req: any, @Query() q: NearbyQueryDto) {
    return this.geo.findNearby(req.user.id, q);
  }

  @Get('best-match')
  findBestMatch(
    @Req() req: any,
    @Query('need') need: string,
    @Query('lat') lat: string,
    @Query('lng') lng: string,
  ) {
    return this.geo.findBestMatch(req.user.id, need, +lat, +lng);
  }

  @Get('map')
  getMapData(
    @Query('lat') lat: string,
    @Query('lng') lng: string,
    @Query('radius_km') radius: string,
  ) {
    return this.geo.getUsersInArea(+lat, +lng, +(radius || 10));
  }
}

// ── Module ────────────────────────────────────────────────

@Module({
  controllers: [GeoController],
  providers: [GeoService],
  exports: [GeoService],
})
export class GeoModule {}
