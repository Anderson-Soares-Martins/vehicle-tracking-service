import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { type OsrmAnswer, type RouteFeature, toRouteFeature } from './route-feature.ts';
import { candidateLoops, cities } from './waypoints.ts';

const { values } = parseArgs({ options: { raw: { type: 'string' }, out: { type: 'string' } } });
if (values.raw === undefined || values.out === undefined) {
  process.stderr.write('usage: node simulator/routes/build-routes.ts --raw <directory with the OSRM answers> --out <routes.geojson>\n');
  process.exit(1);
}
const rawDirectory = values.raw;

const features: RouteFeature[] = [];
for (const city of cities) {
  for (const [index, stops] of candidateLoops(city).entries()) {
    const routeId = `${city.id}-${String(index).padStart(2, '0')}`;
    const path = join(rawDirectory, `${routeId}.json`);
    const answer = JSON.parse(readFileSync(path, 'utf8')) as OsrmAnswer;
    const fetchedAt = statSync(path).mtime.toISOString().slice(0, 10);
    const check = toRouteFeature(answer, city, routeId, stops, fetchedAt);
    if (check.ok) {
      features.push(check.feature);
    } else {
      process.stdout.write(`${routeId} left out: ${check.reason}\n`);
    }
  }
}
writeFileSync(values.out, `${JSON.stringify({ type: 'FeatureCollection', features })}\n`);
process.stdout.write(`${String(features.length)} routes written to ${values.out}\n`);
