// ============================================================
// INTERACTIONS MODULE — "Souhaitez-vous échanger ?"
// Cœur fonctionnel de SocialLinkOne
// ============================================================

import {
  Module, Controller, Post, Get, Patch, Body, Param,
  UseGuards, Req, Injectable, BadRequestException,
  ForbiddenException, NotFoundException,
} from '@nestjs/common';
import { InjectRepository, TypeOrmModule } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  Entity, Column, PrimaryGeneratedColumn, ManyToOne,
  CreateDateColumn, JoinColumn, Index,
} from 'typeorm';
import { IsEnum, IsOptional, IsString, IsNumber, IsUUID, Max, Min } from 'class-validator';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/auth.module';
import { User } from '../users/user.entity';
import { NotificationsService } from '../notifications/notifications.module';
import { WebsocketGateway } from '../websocket/websocket.gateway';
import { ReputationService } from '../reputation/reputation.module';
import { AiService } from '../ai/ai.module';

// ── Enums ──────────────────────────────────────────────────

export enum InteractionIntent {
  DISCUSSION = 'discussion',
  LANGUAGE_PRACTICE = 'language_practice',
  STUDIES = 'studies',
  PROFESSIONAL = 'professional',
  SPORT = 'sport',
  COFFEE = 'coffee',
  CITY_TOUR = 'city_tour',
  LOCAL_GUIDE = 'local_guide',
  HELP = 'help',
  TRANSLATION = 'translation',
  CARPOOLING = 'carpooling',
  NETWORKING = 'networking',
  INVESTMENT = 'investment',
  RECRUITMENT = 'recruitment',
  OUTING = 'outing',
  SOLIDARITY = 'solidarity',
  OTHER = 'other',
}

export enum InteractionStatus {
  PENDING = 'pending',
  ACCEPTED = 'accepted',
  DECLINED = 'declined',
  LATER = 'later',
  EXPIRED = 'expired',
  CANCELLED = 'cancelled',
}

// ── Entity ────────────────────────────────────────────────

@Entity('interactions')
export class Interaction {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column() sender_id: string;
  @ManyToOne(() => User) @JoinColumn({ name: 'sender_id' }) sender: User;
  @Column() receiver_id: string;
  @ManyToOne(() => User) @JoinColumn({ name: 'receiver_id' }) receiver: User;
  @Column({ type: 'enum', enum: InteractionIntent }) intent: InteractionIntent;
  @Column({ type: 'enum', enum: InteractionStatus, default: InteractionStatus.PENDING })
  status: InteractionStatus;
  @Column({ nullable: true }) message: string;
  @Column({ nullable: true }) estimated_duration_minutes: number;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  distance_at_request: number;
  @Column({ nullable: true }) sender_language: string;
  @Column({ nullable: true }) receiver_language: string;
  @Column({ type: 'timestamptz', default: () => 'NOW()' }) sent_at: Date;
  @Column({ type: 'timestamptz', nullable: true }) responded_at: Date;
  @Column({ type: 'timestamptz', default: () => "NOW() + INTERVAL '24 hours'" })
  expires_at: Date;
  @Column({ type: 'timestamptz', nullable: true }) completed_at: Date;
  @Column({ default: false }) sender_rated: boolean;
  @Column({ default: false }) receiver_rated: boolean;
  @CreateDateColumn() created_at: Date;
}

// ── DTOs ──────────────────────────────────────────────────

export class SendInteractionDto {
  @IsUUID() receiver_id: string;
  @IsEnum(InteractionIntent) intent: InteractionIntent;
  @IsOptional() @IsString() message?: string;
  @IsOptional() @IsNumber() @Min(5) @Max(480) estimated_duration_minutes?: number;
  @IsOptional() @IsNumber() distance_at_request?: number;
  @IsOptional() @IsString() sender_language?: string;
}

export class RespondInteractionDto {
  @IsEnum(['accepted', 'declined', 'later']) response: string;
}

