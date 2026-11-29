const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateUniqueWatchedSeconds, hasVideoEnded } = require('./video-progress');

function event(type, position, seconds, playbackRate = 1) {
  return {
    event_type: type,
    position_seconds: position,
    playback_rate: playbackRate,
    server_ts: new Date(seconds * 1000).toISOString(),
  };
}

test('counts plausible playback intervals only once', () => {
  const events = [
    event('PLAY', 0, 0),
    event('HEARTBEAT', 10, 10),
    event('HEARTBEAT', 20, 20),
    event('SEEK', 80, 21),
    event('PLAY', 80, 22),
    event('HEARTBEAT', 90, 32),
  ];

  assert.equal(calculateUniqueWatchedSeconds(events), 30);
});

test('does not count skipped or implausible playback intervals', () => {
  const events = [
    event('PLAY', 0, 0),
    event('HEARTBEAT', 10, 10),
    event('HEARTBEAT', 50, 20),
    event('HEARTBEAT', 60, 50),
  ];

  assert.equal(calculateUniqueWatchedSeconds(events), 10);
});

test('respects playback speed and merges overlapping replays', () => {
  const events = [
    event('PLAY', 0, 0, 2),
    event('HEARTBEAT', 20, 10, 2),
    event('SEEK', 5, 11),
    event('PLAY', 5, 12),
    event('HEARTBEAT', 15, 22),
  ];

  assert.equal(calculateUniqueWatchedSeconds(events), 20);
});

test('recognizes the video end event without imposing a watch-time threshold', () => {
  assert.equal(hasVideoEnded([event('HEARTBEAT', 10, 10)]), false);
  assert.equal(hasVideoEnded([event('ENDED', 10, 10)]), true);
});
