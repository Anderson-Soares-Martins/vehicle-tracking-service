export function announceSegments(segments) {
  console.log(JSON.stringify({ event: 'segments', startedAt: Date.now(), segments }));
}
