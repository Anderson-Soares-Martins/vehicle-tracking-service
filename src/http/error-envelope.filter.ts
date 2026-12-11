import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from '../infra/logger.js';
import { ApiError, DependencyUnavailableError, serviceUnavailable, unauthorized } from './api-error.js';

interface ValidationIssue {
  instancePath: string;
  keyword: string;
  params: Record<string, unknown>;
}

interface FastifyErrorCause {
  code?: string;
  validation?: ValidationIssue[];
  validationContext?: string;
}

const typeNames: Record<string, string> = {
  string: 'texto',
  number: 'número',
  integer: 'inteiro',
  boolean: 'booleano',
  object: 'objeto',
  array: 'lista',
};

function describeIssue(issue: ValidationIssue): string {
  const path = issue.instancePath.replace(/^\//, '');
  const subject = path === '' ? 'o corpo' : path;
  switch (issue.keyword) {
    case 'required':
      return `${subject} precisa ter a propriedade ${String(issue.params.missingProperty)}`;
    case 'type':
      return `${subject} precisa ser do tipo ${typeNames[String(issue.params.type)] ?? String(issue.params.type)}`;
    case 'minItems':
      return `${subject} precisa ter pelo menos ${String(issue.params.limit)} item`;
    case 'maxItems':
      return `${subject} pode ter no máximo ${String(issue.params.limit)} itens`;
    default:
      return `${subject} tem um formato inválido`;
  }
}

function invalidBody(cause: FastifyErrorCause): ApiError {
  if (cause.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
    return new ApiError(400, 'invalid_body', 'O corpo da requisição está vazio.');
  }
  const firstIssue = cause.validation?.[0];
  if (firstIssue !== undefined) {
    return new ApiError(400, 'invalid_body', `O corpo da requisição é inválido: ${describeIssue(firstIssue)}.`);
  }
  return new ApiError(400, 'invalid_body', 'O corpo da requisição não é um JSON válido.');
}

function isBodyError(cause: FastifyErrorCause, request: FastifyRequest): boolean {
  return cause.code?.startsWith('FST_ERR_CTP') === true || cause.validationContext === 'body' || request.method === 'POST';
}

interface FrameworkError {
  status: number;
  cause: FastifyErrorCause;
}

function asFrameworkError(exception: unknown): FrameworkError | undefined {
  if (exception instanceof HttpException) {
    return { status: exception.getStatus(), cause: (exception.cause ?? {}) };
  }
  const statusCode = (exception as { statusCode?: unknown } | null)?.statusCode;
  if (exception instanceof Error && typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
    return { status: statusCode, cause: exception as FastifyErrorCause };
  }
  return undefined;
}

function fromFrameworkError({ status, cause }: FrameworkError, request: FastifyRequest): ApiError {
  switch (status) {
    case 400:
      return isBodyError(cause, request)
        ? invalidBody(cause)
        : new ApiError(400, 'invalid_query', 'Os parâmetros da consulta são inválidos.');
    case 401:
      return unauthorized();
    case 404:
      return new ApiError(404, 'not_found', 'Rota não encontrada.');
    case 413:
      return new ApiError(413, 'payload_too_large', 'O corpo da requisição passa do tamanho máximo permitido.');
    case 415:
      return new ApiError(415, 'unsupported_media_type', 'O corpo da requisição precisa ser application/json.');
    default:
      return status >= 500
        ? new ApiError(500, 'internal_error', 'Erro interno.')
        : new ApiError(status, 'invalid_query', 'Requisição inválida.');
  }
}

@Catch()
export class ErrorEnvelopeFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();
    const error = this.toApiError(exception, request);
    if (reply.sent) {
      return;
    }
    void reply.status(error.status).headers(error.headers).send(error.toEnvelope());
  }

  private toApiError(exception: unknown, request: FastifyRequest): ApiError {
    if (exception instanceof ApiError) {
      return exception;
    }
    if (exception instanceof DependencyUnavailableError) {
      this.logger.warn(
        { dependency: exception.dependency, err: (exception.reason as Error).message, route: request.routeOptions.url },
        'request failed because a dependency is unavailable',
      );
      return serviceUnavailable();
    }
    const frameworkError = asFrameworkError(exception);
    if (frameworkError !== undefined) {
      const error = fromFrameworkError(frameworkError, request);
      if (error.status >= 500) {
        this.logger.error({ err: exception, route: request.routeOptions.url }, 'unexpected framework error');
      }
      return error;
    }
    this.logger.error({ err: exception, route: request.routeOptions.url }, 'unexpected error');
    return new ApiError(500, 'internal_error', 'Erro interno.');
  }
}
