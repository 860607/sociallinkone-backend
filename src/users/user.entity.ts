import {
  Entity, Column, PrimaryGeneratedColumn,
  CreateDateColumn, UpdateDateColumn, DeleteDateColumn, Index,
} from 'typeorm';

@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid') id: string;

  @Column({ unique: true }) @Index() email: string;
  @Column({ unique: true, nullable: true }) phone: string;
  @Column() password_hash: string;
  @Column() display_name: string;
  @Column({ nullable: true }) bio: string;
  @Column({ nullable: true }) avatar_url: string;

  // Géolocalisation (stockée via SQL brut / PostGIS)
  @Column({ type: 'geometry', spatialFeatureType: 'Point', srid: 4326, nullable: true })
  location: object;
  @Column({ type: 'timestamptz', nullable: true }) location_updated_at: Date;
  @Column({ nullable: true }) city: string;
  @Column({ length: 2, nullable: true }) country_code: string;

  // Profil linguistique / compétences
  @Column('text', { array: true, default: [] }) native_languages: string[];
  @Column('text', { array: true, default: [] }) spoken_languages: string[];
  @Column('text', { array: true, default: [] }) skills: string[];
  @Column('text', { array: true, default: [] }) interests: string[];
  @Column('text', { array: true, default: [] }) professions: string[];

  // Statut
  @Column({ default: 'offline' }) status: string;
  @Column({ nullable: true }) travel_mode: string;
  @Column({ type: 'timestamptz', nullable: true }) available_until: Date;

  // Vérification
  @Column({ default: 'none' }) verification_level: string;
  @Column({ default: false }) email_verified: boolean;
  @Column({ default: false }) phone_verified: boolean;
  @Column({ default: false }) selfie_verified: boolean;
  @Column({ default: false }) video_verified: boolean;
  @Column({ default: false }) id_verified: boolean;

  // Réputation
  @Column({ type: 'decimal', precision: 5, scale: 2, default: 50.0 })
  reputation_score: number;
  @Column({ default: 0 }) interaction_count: number;
  @Column({ type: 'decimal', precision: 3, scale: 2, default: 0 }) rating_avg: number;
  @Column({ default: 0 }) rating_count: number;

  // Sécurité
  @Column({ default: false }) is_minor: boolean;
  @Column({ default: false }) safe_mode: boolean;
  @Column({ default: 0 }) blocked_count: number;
  @Column({ default: 0 }) report_count: number;

  // Vie privée
  @Column({ default: true }) show_distance: boolean;
  @Column({ default: true }) show_languages: boolean;
  @Column({ default: true }) show_skills: boolean;
  @Column({ default: 'approximate' }) location_precision: string;

  // FCM token pour notifications push
  @Column({ nullable: true }) fcm_token: string;

  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
  @Column({ type: 'timestamptz', nullable: true }) last_seen_at: Date;
  @DeleteDateColumn() deleted_at: Date;
}
