import {
  Body, CanActivate, Controller, ExecutionContext, ForbiddenException, HttpCode,
  Injectable, Post, SetMetadata, UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient, Role } from '@prisma/client';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export type AuthUser = { sub: string; role: Role; technicianId: string | null; sessionVersion?: number };
export const Roles = (...roles: Role[]) => SetMetadata('roles', roles);

export function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly jwt: JwtService, private readonly reflector: Reflector, private readonly db: PrismaClient) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<{
      headers: { authorization?: string };
      user?: AuthUser;
    }>();
    const token = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException();

    let user: AuthUser;
    try {
      user = await this.jwt.verifyAsync<AuthUser>(token);
    } catch {
      throw new UnauthorizedException();
    }

    const roles = this.reflector.get<Role[]>('roles', context.getHandler());
    if (!roles?.includes(user.role)) throw new ForbiddenException();
    if (user.role === 'TECHNICIAN') {
      const technician = user.technicianId && await this.db.technician.findUnique({
        where: { id: user.technicianId }, select: { active: true, sessionVersion: true },
      });
      if (!technician || !technician.active || technician.sessionVersion !== user.sessionVersion) {
        throw new UnauthorizedException();
      }
    }
    request.user = user;
    return true;
  }
}

@Controller('auth')
export class AuthController {
  constructor(private readonly db: PrismaClient, private readonly jwt: JwtService) {}

  @Post('login')
  @HttpCode(200)
  async login(@Body() body: { username?: unknown; password?: unknown } | undefined) {
    const { username, password } = body ?? {};
    if (typeof username !== 'string' || typeof password !== 'string') {
      throw new UnauthorizedException('Invalid credentials');
    }

    const login = username.trim();
    const user = await this.db.user.findUnique({ where: { username: login }, include: { technician: true } }) ??
      await this.db.user.findUnique({ where: { technicianId: login }, include: { technician: true } }) ??
      await this.db.user.findFirst({ where: { technician: { publicId: login.toUpperCase() } }, include: { technician: true } });
    if (!user || (user.role === 'TECHNICIAN' && !user.technician?.active)) throw new UnauthorizedException('Invalid credentials');

    const [salt, hash] = user.passwordHash.split(':');
    const expected = Buffer.from(hash, 'hex');
    if (!timingSafeEqual(scryptSync(password, salt, expected.length), expected)) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const payload: AuthUser = { sub: user.username, role: user.role, technicianId: user.technicianId,
      ...(user.role === 'TECHNICIAN' && { sessionVersion: user.technician?.sessionVersion }) };
    return { accessToken: await this.jwt.signAsync(payload), role: user.role };
  }
}
