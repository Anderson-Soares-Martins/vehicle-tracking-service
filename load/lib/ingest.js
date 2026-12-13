import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { apiUrl } from './fleet.js';

const accepted = new Counter('positions_accepted');
const duplicates = new Counter('positions_duplicate');
const rejected = new Counter('positions_rejected');
const notAccepted = new Counter('positions_not_accepted');

const ingestUrl = `${apiUrl}/v1/positions`;

export function ingestRequest(device, body) {
  return {
    method: 'POST',
    url: ingestUrl,
    body,
    params: {
      headers: { authorization: `Bearer ${device.deviceToken}`, 'content-type': 'application/json' },
      tags: { name: 'POST /v1/positions' },
      timeout: '30s',
    },
  };
}

export function recordOutcome(response, positionCount) {
  const ok = check(response, { 'status is 202': (r) => r.status === 202 });
  if (!ok) {
    notAccepted.add(positionCount);
    return;
  }
  const outcome = response.json();
  accepted.add(outcome.accepted);
  duplicates.add(outcome.duplicates);
  rejected.add(outcome.rejected.length);
}

export function postBatch(device, body, positionCount) {
  const request = ingestRequest(device, body);
  const response = http.post(request.url, request.body, request.params);
  recordOutcome(response, positionCount);
  return response;
}

export const ingestThresholds = {
  checks: ['rate==1'],
  positions_duplicate: ['count==0'],
  positions_rejected: ['count==0'],
  positions_not_accepted: ['count==0'],
};
