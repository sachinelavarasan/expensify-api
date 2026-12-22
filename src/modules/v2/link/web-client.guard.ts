import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';

import { hasWebClientSecret } from '../../../common/client-ip';

/** Only the KanakkuKit web app's server may call the /v2/web endpoints. */
@Injectable()
export class WebClientGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (!hasWebClientSecret(context.switchToHttp().getRequest())) {
      throw new UnauthorizedException('Unauthorized');
    }
    return true;
  }
}
