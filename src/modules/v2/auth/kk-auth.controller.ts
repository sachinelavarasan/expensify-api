import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import {
  ForgotPasswordDto,
  LoginDto,
  RefreshTokenDto,
  ResendOtpDto,
  ResetPasswordDto,
  SignupDto,
  VerifyOtpDto,
} from './kk-auth.dto';
import { AppCheckGuard } from '../app-check.guard';
import { InstallThrottlerGuard } from '../install-throttler.guard';
import { GoogleIdTokenService } from '../sync/google-id-token.service';
import { GoogleSignInDto } from '../sync/sync.dto';
import { KkAuthService } from './kk-auth.service';

/**
 * KanakkuKit's own sign-in (accounts in the KanakkuKit database). Same
 * bodies, answers and rate limits as /expensify/auth/*, which the app used
 * before; returns plain tokens that the app swaps for a device session
 * (/v2/sessions/start), as before.
 */
@ApiTags('v2 auth')
@UseGuards(AppCheckGuard, InstallThrottlerGuard)
@Controller('v2/auth')
export class KkAuthController {
  constructor(
    private readonly auth: KkAuthService,
    private readonly google: GoogleIdTokenService,
  ) {}

  @ApiOperation({ summary: 'Create an account; emails a 6-digit code' })
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(200)
  @Post('signup')
  signup(@Body() dto: SignupDto) {
    return this.auth.signup(dto);
  }

  @ApiOperation({ summary: 'Finish sign-up with the emailed code' })
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(200)
  @Post('verify-signup-otp')
  verifySignup(@Body() dto: VerifyOtpDto) {
    return this.auth.verifySignupOtp(dto);
  }

  @ApiOperation({ summary: 'Send a new code' })
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  @HttpCode(200)
  @Post('resend-otp')
  resend(@Body() dto: ResendOtpDto) {
    return this.auth.resendOtp(dto);
  }

  @ApiOperation({ summary: 'Sign in with email and password' })
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(200)
  @Post('login')
  login(@Body() dto: LoginDto) {
    return this.auth.login(dto);
  }

  @ApiOperation({ summary: 'Email a password reset code' })
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  @HttpCode(200)
  @Post('forgot-password')
  forgot(@Body() dto: ForgotPasswordDto) {
    return this.auth.forgotPassword(dto);
  }

  @ApiOperation({ summary: 'Set a new password with the emailed code' })
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(200)
  @Post('reset-password')
  reset(@Body() dto: ResetPasswordDto) {
    return this.auth.resetPassword(dto);
  }

  @ApiOperation({ summary: 'Renew plain tokens (device sessions use /v2/sessions/refresh)' })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @HttpCode(200)
  @Post('refresh-token')
  refresh(@Body() dto: RefreshTokenDto) {
    return this.auth.refreshToken(dto.refreshToken);
  }

  @ApiOperation({ summary: 'Sign in or sign up with a Google ID token' })
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(200)
  @Post('google')
  async signInWithGoogle(@Body() dto: GoogleSignInDto) {
    const profile = await this.google.verify(dto.idToken);
    return this.auth.loginWithVerifiedGoogleEmail(profile);
  }
}
