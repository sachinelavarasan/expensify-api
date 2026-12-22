import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

/** 32 random bytes, base64url. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export class QrStartDto {
  @ApiProperty({ required: false, description: 'Browser user agent, shown on the phone' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  userAgent?: string;
}

export class QrPollDto {
  @ApiProperty()
  @IsString()
  @Matches(TOKEN)
  pollToken: string;
}

export class QrCodeDto {
  @ApiProperty({ description: 'The code from the QR on the web page' })
  @IsString()
  @Matches(TOKEN)
  code: string;
}

export class WebRefreshDto {
  @ApiProperty()
  @IsString()
  @MaxLength(4096)
  refreshToken: string;
}

export class SessionStartDto {
  @ApiProperty({
    required: false,
    description: 'Device name shown in Devices, e.g. "Google Pixel 8"',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  label?: string;
}
