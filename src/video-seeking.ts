export function getVideoSeekLimit({
  completed,
  durationSeconds,
  watchedUntilSeconds,
}: {
  completed: boolean;
  durationSeconds: number;
  watchedUntilSeconds: number;
}) {
  const duration = Number.isFinite(durationSeconds) ? Math.max(0, durationSeconds) : 0;
  if (completed) return duration;
  const watchedUntil = Number.isFinite(watchedUntilSeconds) ? Math.max(0, watchedUntilSeconds) : 0;
  return Math.min(duration, watchedUntil);
}

export function clampVideoSeekTarget(positionSeconds: number, limitSeconds: number) {
  const limit = Number.isFinite(limitSeconds) ? Math.max(0, limitSeconds) : 0;
  const position = Number.isFinite(positionSeconds) ? positionSeconds : 0;
  return Math.min(limit, Math.max(0, position));
}
