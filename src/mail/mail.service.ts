import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

import { EmailBrand, otpEmailTemplate, OtpEmailPurpose } from './templates/otp-email.template';

@Injectable()
export class MailService {
  private transporter: nodemailer.Transporter;

  constructor(private config: ConfigService) {
    this.transporter = nodemailer.createTransport({
      host: this.config.get('SMTP_HOST'),
      port: Number(this.config.get('SMTP_PORT')),
      secure: this.config.get('SMTP_SECURE') === 'true',
      auth: {
        user: this.config.get('SMTP_USER'),
        pass: this.config.get('SMTP_PASSWORD'),
      },
    });
  }

  async sendOtpEmail(args: {
    to: string;
    name: string;
    code: string;
    purpose: OtpEmailPurpose;
    /** Default 'expensify' (unchanged). KanakkuKit passes 'kanakkukit'. */
    brand?: EmailBrand;
  }) {
    const { subject, html, text } = otpEmailTemplate(args);
    // Sender name per app; same sending address.
    const fromName =
      args.brand === 'kanakkukit'
        ? this.config.get('KK_SMTP_FROM_NAME') || 'KanakkuKit'
        : this.config.get('SMTP_FROM_NAME');
    try {
      await this.transporter.sendMail({
        from: `${fromName} <${this.config.get('SMTP_FROM_EMAIL')}>`,
        to: args.to,
        subject,
        html,
        text,
      });
    } catch (e) {
      throw new HttpException('Failed to send email', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }
}
