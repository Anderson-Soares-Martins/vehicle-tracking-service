import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { candidateLoops, cities } from './waypoints.ts';

const osrmRouteUrl = 'https://router.project-osrm.org/route/v1/driving';
const intervalBetweenRequestsMs = 1_000;

const { values } = parseArgs({ options: { out: { type: 'string' } } });
if (values.out === undefined) {
  process.stderr.write('usage: node simulator/routes/fetch-routes.ts --out <directory for the raw OSRM answers>\n');
  process.exit(1);
}
const outDirectory = values.out;
mkdirSync(outDirectory, { recursive: true });

for (const city of cities) {
  for (const [index, loop] of candidateLoops(city).entries()) {
    const coordinates = loop.map(([lat, lng]) => `${lng.toFixed(6)},${lat.toFixed(6)}`).join(';');
    const response = await fetch(`${osrmRouteUrl}/${coordinates}?overview=full&geometries=geojson&steps=false`, {
      headers: { 'user-agent': 'vehicle-tracking-route-fetch/1.0' },
    });
    const body = await response.text();
    if (!response.ok) {
      process.stderr.write(`OSRM answered ${String(response.status)} for ${city.id} route ${String(index)}: ${body.slice(0, 200)}\n`);
      process.exit(1);
    }
    writeFileSync(join(outDirectory, `${city.id}-${String(index).padStart(2, '0')}.json`), body);
    process.stdout.write(`${city.id} route ${String(index)} saved\n`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, intervalBetweenRequestsMs));
  }
}
