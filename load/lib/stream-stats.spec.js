import { describe, expect, it } from 'vitest';
import { createLatencyHistogram, eventStreamSplitter, fleetOfMessage, freshPositions, gatewayFor, mergeHistograms, messageType, summarizeHistogram } from './stream-stats.js';

describe('latency histogram', () => {
  it('summarizes counts in 1 ms buckets with nearest-rank percentiles', () => {
    const histogram = createLatencyHistogram(1_000);
    for (const value of [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]) {
      histogram.record(value);
    }

    expect(summarizeHistogram(histogram.buckets)).toEqual({ count: 10, p50: 50, p95: 100, p99: 100, max: 100, overflow: 0 });
  });

  it('clamps negative values to 0, counts values above the range as overflow and merges histograms', () => {
    const left = createLatencyHistogram(100);
    const right = createLatencyHistogram(100);
    left.record(-5);
    left.record(7.6);
    right.record(250);

    const merged = mergeHistograms([left.buckets, right.buckets]);

    expect(summarizeHistogram(merged)).toEqual({ count: 3, p50: 8, p95: 101, p99: 101, max: 101, overflow: 1 });
  });

  it('answers nulls for an empty histogram', () => {
    expect(summarizeHistogram(createLatencyHistogram(10).buckets)).toEqual({ count: 0, p50: null, p95: null, p99: null, max: null, overflow: 0 });
  });
});

describe('eventStreamSplitter', () => {
  it('returns the data of complete events across chunk boundaries and counts comment-only blocks', () => {
    const split = eventStreamSplitter();

    expect(split('data: {"a":1}\n\n: heart')).toEqual({ events: ['{"a":1}'], comments: 0 });
    expect(split('beat\n\ndata: {"b"')).toEqual({ events: [], comments: 1 });
    expect(split(':2}\n\n')).toEqual({ events: ['{"b":2}'], comments: 0 });
  });
});

describe('fleetOfMessage', () => {
  it('reads the fleetId of a server message without parsing the rest', () => {
    expect(fleetOfMessage('{"type":"position","vehicleId":"V1","fleetId":"SIM03","recordedAt":"x"}')).toBe('SIM03');
    expect(fleetOfMessage('{"type":"snapshot","fleetIds":["SIM03"],"vehicles":[]}')).toBeUndefined();
  });
});

describe('freshPositions', () => {
  it('returns only positions newer than the last one seen for each vehicle and remembers them', () => {
    const seen = new Map();
    const first = freshPositions(seen, [
      { vehicleId: 'V1', recordedAt: '2026-12-13T10:00:00.000Z' },
      { vehicleId: 'V2', recordedAt: '2026-12-13T10:00:01.000Z' },
    ]);
    const second = freshPositions(seen, [
      { vehicleId: 'V1', recordedAt: '2026-12-13T10:00:00.000Z' },
      { vehicleId: 'V2', recordedAt: '2026-12-13T10:00:06.000Z' },
    ]);

    expect(first.map((vehicle) => vehicle.vehicleId)).toEqual(['V1', 'V2']);
    expect(second).toEqual([{ vehicleId: 'V2', recordedAtMs: Date.parse('2026-12-13T10:00:06.000Z') }]);
  });
});

describe('messageType', () => {
  it('reads the type of a server message', () => {
    expect(messageType('{"type":"vehicle_offline","vehicleId":"V1","fleetId":"SIM01"}')).toBe('vehicle_offline');
  });
});

describe('gatewayFor', () => {
  it('hands each gateway whole rounds of fleets, so every gateway serves every fleet', () => {
    const gateways = ['http://10.0.0.2:3000', 'http://10.0.0.3:3000'];
    const assigned = Array.from({ length: 40 }, (_unused, index) => ({ fleet: index % 10, gateway: gatewayFor(index, 10, gateways) }));

    for (const gateway of gateways) {
      const mine = assigned.filter((entry) => entry.gateway === gateway);
      expect(mine).toHaveLength(20);
      expect(new Set(mine.map((entry) => entry.fleet)).size).toBe(10);
    }
  });

  it('uses the only gateway there is', () => {
    expect(gatewayFor(7, 10, ['http://gateway:3000'])).toBe('http://gateway:3000');
  });
});
