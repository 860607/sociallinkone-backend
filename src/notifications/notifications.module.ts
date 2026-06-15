// ============================================================
// NOTIFICATIONS MODULE — Firebase Cloud Messaging
// ============================================================

import { Module, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as admin from 'firebase-admin';

@Injectable()
export class NotificationsService {
  private initialized = false;

  constructor(private cfg: ConfigService) {
    const serviceAccount = cfg.get('FIREBASE_SERVICE_ACCOUNT');
    if (serviceAccount) {
      try {
        admin.initializeApp({
          credential: admin.credential.cert(JSON.parse(serviceAccount)),
        });
        this.initialized = true;
      } catch {
        console.warn('Firebase non configuré — notifications push désactivées');
      }
    }
  }

  async sendToUser(
    userId: string,
    notification: {
      title: string;
      body: string;
      data?: Record<string, string>;
    },
    fcmToken?: string,
  ) {
    if (!this.initialized || !fcmToken) return;

    try {
      await admin.messaging().send({
        token: fcmToken,
        notification: {
          title: notification.title,
          body: notification.body,
        },
        data: notification.data || {},
        android: {
          priority: 'high',
          notification: { sound: 'default', channelId: 'sociallinkone' },
        },
        apns: {
          payload: {
            aps: { sound: 'default', badge: 1 },
          },
        },
      });
    } catch (err) {
      console.error('Notification failed:', err);
    }
  }

  async sendToMultiple(tokens: string[], title: string, body: string) {
    if (!this.initialized || tokens.length === 0) return;

    const message = {
      notification: { title, body },
      tokens,
    };

    try {
      await admin.messaging().sendEachForMulticast(message);
    } catch (err) {
      console.error('Batch notification failed:', err);
    }
  }
}

@Module({
  providers: [NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
