import { identifierPattern } from '../../domain/registry.js';

const identifier = { type: 'string', minLength: 1, maxLength: 64, pattern: identifierPattern } as const;

export const maxPositionsPerBatch = 500;

export const positionBatchSchema = {
  type: 'object',
  required: ['vehicleId', 'positions'],
  properties: {
    vehicleId: identifier,
    positions: {
      type: 'array',
      minItems: 1,
      maxItems: maxPositionsPerBatch,
      items: {
        type: 'object',
        required: ['lat', 'lng', 'speedKmh', 'heading', 'recordedAt'],
        properties: {
          lat: { type: 'number' },
          lng: { type: 'number' },
          speedKmh: { type: 'number' },
          heading: { type: 'number' },
          recordedAt: { type: 'string' },
        },
      },
    },
  },
} as const;