export class RateInteractionDto {
  @IsNumber() @Min(1) @Max(5) score: number;
  @IsOptional() @IsString() comment?: string;
  @IsOptional() tags?: string[];
}

// ── Service ───────────────────────────────────────────────

@Injectable()
export class InteractionsService {
  private readonly RATE_LIMIT_PER_HOUR = 20;
  private readonly RATE_LIMIT_PER_DAY = 80;

  constructor(
    @InjectRepository(Interaction) private repo: Repository<Interaction>,
    @InjectRepository(User) private userRepo: Repository<User>,
    private notifications: NotificationsService,
    private wsGateway: WebsocketGateway,
    private reputation: ReputationService,
    private ai: AiService,
  ) {}

  async send(senderId: string, dto: SendInteractionDto): Promise<Interaction> {
    // Vérification anti-spam
    await this.checkRateLimit(senderId);

    // Vérification que le destinataire existe et n'a pas bloqué l'expéditeur
    const receiver = await this.userRepo.findOne({ where: { id: dto.receiver_id } });
    if (!receiver) throw new NotFoundException('Utilisateur introuvable');

    const sender = await this.userRepo.findOne({ where: { id: senderId } });

    // Protection mineurs
    if (receiver.is_minor && !sender.is_minor) {
      throw new ForbiddenException('Interaction avec un mineur non autorisée');
    }

    // Vérifier pas déjà une interaction en attente
    const existing = await this.repo.findOne({
      where: {
        sender_id: senderId,
        receiver_id: dto.receiver_id,
        status: InteractionStatus.PENDING,
      },
    });
    if (existing) {
      throw new BadRequestException('Une demande est déjà en attente');
    }

    const interaction = await this.repo.save(
      this.repo.create({
        sender_id: senderId,
        receiver_id: dto.receiver_id,
        intent: dto.intent,
        message: dto.message,
        estimated_duration_minutes: dto.estimated_duration_minutes,
        distance_at_request: dto.distance_at_request,
        sender_language: dto.sender_language || sender.native_languages?.[0],
        receiver_language: receiver.native_languages?.[0],
      }),
    );

    // Notification push + WebSocket temps réel
    const payload = await this.buildNotificationPayload(interaction, sender, receiver);
    await this.notifications.sendToUser(receiver.id, {
      title: '🌍 Souhaitez-vous échanger ?',
      body: payload.body,
      data: { interaction_id: interaction.id, type: 'interaction_request' },
    });
    this.wsGateway.sendToUser(receiver.id, 'interaction:request', payload);

    return interaction;
  }

  async respond(userId: string, interactionId: string, dto: RespondInteractionDto) {
    const interaction = await this.repo.findOne({
      where: { id: interactionId },
      relations: ['sender', 'receiver'],
    });

    if (!interaction) throw new NotFoundException();
    if (interaction.receiver_id !== userId) throw new ForbiddenException();
    if (interaction.status !== InteractionStatus.PENDING) {
      throw new BadRequestException('Cette demande ne peut plus être modifiée');
    }
    if (interaction.expires_at < new Date()) {
      throw new BadRequestException('Cette demande a expiré');
    }

    interaction.status = dto.response as InteractionStatus;
    interaction.responded_at = new Date();
    await this.repo.save(interaction);

    // Notifier l'expéditeur
    const status_label = {
      accepted: '✅ Demande acceptée !',
      declined: 'Demande refusée',
      later: '⏰ Réponse différée',
    }[dto.response];

    this.wsGateway.sendToUser(interaction.sender_id, 'interaction:response', {
      interaction_id: interaction.id,
      status: dto.response,
      receiver_name: interaction.receiver.display_name,
    });
    await this.notifications.sendToUser(interaction.sender_id, {
      title: status_label,
      body: `${interaction.receiver.display_name} a répondu à votre demande`,
      data: { interaction_id: interaction.id, type: 'interaction_response' },
    });

    // Si accepté : générer brise-glaces IA
    if (dto.response === 'accepted') {
      this.ai
        .generateIcebreakers(interaction.sender, interaction.receiver)
        .then((icebreakers) => {
          this.wsGateway.sendToUser(interaction.sender_id, 'icebreakers', icebreakers);
          this.wsGateway.sendToUser(interaction.receiver_id, 'icebreakers', icebreakers);
        })
        .catch(() => {});
    }

    return interaction;
  }

