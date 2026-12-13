export function createBreakpointGuard({
  startRate,
  endRate,
  rampSeconds,
  abortQueue,
  everySeconds = 5,
  slowShare = 0.01,
  slowWindowsToAbort = 3,
  acceptedFloor = 0.9,
  shortWindowsToAbort = 6,
  judgeAcceptedAfterSeconds = 30,
}) {
  const rampRate = (elapsedSeconds) => startRate + ((endRate - startRate) * Math.min(Math.max(elapsedSeconds, 0), rampSeconds)) / rampSeconds;
  let previous;
  let slowWindows = 0;
  let shortWindows = 0;
  let lastShort;

  return ({ elapsedSeconds, history, acceptedTotal, under150Total }) => {
    if (history > abortQueue) {
      return `history queue at ${String(history)}, above ${String(abortQueue)}: the worker is not keeping up`;
    }
    if (acceptedTotal === undefined || under150Total === undefined) {
      return null;
    }
    if (previous !== undefined && elapsedSeconds > previous.elapsedSeconds) {
      const accepted = acceptedTotal - previous.acceptedTotal;
      if (accepted > 0) {
        const slow = accepted - (under150Total - previous.under150Total);
        slowWindows = slow / accepted > slowShare ? slowWindows + 1 : 0;
      }
      if (previous.elapsedSeconds >= judgeAcceptedAfterSeconds) {
        const acceptedRate = accepted / (elapsedSeconds - previous.elapsedSeconds);
        const targetRate = rampRate((previous.elapsedSeconds + elapsedSeconds) / 2);
        const short = acceptedRate < acceptedFloor * targetRate;
        shortWindows = short ? shortWindows + 1 : 0;
        lastShort = short ? { acceptedRate, targetRate } : undefined;
      }
    }
    previous = { elapsedSeconds, acceptedTotal, under150Total };
    if (slowWindows >= slowWindowsToAbort) {
      return `more than ${String(slowShare * 100)}% of ingest requests above 150 ms for ${String(slowWindowsToAbort * everySeconds)} s`;
    }
    if (shortWindows >= shortWindowsToAbort && lastShort !== undefined) {
      return `accepted ${String(Math.round(lastShort.acceptedRate))}/s, below ${String(acceptedFloor * 100)}% of the ramp rate ${String(Math.round(lastShort.targetRate))}/s, for ${String(shortWindowsToAbort * everySeconds)} s`;
    }
    return null;
  };
}
