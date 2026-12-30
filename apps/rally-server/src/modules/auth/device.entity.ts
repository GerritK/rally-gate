import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

/**
 * One browser that redeemed an invitation, or was here with a password login:
 * those belong to the server (`PasswordLogins`), and their row only names them
 * in this event's correction history.
 */
@Entity()
export class Device {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Null: an organiser login with the password, not an invitation. */
  @Column({ type: 'varchar', nullable: true })
  invitationId: string | null;

  /** Counts within its invitation (or this event's password logins), from 1. */
  @Column({ type: 'int' })
  number: number;

  /** SHA-256 of the cookie, so a copied event file logs nobody in. Null for a
   *  password login, whose hash and block are not the event's. */
  @Column({ type: 'varchar', unique: true, nullable: true })
  tokenHash: string | null;

  @Column({ type: 'boolean', default: false })
  blocked: boolean;

  @Column({ type: Date })
  createdAt: Date;
}