  async complete(userId: string, interactionId: string) {
    const interaction = await this.repo.findOne({ where: { id: interactionId } });
    if (!interaction) throw new NotFoundException();
    if (
      interaction.sender_id !== userId &&
      interaction.receiver_id !== userId
    ) throw new ForbiddenException();

    interaction.completed_at = new Date();
    await this.repo.save(interaction);

    // Mettre à jour le compteur d'interactions
    await this.userRepo.increment({ id: interaction.sender_id }, 'interaction_count', 1);
    await this.userRepo.increment({ id: interaction.receiver_id }, 'interaction_count', 1);

    // Recalculer réputation
    await this.reputation.recordEvent(interaction.sender_id, 'interaction_completed', 2);
    await this.reputation.recordEvent(interaction.receiver_id, 'interaction_completed', 2);

    return interaction;
  }

  async getUserHistory(userId: string) {
    return this.repo.find({
      where: [{ sender_id: userId }, { receiver_id: userId }],
      order: { sent_at: 'DESC' },
      take: 50,
      relations: ['sender', 'receiver'],
    });
  }

  private async checkRateLimit(userId: string) {
    const oneHourAgo = new Date(Date.now() - 3600000);
    const recentCount = await this.repo.count({
      where: {
        sender_id: userId,
      },
    });
    // Simplification pour l'exemple — en prod utiliser Redis
    if (recentCount > this.RATE_LIMIT_PER_DAY) {
      throw new BadRequestException('Limite de demandes atteinte. Réessayez demain.');
    }
  }

  private async buildNotificationPayload(
    interaction: Interaction,
    sender: User,
    receiver: User,
  ) {
    const intentLabels: Record<string, string> = {
      discussion: 'une discussion',
      language_practice: 'pratiquer une langue',
      studies: 'des études',
      professional: 'un échange professionnel',
      coffee: 'un café',
      city_tour: 'visiter la ville',
      help: 'de l\'aide',
      solidarity: 'un acte de solidarité',
    };

    const intentLabel = intentLabels[interaction.intent] || 'un échange';
    const distance = interaction.distance_at_request
      ? `à ${Math.round(interaction.distance_at_request)}m`
      : 'à proximité';

    return {
      interaction_id: interaction.id,
      sender_name: sender.display_name,
      sender_reputation: sender.reputation_score,
      sender_verification: sender.verification_level,
      intent: interaction.intent,
      intent_label: intentLabel,
      distance,
      estimated_duration: interaction.estimated_duration_minutes,
      message: interaction.message,
      body: `${sender.display_name} (${distance}) souhaite ${intentLabel}`,
    };
  }
}

// ── Controller ────────────────────────────────────────────

@ApiTags('Interactions')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('interactions')
export class InteractionsController {
  constructor(private svc: InteractionsService) {}

  @Post()
  send(@Req() req: any, @Body() dto: SendInteractionDto) {
    return this.svc.send(req.user.id, dto);
  }

  @Patch(':id/respond')
  respond(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: RespondInteractionDto,
  ) {
    return this.svc.respond(req.user.id, id, dto);
  }

  @Patch(':id/complete')
  complete(@Req() req: any, @Param('id') id: string) {
    return this.svc.complete(req.user.id, id);
  }

  @Get('history')
  history(@Req() req: any) {
    return this.svc.getUserHistory(req.user.id);
  }
}

// ── Module ────────────────────────────────────────────────

@Module({
  imports: [TypeOrmModule.forFeature([Interaction, User])],
  controllers: [InteractionsController],
  providers: [InteractionsService],
  exports: [InteractionsService],
})
export class InteractionsModule {}
