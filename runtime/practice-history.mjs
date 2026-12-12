import {DECISION_COLUMNS, LEGACY_COLUMNS, PRACTICE_BLOCK_ROWS, traceVersion, FISH_V2_COLUMNS, isPracticeCount, isPracticeId, validPracticeBlock} from './practice-schema.mjs';

function newRoundId() {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), value =>
    value.toString(16).padStart(8, '0')).join('');
}

function restoreTrace(gameId, saved, columns) {
  const {trace, decisions} = saved ?? {};
  if (trace) {
    const {parts, events, partial, rows} = trace;
    const oldFish = gameId === 'fish-leap' && trace.version === 2;
    if ((!oldFish && trace.version !== traceVersion(gameId)) || !isPracticeCount(parts) || !isPracticeCount(events) ||
        typeof partial !== 'boolean' || !Array.isArray(rows) || rows.length > PRACTICE_BLOCK_ROWS ||
        rows.length > events || events - rows.length !== parts * PRACTICE_BLOCK_ROWS ||
        (rows.length && !validPracticeBlock(gameId, {version: trace.version, columns: oldFish ? FISH_V2_COLUMNS : columns, rows, truncated: false}))) {
      throw Error('保存的判定记录无法读取');
    }
    // In v2 a scoop's responseMs meant fish age. Never infer a ready time from it.
    if (oldFish) return {parts, events, partial, rows: rows.map(([at, level, result, age, id, kind, cd]) =>
      [at, level, result, null, id, kind, cd, age, null, null, null, null])};
    return {parts, events, partial, rows: rows.slice()};
  }
  if (decisions && LEGACY_COLUMNS[gameId]) {
    const previous = LEGACY_COLUMNS[gameId];
    if (!validPracticeBlock(gameId, {...decisions, columns: previous}) || decisions.version !== 1) {
      throw Error('保存的判定记录无法读取');
    }
    const rows = decisions.rows.map(row => columns.map(column => row[previous.indexOf(column)] ?? null));
    return {parts: 0, events: rows.length, partial: decisions.truncated, rows};
  }
  return {parts: 0, events: 0, partial: (saved?.activeMs ?? 0) > 0, rows: []};
}

export function createPracticeTracker({gameId, rules, write, writePart, saved, now = () => performance.now(),
  onPracticeStart, getChallengeTarget, onChallengeReached}) {
  if (saved && (!isPracticeId(saved.id) || !Number.isFinite(saved.activeMs) || saved.activeMs < 0 ||
      (saved.challengeScore !== undefined && !isPracticeCount(saved.challengeScore)))) {
    throw Error('保存的练习计时无法读取');
  }
  const columns = DECISION_COLUMNS[gameId];
  const resumedRules = saved?.rules === rules ? rules : null;
  let round = saved ? {id: saved.id, activeMs: saved.activeMs, rules: resumedRules,
    startedAt: isPracticeCount(saved.startedAt) ? saved.startedAt : null} : null;
  let trace = saved && resumedRules !== null ? restoreTrace(gameId, saved, columns) : null;
  let started = null;
  let currentScore = 0;
  let challengeScore = saved?.challengeScore ?? 0;

  const elapsed = () => round.activeMs + (started === null ? 0 : now() - started);

  function flush() {
    if (!trace?.rows.length) return;
    const {rows} = trace;
    const part = trace.parts++;
    trace.rows = [];
    writePart({
      id: round.id, gameId, rules: round.rules, part, first: trace.events - rows.length,
      log: {version: traceVersion(gameId), columns, rows, truncated: false}
    });
  }

  function setPlaying(playing) {
    if (playing) {
      if (started !== null) return;
      if (!round) {
        round = {id: newRoundId(), activeMs: 0, rules, startedAt: Date.now()};
        onPracticeStart?.({id: round.id, gameId});
      }
      trace ??= restoreTrace(gameId, null, columns);
      started = now();
      if (trace.rows.length === PRACTICE_BLOCK_ROWS) flush();
      checkChallenge();
    } else if (started !== null) {
      round.activeMs = elapsed();
      started = null;
    }
  }

  // Scores only increase. Read the target on a score change or explicit recheck,
  // never on every frame of a timed game. The client owns delivery and retries.
  function observeScore(score) {
    if (!round || score === currentScore) return;
    currentScore = score;
    if (started !== null) checkChallenge();
  }

  function checkChallenge() {
    if (!round || !onChallengeReached || !isPracticeCount(currentScore) || currentScore <= challengeScore) return;
    const target = getChallengeTarget(gameId);
    if (!isPracticeCount(target) || target <= challengeScore || currentScore < target) return;
    challengeScore = currentScore;
    onChallengeReached({id: round.id, gameId, score: currentScore});
  }

  function recordDecision(event) {
    if (!round || round.rules !== rules) return;
    trace ??= restoreTrace(gameId, null, columns);
    const row = columns.map(column => {
      const value = column === 'atMs' ? event.atMs ?? elapsed() : event[column];
      return typeof value === 'number' ? Math.round(value) : value ?? null;
    });
    trace.rows.push(row);
    trace.events++;
    if (trace.rows.length === PRACTICE_BLOCK_ROWS) flush();
  }

  function finish({score, level, correct = null, attempts = null}) {
    if (!round) return;
    setPlaying(false);
    flush();
    const record = {
      ...round, gameId, score, level, correct, attempts,
      activeMs: Math.round(round.activeMs), finishedAt: Date.now(),
      trace: trace && round.rules !== null ? {parts: trace.parts, events: trace.events, partial: trace.partial} : null
    };
    clear();
    write(record);
  }

  function clear() {
    round = null;
    started = null;
    trace = null;
    currentScore = challengeScore = 0;
  }

  return {
    setPlaying, observeScore, checkChallenge, recordDecision, finish,
    reset() { flush(); clear(); },
    checkpoint: () => round ? {
      ...round, activeMs: elapsed(),
      ...(challengeScore ? {challengeScore} : {}),
      ...(trace && round.rules !== null ? {trace: {version: traceVersion(gameId), ...trace}} : {})
    } : null
  };
}
