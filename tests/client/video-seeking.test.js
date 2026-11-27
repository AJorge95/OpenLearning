import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { clampVideoSeekTarget, getVideoSeekLimit } from '../../src/video-seeking.ts';

const playerSource = fs.readFileSync(new URL('../../src/pages-learner.tsx', import.meta.url), 'utf8');

test('completed lessons can seek across the entire video while incomplete lessons stop at verified coverage', () => {
  assert.equal(getVideoSeekLimit({ completed: true, durationSeconds: 120, watchedUntilSeconds: 18 }), 120);
  assert.equal(getVideoSeekLimit({ completed: false, durationSeconds: 120, watchedUntilSeconds: 45 }), 45);
  assert.equal(getVideoSeekLimit({ completed: false, durationSeconds: 30, watchedUntilSeconds: 45 }), 30);
});

test('timeline targets clamp to valid video positions and the lesson seek limit', () => {
  assert.equal(clampVideoSeekTarget(-4, 20), 0);
  assert.equal(clampVideoSeekTarget(12.5, 20), 12.5);
  assert.equal(clampVideoSeekTarget(35, 20), 20);
});

test('learner timeline is accessible and commits both pointer and keyboard seeks', () => {
  assert.match(playerSource, /const watchTrackingActive = watchRequired && !current\?\.completed/);
  assert.match(playerSource, /className="video-seek-slider"[\s\S]*?type="range"[\s\S]*?aria-label="Video timeline"/);
  assert.match(playerSource, /onPointerDown=\{beginVideoSeek\}/);
  assert.match(playerSource, /onPointerUp=\{commitVideoSeek\}/);
  assert.match(playerSource, /onKeyDown=\{\(event\) => \{[\s\S]*?beginVideoSeek\(\)/);
  assert.match(playerSource, /onKeyUp=\{commitVideoSeek\}/);
  assert.match(playerSource, /Seekable through \$\{videoClock\(seekLimitSeconds\)\}/);
  assert.match(playerSource, /watch-progress\/seek/);
});
