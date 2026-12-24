import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { randomInt } from 'crypto';

import { asAccountUser, KkUser, KkUsers } from '../../../kk-database/kk-users';
import { kkExpiry, kkSecret, verifyKkToken } from './kk-jwt';
import { MailService } from '../../../mail/mail.service';
import { OtpEmailPurpose } from '../../../mail/templates/otp-email.template';
import { StorageService } from '../../../storage/storage.service';
import {
  ForgotPasswordDto,
  LoginDto,
  ResendOtpDto,
  ResetPasswordDto,
  SignupDto,
  VerifyOtpDto,
} from './kk-auth.dto';

const OTP_TTL_MINUTES = 10;
const MAX_OTP_ATTEMPTS = 5;

/**
 * KanakkuKit sign-in on its own accounts (kk_users, in the KanakkuKit
 * database). Same rules, messages, error codes and token format as the
 * shared Expensify auth it replaces (expensify-auth.service.ts), so the app
 * only changes URLs: tokens still carry `exp_us_id` (the ids are the same)
 * and are signed with the same secrets, so sessions made before the switch
 * keep working.
 */
@Injectable()
export class KkAuthService {
  private readonly logger = new Logger(KkAuthService.name);

  constructor(
    private readonly users: KkUsers,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly mail: MailService,
    private readonly storage: StorageService,
  ) {}

  private async issueTokens(user: KkUser) {
    const payload = { exp_us_id: user.kk_us_id, email: user.kk_us_email };
    const accessToken = await this.jwt.signAsync(payload, {
      secret: kkSecret(this.config, 'access'),
      expiresIn: kkExpiry(this.config, 'access'),
    });
    const refreshToken = await this.jwt.signAsync(payload, {
      secret: kkSecret(this.config, 'refresh'),
      expiresIn: kkExpiry(this.config, 'refresh'),
    });
    return { accessToken, refreshToken };
  }

  private async signedIn(user: KkUser, extra: Record<string, unknown> = {}) {
    return { ...(await this.issueTokens(user)), user: asAccountUser(user), ...extra };
  }

