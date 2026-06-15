// ============================================================
// AUTH MODULE — SocialLinkOne
// JWT + Refresh Tokens + Argon2
// ============================================================

import {
  Module, Controller, Post, Body, UseGuards,
  Get, Req, HttpCode, HttpStatus, UnauthorizedException,
  Injectable, BadRequestException,
} from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { InjectRepository, TypeOrmModule } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Strategy as JwtStrategy, ExtractJwt } from 'passport-jwt';
import { PassportStrategy } from '@nestjs/passport';
import { IsEmail, IsString, MinLength, IsOptional, Matches } from 'class-validator';
import { ApiProperty, ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import * as argon2 from 'argon2';
import { User } from '../users/user.entity';
import { RefreshToken } from './refresh-token.entity';
import { AuthGuard } from '@nestjs/passport';
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';

// ── DTOs ──────────────────────────────────────────────────

export class RegisterDto {
  @ApiProperty() @IsEmail() email: string;
  @ApiProperty() @IsString() @MinLength(2) display_name: string;
  @ApiProperty() @IsString() @MinLength(8) password: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() phone?: string;
  @ApiProperty({ required: false }) @IsOptional() native_languages?: string[];
}

export class LoginDto {
  @ApiProperty() @IsEmail() email: string;
  @ApiProperty() @IsString() password: string;
}

export class RefreshDto {
  @ApiProperty() @IsString() refresh_token: string;
}

// ── Entity: RefreshToken ──────────────────────────────────

import {
  Entity, Column, PrimaryGeneratedColumn, ManyToOne,
  CreateDateColumn, JoinColumn,
} from 'typeorm';

@Entity('refresh_tokens')
export class RefreshToken {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column() user_id: string;
  @ManyToOne(() => User) @JoinColumn({ name: 'user_id' }) user: User;
  @Column({ unique: true }) token_hash: string;
  @Column({ type: 'jsonb', nullable: true }) device_info: object;
  @Column({ type: 'inet', nullable: true }) ip_address: string;
  @Column({ type: 'timestamptz' }) expires_at: Date;
  @Column({ type: 'timestamptz', nullable: true }) revoked_at: Date;
  @CreateDateColumn() created_at: Date;
}

// ── JWT Strategy ──────────────────────────────────────────

@Injectable()
export class JwtAuthStrategy extends PassportStrategy(JwtStrategy) {
  constructor(private cfg: ConfigService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: cfg.get('JWT_SECRET', 'changeme_in_production'),
    });
  }

  async validate(payload: { sub: string; email: string }) {
    return { id: payload.sub, email: payload.email };
  }
}

export const JwtAuthGuard = AuthGuard('jwt');

// ── Service ───────────────────────────────────────────────

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(User) private userRepo: Repository<User>,
    @InjectRepository(RefreshToken) private tokenRepo: Repository<RefreshToken>,
    private jwt: JwtService,
    private cfg: ConfigService,
  ) {}

  async register(dto: RegisterDto, ip?: string) {
    const existing = await this.userRepo.findOne({ where: { email: dto.email } });
    if (existing) throw new BadRequestException('Email déjà utilisé');

    const hash = await argon2.hash(dto.password);
    const user = this.userRepo.create({
      email: dto.email,
      display_name: dto.display_name,
      password_hash: hash,
      phone: dto.phone,
      native_languages: dto.native_languages || [],
      spoken_languages: dto.native_languages || [],
    });
    await this.userRepo.save(user);

    return this.issueTokens(user, ip);
  }

  async login(dto: LoginDto, ip?: string) {
    const user = await this.userRepo.findOne({ where: { email: dto.email } });
    if (!user) throw new UnauthorizedException('Identifiants invalides');

    const valid = await argon2.verify(user.password_hash, dto.password);
    if (!valid) throw new UnauthorizedException('Identifiants invalides');

    return this.issueTokens(user, ip);
  }

  async refresh(dto: RefreshDto, ip?: string) {
    const tokenHash = createHash('sha256').update(dto.refresh_token).digest('hex');
    const stored = await this.tokenRepo.findOne({
      where: { token_hash: tokenHash },
      relations: ['user'],
    });

    if (!stored || stored.revoked_at || stored.expires_at < new Date()) {
      throw new UnauthorizedException('Refresh token invalide ou expiré');
    }

    // Rotation: révoquer l'ancien
    stored.revoked_at = new Date();
    await this.tokenRepo.save(stored);

    return this.issueTokens(stored.user, ip);
  }

  async logout(userId: string) {
    await this.tokenRepo.update(
      { user_id: userId, revoked_at: null as any },
      { revoked_at: new Date() },
    );
    return { message: 'Déconnecté' };
  }

  private async issueTokens(user: User, ip?: string) {
    const accessToken = this.jwt.sign(
      { sub: user.id, email: user.email },
      { expiresIn: '15m' },
    );

    const rawRefresh = uuidv4();
    const tokenHash = createHash('sha256').update(rawRefresh).digest('hex');
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 jours

    await this.tokenRepo.save(
      this.tokenRepo.create({
        user_id: user.id,
        token_hash: tokenHash,
        ip_address: ip,
        expires_at: expiresAt,
      }),
    );

    return {
      access_token: accessToken,
      refresh_token: rawRefresh,
      expires_in: 900,
      user: {
        id: user.id,
        email: user.email,
        display_name: user.display_name,
        avatar_url: user.avatar_url,
        verification_level: user.verification_level,
        reputation_score: user.reputation_score,
      },
    };
  }
}

// ── Controller ────────────────────────────────────────────

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(private auth: AuthService) {}

  @Post('register')
  register(@Body() dto: RegisterDto, @Req() req: any) {
    return this.auth.register(dto, req.ip);
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() dto: LoginDto, @Req() req: any) {
    return this.auth.login(dto, req.ip);
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  refresh(@Body() dto: RefreshDto, @Req() req: any) {
    return this.auth.refresh(dto, req.ip);
  }

  @Post('logout')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  logout(@Req() req: any) {
    return this.auth.logout(req.user.id);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  me(@Req() req: any) {
    return req.user;
  }
}

// ── Module ────────────────────────────────────────────────

@Module({
  imports: [
    PassportModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => ({
        secret: cfg.get('JWT_SECRET', 'changeme_in_production'),
        signOptions: { expiresIn: '15m' },
      }),
    }),
    TypeOrmModule.forFeature([User, RefreshToken]),
  ],
  providers: [AuthService, JwtAuthStrategy],
  controllers: [AuthController],
  exports: [AuthService, JwtModule],
})
export class AuthModule {}
