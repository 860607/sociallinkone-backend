import {
  Module, Controller, Get, Post, Body, Param, UseGuards,
  Injectable, Logger, Query,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { JwtAuthGuard } from '../auth/auth.module';
import { WebsocketGateway } from '../websocket/websocket.gateway';
import { AiService } from '../ai/ai.module';

// ─── Entities ─────────────────────────────────────────────────────────────────
export interface Message {
  id: string;
  interactionId: string;
  senderId: string;
  content: string;
  contentType: 'text' | 'image' | 'icebreaker' | 'location';
  translatedContent?: Record<string, string>;
  readAt?: Date;
  createdAt: Date;
}

// ─── Service ──────────────────────────────────────────────────────────────────
@Injectable()
export class MessagesService {
  private readonly logger = new Logger(MessagesService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly wsGateway: WebsocketGateway,
    private readonly aiService: AiService,
  ) {}

  async sendMessage(
    senderId: string,
    interactionId: string,
    content: string,
    contentType: 'text' | 'image' = 'text',
    targetLanguage?: string,
  ): Promise<Message> {
    // Verify sender is part of this interaction
    const [interaction] = await this.dataSource.query(
      `SELECT * FROM interactions WHERE id = $1 AND (sender_id = $2 OR receiver_id = $2) AND status = 'accepted'`,
      [interactionId, senderId],
    );

    if (!interaction) {
      throw new Error('Interaction non trouvée ou non acceptée');
    }

    // Optional translation
    let translatedContent: Record<string, string> | undefined;
    if (targetLanguage && targetLanguage !== 'fr') {
      try {
        const translated = await this.aiService.translateMessage(content, 'fr', targetLanguage);
        translatedContent = { [targetLanguage]: translated };
      } catch {
        // Non-blocking
      }
    }

    const [message] = await this.dataSource.query(
      `INSERT INTO messages (interaction_id, sender_id, content, content_type, translated_content)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [interactionId, senderId, content, contentType, JSON.stringify(translatedContent || {})],
    );

    // Determine receiver
    const receiverId = interaction.sender_id === senderId
      ? interaction.receiver_id
      : interaction.sender_id;

    // Push via WebSocket
    this.wsGateway.sendToUser(receiverId, 'message:new', {
      message,
      interactionId,
    });

    return message;
  }

  async getMessages(
    userId: string,
    interactionId: string,
    page = 1,
    limit = 50,
  ): Promise<{ messages: Message[]; total: number }> {
    const offset = (page - 1) * limit;

    // Verify access
    const [interaction] = await this.dataSource.query(
      `SELECT id FROM interactions WHERE id = $1 AND (sender_id = $2 OR receiver_id = $2)`,
      [interactionId, userId],
    );
    if (!interaction) throw new Error('Accès refusé');

    const messages = await this.dataSource.query(
      `SELECT m.*, u.first_name, u.last_name
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.interaction_id = $1
       ORDER BY m.created_at DESC
       LIMIT $2 OFFSET $3`,
      [interactionId, limit, offset],
    );

    const [{ count }] = await this.dataSource.query(
      `SELECT COUNT(*) FROM messages WHERE interaction_id = $1`,
      [interactionId],
    );

    // Mark as read
    await this.dataSource.query(
      `UPDATE messages SET read_at = NOW()
       WHERE interaction_id = $1 AND sender_id != $2 AND read_at IS NULL`,
      [interactionId, userId],
    );

    return { messages: messages.reverse(), total: parseInt(count) };
  }

  async getConversations(userId: string): Promise<any[]> {
    return this.dataSource.query(
      `SELECT
         i.id AS "interactionId",
         CASE WHEN i.sender_id = $1 THEN u_r.id ELSE u_s.id END AS "userId",
         CASE WHEN i.sender_id = $1 THEN u_r.first_name ELSE u_s.first_name END AS "firstName",
         CASE WHEN i.sender_id = $1 THEN u_r.last_name ELSE u_s.last_name END AS "lastName",
         m.content AS "lastMessage",
         m.created_at AS "lastMessageTime",
         COUNT(m2.id) FILTER (WHERE m2.sender_id != $1 AND m2.read_at IS NULL) AS "unreadCount"
       FROM interactions i
       JOIN users u_s ON u_s.id = i.sender_id
       JOIN users u_r ON u_r.id = i.receiver_id
       LEFT JOIN LATERAL (
         SELECT content, created_at FROM messages
         WHERE interaction_id = i.id ORDER BY created_at DESC LIMIT 1
       ) m ON true
       LEFT JOIN messages m2 ON m2.interaction_id = i.id
       WHERE (i.sender_id = $1 OR i.receiver_id = $1) AND i.status = 'accepted'
       GROUP BY i.id, u_r.id, u_s.id, m.content, m.created_at
       ORDER BY m.created_at DESC NULLS LAST`,
      [userId],
    );
  }
}

// ─── Controller ───────────────────────────────────────────────────────────────
@Controller('messages')
@UseGuards(JwtAuthGuard)
export class MessagesController {
  constructor(private readonly messagesService: MessagesService) {}

  @Get('conversations')
  getConversations(@Body('userId') userId: string) {
    return this.messagesService.getConversations(userId);
  }

  @Get(':interactionId')
  getMessages(
    @Param('interactionId') interactionId: string,
    @Body('userId') userId: string,
    @Query('page') page = '1',
  ) {
    return this.messagesService.getMessages(userId, interactionId, parseInt(page));
  }

  @Post(':interactionId')
  sendMessage(
    @Param('interactionId') interactionId: string,
    @Body() body: { senderId: string; content: string; targetLanguage?: string },
  ) {
    return this.messagesService.sendMessage(
      body.senderId,
      interactionId,
      body.content,
      'text',
      body.targetLanguage,
    );
  }
}

// ─── Module ───────────────────────────────────────────────────────────────────
@Module({
  controllers: [MessagesController],
  providers: [MessagesService],
  exports: [MessagesService],
})
export class MessagesModule {}
