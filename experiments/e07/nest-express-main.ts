import 'reflect-metadata';
import {
  type ArgumentsHost,
  Body,
  type CanActivate,
  Catch,
  Controller,
  type ExceptionFilter,
  type ExecutionContext,
  Get,
  HttpCode,
  HttpException,
  Inject,
  Injectable,
  Module,
  type NestApplicationOptions,
  type PipeTransform,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface.js';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import { Ajv } from 'ajv';
import type { NextFunction, Request, Response } from 'express';
import { authenticateDevice, type Device } from '../../src/api/ingestion/device-authenticator.js';
import type { IngestResult, PositionBatch } from '../../src/api/ingestion/ingestion.service.js';
import { positionBatchSchema } from '../../src/api/ingestion/position-batch.schema.js';
import { ApiError, DependencyUnavailableError, serviceUnavailable, unauthorized } from '../../src/http/api-error.js';
import { type FastifyErrorCause, invalidBody } from '../../src/http/error-envelope.filter.js';
import { createIngestionStack, type IngestionStack, ingestRoute, onShutdownSignal } from './ingestion-stack.js';

const STACK = Symbol('E07_STACK');
const devices = new WeakMap<Request, Device>();
const validateBatch = new Ajv({ coerceTypes: false, useDefaults: true, removeAdditional: true, addUsedSchema: false, allErrors: false }).compile(
  positionBatchSchema,
);

@Injectable()
class DeviceGuard implements CanActivate {
  constructor(@Inject(STACK) private readonly stack: IngestionStack) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    devices.set(request, await authenticateDevice(this.stack.redis, request.headers.authorization));
    if (!request.is('application/json')) {
      throw new ApiError(415, 'unsupported_media_type', 'O corpo da requisição precisa ser application/json.');
    }
    return true;
  }
}

class BatchSchemaPipe implements PipeTransform<unknown, PositionBatch> {
  transform(body: unknown): PositionBatch {
    if (body === undefined) {
      throw invalidBody({ code: 'FST_ERR_CTP_EMPTY_JSON_BODY' });
    }
    if (!validateBatch(body)) {
      throw invalidBody({ validation: (validateBatch.errors ?? []) as FastifyErrorCause['validation'] });
    }
    return body;
  }
}

function toApiError(exception: unknown): ApiError {
  if (exception instanceof ApiError) {
    return exception;
  }
  if (exception instanceof DependencyUnavailableError) {
    return serviceUnavailable();
  }
  const status = exception instanceof HttpException ? exception.getStatus() : (exception as { status?: unknown } | null)?.status;
  switch (status) {
    case 400:
      return invalidBody({});
    case 401:
      return unauthorized();
    case 404:
      return new ApiError(404, 'not_found', 'Rota não encontrada.');
    case 413:
      return new ApiError(413, 'payload_too_large', 'O corpo da requisição passa do tamanho máximo permitido.');
    default:
      return new ApiError(500, 'internal_error', 'Erro interno.');
  }
}

@Catch()
class EnvelopeFilter implements ExceptionFilter {
  constructor(private readonly stack: IngestionStack) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const error = toApiError(exception);
    if (error.status >= 500) {
      this.stack.logger.error({ err: exception }, 'unexpected error');
    }
    if (response.headersSent) {
      return;
    }
    response.status(error.status).set(error.headers).json(error.toEnvelope());
  }
}

@Controller()
class IngestionController {
  constructor(@Inject(STACK) private readonly stack: IngestionStack) {}

  @Post(ingestRoute)
  @HttpCode(202)
  @UseGuards(DeviceGuard)
  ingest(@Req() request: Request, @Body(new BatchSchemaPipe()) batch: PositionBatch): Promise<IngestResult> {
    const device = devices.get(request);
    if (device === undefined) {
      throw unauthorized();
    }
    return this.stack.ingestion.ingest(device, batch);
  }

  @Get('health')
  health(): { status: 'ok'; role: string } {
    return { status: 'ok', role: 'api' };
  }

  @Get('metrics')
  async metrics(@Res({ passthrough: true }) response: Response): Promise<string> {
    response.set('content-type', this.stack.metrics.contentType);
    return this.stack.metrics.render();
  }
}

const stack = createIngestionStack();

@Module({ controllers: [IngestionController], providers: [DeviceGuard, { provide: STACK, useValue: stack }] })
class E07ExpressModule {}

const options: NestApplicationOptions = new NestApplicationContextOptions();
options.bodyParser = false;
options.logger = false;
const app = await NestFactory.create<NestExpressApplication>(E07ExpressModule, new ExpressAdapter(), options);
app.use((request: Request, response: Response, next: NextFunction) => {
  if (request.method !== 'POST' || request.path !== ingestRoute) {
    next();
    return;
  }
  const startedAt = process.hrtime.bigint();
  response.on('finish', () => {
    stack.apiMetrics.observeIngestRequest(response.statusCode, Number(process.hrtime.bigint() - startedAt) / 1e9);
  });
  next();
});
app.useBodyParser('json', { limit: stack.config.INGEST_MAX_BODY_BYTES });
app.useGlobalFilters(new EnvelopeFilter(stack));
await stack.start();
await app.init();
await new Promise<void>((resolve, reject) => {
  const server = app.getHttpServer();
  server.once('error', reject);
  server.listen({ port: stack.config.PORT, host: '0.0.0.0', backlog: stack.config.HTTP_LISTEN_BACKLOG }, resolve);
});
stack.logger.info({ port: stack.config.PORT, framework: 'nest-express' }, 'listening');
onShutdownSignal(async () => {
  await app.close();
  await stack.stop();
});
