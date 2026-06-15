import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ValidationPipe, Logger } from '@nestjs/common';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Win vectors are large (a single prob array can be 100k+ numbers, ~hundreds
  // of KB as JSON), so raise the body limit well above Express's 100kb default.
  app.useBodyParser('json', { limit: '25mb' });
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }),
  );
  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  Logger.log(`Win Verification running on port ${port}`, 'Bootstrap');
}
bootstrap();
