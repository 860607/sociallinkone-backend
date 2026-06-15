// ============================================================
// WEBSOCKET GATEWAY — Temps réel SocialLinkOne
// Socket.IO — présence, interactions, messages
// ============================================================

import {
  WebSocketGateway, WebSocketServer, SubscribeMessage,
  OnGatewayConnection, OnGatewayDisconnect,
  ConnectedSocket, MessageBody,
} from '@nestjs/websockets';
import { Module, Injectable } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../users/user.entity';

interface ConnectedUser {
  userId: string;
  socketId: string;
  lat?: number;
  lng?: number;
  connectedAt: Date;
}

@Injectable()
@WebSocketGateway({
  cors: { origin: '*', credentials: true },
  namespace: '/realtime',
})
export class WebsocketGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer() server: Server;

  // Map userId → socket
  private connectedUsers = new Map<string, ConnectedUser>();
  // Map socketId → userId
  private socketToUser = new Map<string, string>();

  constructor(
    private jwt: JwtService,
    @InjectRepository(User) private userRepo: Repository<User>,
  ) {}

  // ── Connexion ─────────────────────────────────────────

  async handleConnection(client: Socket) {
    try {
      const token =
        client.handshake.auth?.token ||
        client.handshake.headers?.authorization?.split(' ')[1];

      if (!token) {
        client.disconnect();
        return;
      }

      const payload = this.jwt.verify(token) as { sub: string };
      const user = await this.userRepo.findOne({ where: { id: payload.sub } });
      if (!user) {
        client.disconnect();
        return;
      }

      this.connectedUsers.set(payload.sub, {
        userId: payload.sub,
        socketId: client.id,
        connectedAt: new Date(),
      });
      this.socketToUser.set(client.id, payload.sub);

      // Rejoindre sa salle personnelle
      client.join(`user:${payload.sub}`);

      // Mettre à jour le statut en ligne
      await this.userRepo.update(payload.sub, {
        status: 'active',
        last_seen_at: new Date(),
      });

      // Annoncer la présence aux utilisateurs proches
      this.broadcastPresence(payload.sub, 'online');

      client.emit('connected', { user_id: payload.sub });
    } catch {
      client.disconnect();
    }
  }

  async handleDisconnect(client: Socket) {
    const userId = this.socketToUser.get(client.id);
    if (!userId) return;

    this.connectedUsers.delete(userId);
    this.socketToUser.delete(client.id);

    await this.userRepo.update(userId, {
      status: 'offline',
      last_seen_at: new Date(),
    });

    this.broadcastPresence(userId, 'offline');
  }

  // ── Mise à jour de position temps réel ────────────────

  @SubscribeMessage('location:update')
  async handleLocationUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { lat: number; lng: number },
  ) {
    const userId = this.socketToUser.get(client.id);
    if (!userId) return;

    const user = this.connectedUsers.get(userId);
    if (user) {
      user.lat = data.lat;
      user.lng = data.lng;
    }

    // Diffuser aux utilisateurs proches (rayon 5km)
    // En prod, utiliser une grille spatiale en mémoire (H3 ou S2)
    this.server.emit('presence:update', {
      user_id: userId,
      lat: data.lat,
      lng: data.lng,
      status: 'active',
    });
  }

  // ── Messagerie directe (post-acceptation) ─────────────

  @SubscribeMessage('message:send')
  async handleMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: {
      interaction_id: string;
      content: string;
      content_type?: string;
    },
  ) {
    const senderId = this.socketToUser.get(client.id);
    if (!senderId) return;

    const messagePayload = {
      id: `msg_${Date.now()}`,
      interaction_id: data.interaction_id,
      sender_id: senderId,
      content: data.content,
      content_type: data.content_type || 'text',
      created_at: new Date().toISOString(),
    };

    // Diffuser à l'autre participant de l'interaction
    this.server
      .to(`interaction:${data.interaction_id}`)
      .emit('message:received', messagePayload);

    return { status: 'sent', ...messagePayload };
  }

  // ── Rejoindre une salle d'interaction ─────────────────

  @SubscribeMessage('interaction:join')
  handleJoinInteraction(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { interaction_id: string },
  ) {
    client.join(`interaction:${data.interaction_id}`);
    return { joined: data.interaction_id };
  }

  // ── Statut de frappe ──────────────────────────────────

  @SubscribeMessage('typing:start')
  handleTypingStart(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { interaction_id: string },
  ) {
    const userId = this.socketToUser.get(client.id);
    client.to(`interaction:${data.interaction_id}`).emit('typing:update', {
      user_id: userId,
      typing: true,
    });
  }

  @SubscribeMessage('typing:stop')
  handleTypingStop(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { interaction_id: string },
  ) {
    const userId = this.socketToUser.get(client.id);
    client.to(`interaction:${data.interaction_id}`).emit('typing:update', {
      user_id: userId,
      typing: false,
    });
  }

  // ── API publique du Gateway ────────────────────────────

  sendToUser(userId: string, event: string, data: any) {
    this.server.to(`user:${userId}`).emit(event, data);
  }

  isUserOnline(userId: string): boolean {
    return this.connectedUsers.has(userId);
  }

  getOnlineCount(): number {
    return this.connectedUsers.size;
  }

  private broadcastPresence(userId: string, status: 'online' | 'offline') {
    this.server.emit('presence:change', { user_id: userId, status });
  }
}

// ── Module ────────────────────────────────────────────────

@Module({
  providers: [WebsocketGateway],
  exports: [WebsocketGateway],
})
export class WebsocketModule {}
