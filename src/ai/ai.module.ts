// ============================================================
// AI MODULE — Moteur IA SocialLinkOne
// Claude API (Anthropic) : matching, brise-glaces, détection fraude
// ============================================================

import {
  Module, Injectable, Controller, Post, Body,
  UseGuards, Req, Get, Query,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Anthropic from '@anthropic-ai/sdk';
import { JwtAuthGuard } from '../auth/auth.module';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { User } from '../users/user.entity';

// ── Service ───────────────────────────────────────────────

@Injectable()
export class AiService {
  private client: Anthropic;

  constructor(private cfg: ConfigService) {
    this.client = new Anthropic({
      apiKey: cfg.get('ANTHROPIC_API_KEY'),
    });
  }

  // ── Brise-glaces ──────────────────────────────────────

  async generateIcebreakers(userA: User, userB: User): Promise<string[]> {
    const commonLanguages = userA.spoken_languages?.filter(
      (l) => userB.spoken_languages?.includes(l),
    ) || [];
    const commonInterests = userA.interests?.filter(
      (i) => userB.interests?.includes(i),
    ) || [];
    const commonSkills = userA.skills?.filter(
      (s) => userB.skills?.includes(s),
    ) || [];

    const prompt = `Tu es un assistant bienveillant qui aide deux personnes à démarrer une conversation respectueuse.

Profil A : ${userA.display_name}
- Langues : ${userA.spoken_languages?.join(', ') || 'inconnues'}
- Compétences : ${userA.skills?.join(', ') || 'inconnues'}
- Intérêts : ${userA.interests?.join(', ') || 'inconnus'}
- Pays : ${userA.country_code || 'inconnu'}

Profil B : ${userB.display_name}
- Langues : ${userB.spoken_languages?.join(', ') || 'inconnues'}
- Compétences : ${userB.skills?.join(', ') || 'inconnues'}
- Intérêts : ${userB.interests?.join(', ') || 'inconnus'}
- Pays : ${userB.country_code || 'inconnu'}

Points communs détectés :
- Langues communes : ${commonLanguages.join(', ') || 'aucune détectée'}
- Intérêts communs : ${commonInterests.join(', ') || 'aucun détecté'}
- Compétences communes : ${commonSkills.join(', ') || 'aucune détectée'}

Génère exactement 5 suggestions de brise-glace courtes (max 2 phrases chacune), naturelles et respectueuses.
Format JSON : {"icebreakers": ["...", "...", "...", "...", "..."]}`;

    try {
      const response = await this.client.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 500,
        messages: [{ role: 'user', content: prompt }],
      });

      const text = response.content[0].type === 'text' ? response.content[0].text : '';
      const json = JSON.parse(text);
      return json.icebreakers || [];
    } catch {
      // Fallback si l'IA est indisponible
      return [
        'Bonjour ! Qu\'est-ce qui vous amène ici aujourd\'hui ?',
        commonLanguages.length > 0
          ? `Je vois qu\'on parle tous les deux ${commonLanguages[0]} !`
          : 'D\'où venez-vous ?',
        commonInterests.length > 0
          ? `Vous vous intéressez aussi à ${commonInterests[0]} ?`
          : 'Qu\'est-ce qui vous passionne en ce moment ?',
        'Comment puis-je vous aider ?',
        'C\'est votre première fois ici ?',
      ];
    }
  }

  // ── Scoring de compatibilité ──────────────────────────

  async computeMatchScore(
    seeker: User,
    candidate: User,
    intent: string,
    distanceMeters: number,
  ): Promise<{ score: number; reasons: string[] }> {
    const factors = {
      distance: Math.max(0, 100 - distanceMeters / 100),
      reputation: candidate.reputation_score || 50,
      verification: {
        none: 0, email: 10, phone: 20, selfie: 35, video: 50, id: 60,
      }[candidate.verification_level] || 0,
      availability: candidate.status === 'active' ? 20 : 5,
      language_match:
        seeker.spoken_languages?.some((l) =>
          candidate.spoken_languages?.includes(l),
        )
          ? 25
          : 0,
      skill_match:
        seeker.skills?.some((s) => candidate.skills?.includes(s)) ? 15 : 0,
    };

    const score = Math.min(
      100,
      Object.values(factors).reduce((a, b) => a + b, 0) / 2.5,
    );

    const reasons: string[] = [];
    if (factors.language_match > 0) reasons.push('Langue commune');
    if (factors.skill_match > 0) reasons.push('Compétences similaires');
    if (factors.verification > 30) reasons.push('Profil vérifié');
    if (factors.reputation > 70) reasons.push('Excellente réputation');
    if (distanceMeters < 500) reasons.push('Très proche');

    return { score: Math.round(score), reasons };
  }

  // ── Détection de comportement suspect ─────────────────

  async analyzeUserBehavior(
    userId: string,
    recentActions: any[],
  ): Promise<{ risk_level: 'low' | 'medium' | 'high'; flags: string[] }> {
    const flags: string[] = [];

    // Analyse heuristique (sans IA pour la rapidité)
    const requestsLastHour = recentActions.filter(
      (a) => a.type === 'interaction_sent' && Date.now() - a.ts < 3600000,
    ).length;

    if (requestsLastHour > 15) flags.push('rate_limit_exceeded');

    const declineRate =
      recentActions.filter((a) => a.type === 'interaction_declined').length /
      Math.max(1, recentActions.filter((a) => a.type === 'interaction_sent').length);

    if (declineRate > 0.8) flags.push('high_decline_rate');

    const reportCount = recentActions.filter((a) => a.type === 'report_received').length;
    if (reportCount >= 3) flags.push('multiple_reports');

    const risk_level =
      flags.length === 0 ? 'low' : flags.length === 1 ? 'medium' : 'high';

    return { risk_level, flags };
  }

  // ── Suggestion d'activités ────────────────────────────

  async suggestActivities(
    userA: User,
    userB: User,
    intent: string,
    city?: string,
  ): Promise<string[]> {
    const commonInterests = userA.interests?.filter(
      (i) => userB.interests?.includes(i),
    ) || [];

    const prompt = `Deux personnes se rencontrent via SocialLinkOne pour : ${intent}.
Ville : ${city || 'inconnue'}.
Intérêts communs : ${commonInterests.join(', ') || 'aucun'}.
Langues communes : ${(userA.spoken_languages || [])
      .filter((l) => userB.spoken_languages?.includes(l))
      .join(', ') || 'inconnues'}.

Suggère 3 activités concrètes adaptées à leur rencontre. Sois pratique et bienveillant.
Format JSON : {"activities": ["...", "...", "..."]}`;

    try {
      const response = await this.client.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 300,
        messages: [{ role: 'user', content: prompt }],
      });

      const text = response.content[0].type === 'text' ? response.content[0].text : '';
      const json = JSON.parse(text);
      return json.activities || [];
    } catch {
      return [
        'Trouver un café tranquille pour discuter',
        'Se retrouver dans un espace public animé',
        'Partager un repas local',
      ];
    }
  }

  // ── Traduction instantanée ────────────────────────────

  async translateMessage(text: string, fromLang: string, toLang: string): Promise<string> {
    if (fromLang === toLang) return text;

    try {
      const response = await this.client.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 200,
        messages: [
          {
            role: 'user',
            content: `Traduis ce message de ${fromLang} vers ${toLang}. Réponds uniquement avec la traduction, sans explication.\n\nMessage : ${text}`,
          },
        ],
      });

      return response.content[0].type === 'text' ? response.content[0].text : text;
    } catch {
      return text;
    }
  }

  // ── Modération de profil ──────────────────────────────

  async moderateProfileBio(bio: string): Promise<{ safe: boolean; reason?: string }> {
    if (!bio || bio.length < 10) return { safe: true };

    try {
      const response = await this.client.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 100,
        messages: [
          {
            role: 'user',
            content: `Analyse cette biographie d'utilisateur et indique si elle est appropriée pour une plateforme de mise en relation mondiale.
Bio : "${bio}"
Réponds uniquement en JSON : {"safe": true/false, "reason": "explication si non sûr"}`,
          },
        ],
      });

      const text = response.content[0].type === 'text' ? response.content[0].text : '{}';
      return JSON.parse(text);
    } catch {
      return { safe: true };
    }
  }
}

// ── Controller ────────────────────────────────────────────

@ApiTags('AI')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('ai')
export class AiController {
  constructor(private ai: AiService) {}

  @Post('translate')
  translate(
    @Body() body: { text: string; from: string; to: string },
  ) {
    return this.ai.translateMessage(body.text, body.from, body.to);
  }

  @Post('activities')
  suggestActivities(
    @Body() body: { intent: string; city?: string },
    @Req() req: any,
  ) {
    // Simplifié — en prod, récupérer les deux users
    return this.ai.suggestActivities(
      req.user,
      req.user,
      body.intent,
      body.city,
    );
  }
}

// ── Module ────────────────────────────────────────────────

@Module({
  controllers: [AiController],
  providers: [AiService],
  exports: [AiService],
})
export class AiModule {}
