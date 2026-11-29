function calculateUniqueWatchedSeconds(events) {
  const intervals = [];
  let previous = null;

  for (const event of events) {
    if (event.event_type === 'PLAY') {
      previous = event;
      continue;
    }

    if (event.event_type !== 'HEARTBEAT') {
      previous = null;
      continue;
    }

    if (previous) {
      const elapsed = (new Date(event.server_ts) - new Date(previous.server_ts)) / 1000;
      const start = Number(previous.position_seconds);
      const end = Number(event.position_seconds);
      const rate = Math.min(Number(previous.playback_rate), Number(event.playback_rate));
      const maximumAdvance = elapsed * rate + 2;
      if (elapsed > 0 && elapsed <= 20 && end > start && end - start <= maximumAdvance) {
        intervals.push([Math.floor(start), Math.floor(end)]);
      }
    }
    previous = event;
  }

  intervals.sort((left, right) => left[0] - right[0]);
  let watchedSeconds = 0;
  let rangeStart = null;
  let rangeEnd = null;

  for (const [start, end] of intervals) {
    if (rangeStart === null) {
      rangeStart = start;
      rangeEnd = end;
    } else if (start <= rangeEnd) {
      rangeEnd = Math.max(rangeEnd, end);
    } else {
      watchedSeconds += rangeEnd - rangeStart;
      rangeStart = start;
      rangeEnd = end;
    }
  }
  if (rangeStart !== null) watchedSeconds += rangeEnd - rangeStart;
  return watchedSeconds;
}

function hasVideoEnded(events) {
  return events.some((event) => event.event_type === 'ENDED');
}

module.exports = { calculateUniqueWatchedSeconds, hasVideoEnded };