  private async issueAndSendOtp(user: KkUser, purpose: OtpEmailPurpose) {
    const code = String(randomInt(100000, 1000000));
    const hash = await bcrypt.hash(code, 10);
    await this.users.setOtp(user.kk_us_id, {
      hash,
      purpose,
      expiresAt: new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000),
    });
    await this.mail.sendOtpEmail({
      to: user.kk_us_email,
      name: user.kk_us_name,
      code,
      purpose,
      brand: 'kanakkukit',
    });
  }

  private async verifyOtp(user: KkUser, purpose: OtpEmailPurpose, code: string) {
    if (
      !user.kk_us_otp_code_hash ||
      user.kk_us_otp_purpose !== purpose ||
      !user.kk_us_otp_expires_at
    ) {
      throw new HttpException('No pending code for this request', HttpStatus.BAD_REQUEST);
    }
    if (new Date(user.kk_us_otp_expires_at).getTime() < Date.now()) {
      throw new HttpException('Code has expired, please request a new one', HttpStatus.BAD_REQUEST);
    }
    if (user.kk_us_otp_attempts >= MAX_OTP_ATTEMPTS) {
      throw new HttpException(
        'Too many attempts, please request a new code',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (!(await bcrypt.compare(code, user.kk_us_otp_code_hash))) {
      await this.users.incrementOtpAttempts(user.kk_us_id);
      throw new HttpException('Invalid code', HttpStatus.BAD_REQUEST);
    }
  }

  private async reload(id: string) {
    const user = await this.users.byId(id);
    if (!user) throw new HttpException('Account not found', HttpStatus.BAD_REQUEST);
    return user;
  }

  async signup(dto: SignupDto) {
    const existing = await this.users.byEmail(dto.email);
    if (existing) {
      if (existing.kk_us_email_verified) {
        throw new HttpException('An account with this email already exists', HttpStatus.CONFLICT);
      }
      await this.issueAndSendOtp(existing, 'signup_verify');
      return { message: 'Verification code sent to your email' };
    }
    const user = await this.users.create({
      email: dto.email,
      name: dto.name,
      passwordHash: await bcrypt.hash(dto.password, 10),
      emailVerified: false,
    });
    await this.issueAndSendOtp(user, 'signup_verify');
    return { message: 'Verification code sent to your email' };
  }

  async verifySignupOtp(dto: VerifyOtpDto) {
    const user = await this.users.byEmail(dto.email);
    if (!user) throw new HttpException('Account not found', HttpStatus.BAD_REQUEST);
    await this.verifyOtp(user, 'signup_verify', dto.code);
    if (!user.kk_us_email_verified) await this.users.markEmailVerified(user.kk_us_id);
    await this.users.clearOtp(user.kk_us_id);
    return this.signedIn(await this.reload(user.kk_us_id));
  }

  async resendOtp(dto: ResendOtpDto) {
    const user = await this.users.byEmail(dto.email);
    // Same answer either way, so this can't be used to find registered emails.
    if (user) await this.issueAndSendOtp(user, dto.purpose);
    return { message: 'If that email is registered, a verification code has been sent' };
  }

  async login(dto: LoginDto) {
    return this.signedIn(await this.verifyPassword(dto));
  }

  /** The email + password checks, shared by the phone's and the web's sign-in. */
  async verifyPassword(dto: LoginDto) {
    const user = await this.users.byEmail(dto.email);
    if (!user) throw new HttpException('Invalid email or password', HttpStatus.UNAUTHORIZED);
    if (!user.kk_us_password_hash) {
      throw new HttpException(
        { code: 'PASSWORD_SETUP_REQUIRED', message: 'Please set a password to continue' },
        HttpStatus.CONFLICT,
      );
    }
    if (!(await bcrypt.compare(dto.password, user.kk_us_password_hash))) {
      throw new HttpException('Invalid email or password', HttpStatus.UNAUTHORIZED);
    }
    if (!user.kk_us_email_verified) {
      throw new HttpException(
        { code: 'EMAIL_NOT_VERIFIED', message: 'Please verify your email to continue' },
        HttpStatus.FORBIDDEN,
      );
    }
    return user;
  }

  async forgotPassword(dto: ForgotPasswordDto) {
    const user = await this.users.byEmail(dto.email);
    if (!user) throw new HttpException('No account found with this email', HttpStatus.BAD_REQUEST);
    await this.issueAndSendOtp(user, 'password_reset');
    return { message: 'Verification code sent to your email' };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const user = await this.users.byEmail(dto.email);
    if (!user) throw new HttpException('Account not found', HttpStatus.BAD_REQUEST);
    await this.verifyOtp(user, 'password_reset', dto.code);
    await this.users.setPasswordHash(user.kk_us_id, await bcrypt.hash(dto.newPassword, 10));
    await this.users.markEmailVerified(user.kk_us_id);
    await this.users.clearOtp(user.kk_us_id);
    return this.signedIn(await this.reload(user.kk_us_id));
  }

  /**
   * Google just proved this person owns the email. A password set by whoever
   * started an unverified sign-up was never proven, so it's dropped.
   */
  private async claimUnverified(user: KkUser) {
    if (user.kk_us_email_verified) return user;
    await this.users.setPasswordHash(user.kk_us_id, null);
    await this.users.markEmailVerified(user.kk_us_id);
    await this.users.clearOtp(user.kk_us_id);
    return this.reload(user.kk_us_id);
  }

  /** Phone "Continue with Google": signs in, or creates the account. */
  async loginWithVerifiedGoogleEmail(profile: { email: string; name: string | null }) {
    const existing = await this.users.byEmail(profile.email);
    if (existing) return this.signedIn(await this.claimUnverified(existing), { created: false });
    const user = await this.users.create({
      email: profile.email,
      name: profile.name,
      passwordHash: null,
      emailVerified: true,
    });
    return this.signedIn(user, { created: true });
  }

  /** Web Google sign-in: existing accounts only (an account starts on the phone). */
  async findAccountForGoogleEmail(profile: { email: string }) {
    const user = await this.users.byEmail(profile.email);
    if (!user) {
      throw new HttpException(
        {
          code: 'NO_ACCOUNT',
          message:
            'There’s no KanakkuKit account for this Google email. Create one in the phone app first.',
        },
        HttpStatus.NOT_FOUND,
      );
    }
    return this.claimUnverified(user);
  }

  /** Renews plain tokens (no session id); session tokens renew via /v2/sessions/refresh. */
  async refreshToken(refreshToken: string) {
    let payload: { exp_us_id: string; sid?: string };
    try {
      payload = await verifyKkToken(this.jwt, this.config, refreshToken, 'refresh');
    } catch {
      throw new HttpException('Invalid or expired refresh token', HttpStatus.UNAUTHORIZED);
    }
    if (payload.sid || !payload.exp_us_id) {
      throw new HttpException('Invalid or expired refresh token', HttpStatus.UNAUTHORIZED);
    }
    const user = await this.users.byId(payload.exp_us_id);
    if (!user) throw new HttpException('Invalid or expired refresh token', HttpStatus.UNAUTHORIZED);
    return this.issueTokens(user);
  }

  /**
   * Play-required deletion: the KanakkuKit account, its synced data, sessions
   * and receipts, all in the KanakkuKit database / receipt store.
   */
  async deleteAccount(id: string, password: string) {
    const user = await this.users.byId(id);
    if (!user) throw new HttpException('Account not found', HttpStatus.NOT_FOUND);
    if (user.kk_us_password_hash) {
      const ok = await bcrypt.compare(password ?? '', user.kk_us_password_hash);
      // 400, not 401: the app treats 401 as an expired session.
      if (!ok) throw new HttpException('Incorrect password', HttpStatus.BAD_REQUEST);
    }

    await this.users.deleteAccount(user);
    await this.storage.deleteAllReceipts(id).catch((e) => {
      this.logger.warn(`Receipt cleanup failed for ${id}: ${e?.message ?? e}`);
    });

    return { message: 'Account deleted' };
  }
}
