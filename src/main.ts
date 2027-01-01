import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import { AuthController, AuthGuard } from './auth';
import { ScheduleController } from './schedule';

@Module({
  imports: [JwtModule.registerAsync({
    useFactory: () => {
      const secret = process.env.JWT_SECRET;
      if (!secret) throw new Error('Set JWT_SECRET in .env');
      return { secret, signOptions: { expiresIn: '8h' }, verifyOptions: { algorithms: ['HS256'] } };
    },
  })],
  controllers: [AuthController, ScheduleController],
  providers: [AuthGuard, { provide: PrismaClient, useFactory: () => new PrismaClient() }],
})
export class AppModule {}

async function main() {
  const app = await NestFactory.create(AppModule);
  await app.listen(3001, '127.0.0.1');
}

if (require.main === module) void main();
