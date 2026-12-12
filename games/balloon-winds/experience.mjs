import {createMoveHandle} from '../../runtime/move-handle.mjs';
import {RECOVERY_MS} from '../../runtime/presentation.mjs';
import {createGameLanguage,scoreUnit} from '../../runtime/game-language.mjs';
import {applyCopy} from '../../runtime/apply-copy.mjs';
import {mountControlGuide} from '../../runtime/control-guide.mjs';
import {mountGameRecords} from '../../runtime/game-records.mjs';
import {createPixelText} from '../../runtime/pixel-text.mjs';
import {ScreenFlight, MIN_VIEW, same, signedWind, flightOptions} from './core.mjs';
import {boardLayout, placeClouds, placeCoordinatePins, balloonScale, CLOUD_W, CLOUD_H, PIN_W, PIN_H} from './layout.mjs';
import {difficultyAt, ROUND_MS} from './difficulty.mjs';
import {drawRuleArt, flightDuration, hoveringCloud, loadMotion, makeScene, motionSample, MISS_MS} from './scene.mjs';

const bestKey = 'braingames.balloon-winds.best.v2';
const MAX_FRAME_GAP_MS = 250;
const coordinates = ({x, y}) => '(' + Math.round(x) + ',' + Math.round(y) + ')';
const at = (element, x, y) => {
  const left = Math.round(x) + 'px', top = Math.round(y) + 'px';
  if (element.style.left !== left) element.style.left = left;
  if (element.style.top !== top) element.style.top = top;
};
const setText = (element, value) => { if (element.textContent !== value) element.textContent = value; };
const hide = (element, value) => { if (element.hidden !== value) element.hidden = value; };
const seed = () => crypto.getRandomValues(new Uint32Array(1))[0];

async function source(file) {
  const response = await fetch(new URL(file, import.meta.url));
  if (!response.ok) throw Error('摘星文件加载失败 ' + file);
  return response.text();
}

export function mountGame(host, options) {
  const language=createGameLanguage('balloon-winds',options);
  const shadow = host.attachShadow({mode: 'open'});
  const style = document.createElement('style');
  const root = document.createElement('main');
  root.className = 'stage';
  root.style.setProperty('--pin-width', PIN_W + 'px');
  root.style.setProperty('--pin-height', PIN_H + 'px');
  shadow.append(style, root);
  const $ = id => root.querySelector('#' + id);
  const errors = [];
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const font = new FontFace('Whale Wind Pixel', options.ui ? options.ui.fontBytes :
    'url("' + new URL('./ui/song-subset.ttf', import.meta.url).href + '")');
  let records;
  let art, scene, pixelText, session, hold, observer, flight, drag, missStart = null;
  let saved = options.checkpoint;
  let places = new Map(), visualPlaces = new Map(), buttons = [];
  let width = 0, height = 0, small = false, ready = false, disposed = false, pending = false;
  let presented = false, frozen = false, recovery = 0, raf = null, last = null;
  let canReplay = true, canRandom = Boolean(options.canRandom), best = 0;
  let answerSince = null, clock = 0, lastPaint = 0, batchAt = 0, batchSerial = 0;
  let board, control, offset = saved?.offset ?? {x: 0, y: 0};
  const frame = () => board.frame(session.state.position, session.state.target, drag?.draft ?? offset);
  const mix = (a, b, t) => ({x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t});

  function playing() { return Boolean(session?.state.hearts || missStart !== null); }
  function available() {
    return Boolean(session?.state.hearts && presented && !frozen && !small && !recovery &&
      !flight && !drag && missStart === null && !errors.length);
  }

  function updateInputs() {
    if (!ready) return;
    const blocked = !available();
    for (const button of buttons) {
      button.disabled = !presented || frozen || small;
      button.setAttribute('aria-disabled', String(blocked || button.hasAttribute('data-unavailable')));
    }
    hide($('undo'), !control || !playing() || !presented || frozen || Boolean(flight || drag));
    $('undo').disabled = blocked;
    hide($('pilot'), !playing() || !presented || frozen || Boolean(flight));
    $('pilot').disabled = !presented || frozen || small;
    $('pilot').setAttribute('aria-disabled', String(!available()));
    hide($('resume'), !playing() || presented || !frozen);
    $('start').disabled = $('replay').disabled = !presented || small || !canReplay || pending;
    hide($('random'), !canRandom);
    $('random').disabled = !presented || small || pending;
  }

  function view() {
    if (errors.length) return 'error';
    if (!ready) return 'loading';
    if (!session && !saved) return 'welcome';
    if (session && !playing()) return 'finished';
    return presented ? 'playing' : 'paused';
  }

  function redraw() {
    if (!ready || small) return;
    const currentView = view();
    hide($('welcome'), currentView !== 'welcome');
    hide($('result'), currentView !== 'finished');
    hide($('error'), currentView !== 'error');
    const showScene = currentView === 'playing' || currentView === 'paused';
    hide($('clouds'), !showScene);
    hide($('lobby'), showScene);
    hide($('heat'), !showScene);
    hide($('flight-status'), !showScene);
    if (!showScene || !session) {
      scene.clear();
      const card = currentView === 'welcome' || currentView === 'finished';
      hide($('companion'), !card);
      if (card) scene.drawLobby($('companion'), currentView === 'finished');
      for (const id of ['current', 'target', 'tip', 'pilot', 'resume']) hide($(id), true);
      if (currentView === 'finished') {
        setText($('score'), String(session.state.stars));
        setText($('best-value'), String(best));
        if(language.id==='en'){
          setText($('unit'),scoreUnit(language.game,session.state.stars));
          setText(root.querySelector('.best-score > span'),scoreUnit(language.game,best));
        }
      }
      return;
    }

    const state = session.state;
    options.onPracticeScore?.(state.stars);
    const start = frame();
    let target = start.target;
    const actorScale = balloonScale(width, height);
    let sample, current = state.position;
    if (flight) {
      const end = flight.hit ? {position: target, target} :
        board.frame(flight.to, state.target, board.pan(offset, flight.to, state.target));
      sample = motionSample(art, {...flight, from: start.position,
        to: end.position, wind: board.vector(flight.wind)});
      current = mix(flight.from, flight.to, sample.progress);
      target = mix(target, end.target, sample.progress);
    }
    const point = sample?.position ?? start.position;
    const animate = !reduced.matches;
    visualPlaces = new Map(state.clouds.map(wind => [
      wind.id, hoveringCloud(places.get(wind.id), wind.id, clock, clock - batchAt, animate),
    ]));
    const collected = Boolean(sample?.atTarget && flight.hit);
    const pins = placeCoordinatePins(point, target, width, actorScale);
    if (collected) pins.current.x = point.x;
    scene.paint(state, visualPlaces, {flight, sample, position: point, target, pins, collected, actorScale, clock, animate,
      missAge: missStart === null ? null : clock - missStart, dragging: Boolean(drag)});
    for (const button of buttons) {
      // Keep the launched cloud's hit region until landing, when the controls are rebuilt.
      const launched = button.dataset.wind === flight?.id;
      const cloud = launched ? flight.cloudAt : visualPlaces.get(button.dataset.wind);
      at(button, cloud.x, cloud.y);
      const opacity = launched ? '0' : String(Math.round(cloud.opacity * 100) / 100);
      if (button.style.opacity !== opacity) button.style.opacity = opacity;
    }
    setText($('current'), coordinates(current));
    setText($('target'), coordinates(state.target));
    const heat = String(Math.ceil(100 * state.remainingMs / ROUND_MS));
    if ($('heat').getAttribute('aria-valuenow') !== heat) $('heat').setAttribute('aria-valuenow', heat);
    setText($('flight-status'), language.text('hearts','{count} 颗心').replace('{count}',state.hearts));
    at($('current'), pins.current.x, pins.current.y);
    at($('target'), pins.target.x, pins.target.y);
    hide($('target'), collected);
    hide($('current'), false);
    const pilot = scene.pilotAt(point, actorScale);
    at($('pilot'), pilot.x, pilot.y);
    at($('resume'), pilot.x, pilot.y);

    const tip = state.loss === 'timeout' ? language.game.feedback.cold : state.loss === 'wind' ? language.game.feedback.spent : '';
    hide($('tip'), !tip || !presented || Boolean(flight || drag));
    if (!$('tip').hidden) {
      setText($('tip'), tip);
      const tipX = Math.max(76, Math.min(width - 76, point.x));
      at($('tip'), tipX, point.y + 72 < height - 13 ? point.y + 72 : point.y - 68);
    }
  }

  function rebuildClouds() {
    const state = session.state;
    if (batchSerial !== state.serial) {
      batchSerial = state.serial;
      batchAt = clock;
    }
    offset = board.pan(offset, state.position, state.target);
    const {position, target} = frame();
    const moves = flightOptions(state);
    const stranded = !state.loss && moves.length > 0 && !moves.some(move => move.add || move.subtract);
    const hasHistory = Boolean(state.history?.length);
    control = null;
    if (hasHistory || stranded) {
      const undo = $('undo');
      const {feedback} = language.game;
      const label = !stranded ? feedback.undo : hasHistory ? feedback.stranded : feedback.redeal;
      setText(undo, label);
      if (stranded) setText($('announce'), label);
      undo.toggleAttribute('data-stranded', stranded);
      const compact = stranded && width < 450;
      undo.toggleAttribute('data-narrow', compact);
      const w = !stranded ? 78 : compact ? 90 : 150;
      control = {x: position.x < width / 2 ? width - w / 2 - 4 : w / 2 + 4,
        y: compact ? 34 : 25, w, h: compact ? 64 : 44};
      at(undo, control.x, control.y);
    }
    places = placeClouds(width, height, {...state, position, target, control}, places);
    buttons = state.clouds.map((wind, index) => {
      const {add, subtract} = moves[index];
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cloud';
      button.dataset.wind = wind.id;
      button.tabIndex = -1;
      button.textContent = coordinates(wind);
      const copy = language.game.feedback;
      const hint = add && subtract ? '' : add ? copy.onlyAdd : subtract ? copy.onlySubtract : copy.unavailable;
      if (hint) button.dataset.hint = hint;
      button.toggleAttribute('data-unavailable', !add && !subtract);
      button.title = hint || copy.controls;
      button.setAttribute('aria-label', language.text('cloud','点云 {point}').replace('{point}',coordinates(wind)) + ' ' + button.title);
      const choose = direction => {
        if (direction === 1 ? add : subtract) launch(wind, direction);
        else if (available()) {
          setText($('announce'), hint);
          if (!reduced.matches) button.animate([{backgroundColor: '#ffe6ae'}, {backgroundColor: 'transparent'}], 320);
        }
      };
      button.style.width = CLOUD_W + 'px';
      button.style.height = CLOUD_H + 'px';
      button.addEventListener('click', event => {
        if (event.detail > 0) choose(1);
      });
      button.addEventListener('auxclick', event => {
        if (event.button !== 2) return;
        event.preventDefault();
        choose(-1);
      });
      return button;
    });
    $('clouds').replaceChildren(...buttons);
    updateInputs();
  }

  function newFlight(wind, direction, elapsed = 0) {
    const to = session.endpoint(wind.id, direction);
    if (!to) return null;
    return {id: wind.id, direction, wind: signedWind(wind, direction), from: {...session.state.position},
      to, hit: same(to, session.state.target), cloudAt: visualPlaces.get(wind.id), elapsed};
  }

  function launch(wind, direction) {
    if (!available() || hold.isPressed()) return;
    if (countAnswer()) { redraw(); return; }
    flight = newFlight(wind, direction);
    answerSince = null;
    setText($('announce'), direction === 1 ? language.game.feedback.add : language.game.feedback.subtract);
    updateInputs();
    redraw();
    schedule();
  }

  function beginDrag() {
    if (!available()) return;
    if (countAnswer()) { redraw(); return; }
    answerSince = null;
    const origin = offset;
    drag = {origin, draft: origin};
    $('pilot').setAttribute('data-dragging', '');
    updateInputs();
    redraw();
    schedule();
  }

  function movedPoint(dx, dy) {
    return board.pan({x: drag.origin.x + dx, y: drag.origin.y + dy}, session.state.position, session.state.target);
  }

  function moveDrag(dx, dy) {
    if (!drag) return;
    drag.draft = movedPoint(dx, dy);
    schedule();
  }

  function applyLanguage(){
    language.apply(root);
    applyCopy(root, {'#start': language.game.start, '#unit': language.game.resultUnit, '#wind-goal': language.game.ruleNote});
    mountControlGuide(root,language.game,language.shared);
    $('pilot').title = language.shared.moveHint;
    $('pilot').setAttribute('aria-label', language.shared.moveHint);
    $('resume').title = language.shared.freezeHint;
    $('resume').setAttribute('aria-label', language.shared.freezeHint);
    records?.setCopy(language.shared);
  }
  function decisionContext(point = session.state.position) {
    const state = session.state;
    return {level: difficultyAt(state.stars).stage, responseMs: ROUND_MS - state.remainingMs,
      puzzle: state.serial, x: point.x, y: point.y, targetX: state.target.x, targetY: state.target.y};
  }

  function endDrag(active, dx, dy) {
    if (!active || !drag) return;
    offset = movedPoint(dx, dy);
    drag = null;
    $('pilot').removeAttribute('data-dragging');
    rebuildClouds();
    armAnswer();
    redraw();
  }

  function undoMove() {
    if (!available() || hold.isPressed()) return;
    if (countAnswer()) { redraw(); return; }
    const context = decisionContext();
    if (!session.undo()) return;
    options.onPracticeDecision?.({...context, outcome: context.puzzle === session.state.serial ? 'undo' : 'redeal'});
    setText($('announce'), language.game.feedback.landed.replace('{point}', coordinates(session.state.position)));
    rebuildClouds();
    redraw();
    schedule();
  }

  function cancelDrag() {
    if (!drag) return;
    drag = null;
    $('pilot').removeAttribute('data-dragging');
    updateInputs();
    armAnswer();
    redraw();
  }

  function schedule() {
    if (raf === null && presented && !frozen && !small && !disposed && !errors.length && playing()) {
      raf = requestAnimationFrame(tick);
    }
  }

  function stop() {
    if (raf !== null) cancelAnimationFrame(raf);
    raf = null;
    last = null;
    answerSince = null;
  }

  function settleBest() {
    options.onPracticeResult?.({score: session.state.stars, level: difficultyAt(session.state.stars).stage});
    if (session.state.stars <= best) return;
    best = records.saveScore(bestKey, session.state.stars);
  }

  function armAnswer(now = performance.now()) {
    answerSince = available() ? now : null;
  }

  function showLoss() {
    missStart = clock;
    answerSince = null;
    hold?.cancel({untilRelease: true});
    rebuildClouds();
    const message = session.state.loss === 'timeout' ? language.game.feedback.timeout : language.game.feedback.empty;
    setText($('announce'), message);
  }

  function recoverFromLongFrame(now) {
    if (last === null || now - last <= MAX_FRAME_GAP_MS) return false;
    recovery = now + RECOVERY_MS;
    last = null;
    answerSince = null;
    updateInputs();
    schedule();
    return true;
  }

  function countAnswer(now = performance.now()) {
    if (recoverFromLongFrame(now)) return true;
    const elapsed = answerSince === null ? 0 : Math.max(0, now - answerSince);
    answerSince = Math.max(now, answerSince ?? now);
    if (!session.elapse(elapsed)) return false;
    options.onPracticeDecision?.({...decisionContext(), outcome: 'timeout', responseMs: null});
    showLoss();
    return true;
  }

  function tick(now) {
    raf = null;
    try {
      if (recovery && now < recovery) { schedule(); return; }
      if (recovery) { recovery = 0; last = null; updateInputs(); armAnswer(now); }
      if (recoverFromLongFrame(now)) return;
      const dt = last === null ? 0 : Math.min(85, now - last);
      last = now;
      clock += dt;
      let changed = available() && countAnswer(now);
      if (flight) {
        flight.elapsed += dt;
        if (flight.elapsed >= flightDuration(art, flight.hit)) {
          const context = options.onPracticeDecision && decisionContext(flight.to);
          offset = board.pan(offset, flight.to, session.state.target);
          const result = session.land(flight.id, flight.direction);
          if (context) options.onPracticeDecision({...context, outcome: result, wind: flight.id,
            direction: flight.direction, windX: flight.wind.x, windY: flight.wind.y});
          flight = null;
          if (result === 'miss') showLoss();
          else {
            const point = coordinates(session.state.position);
            setText($('announce'), result === 'star' ? language.game.feedback.star.replace('{point}', point) : language.game.feedback.landed.replace('{point}', point));
            rebuildClouds();
            armAnswer();
          }
          changed = true;
        }
      }
      if (missStart !== null && clock - missStart >= MISS_MS) {
        missStart = null;
        if (session.state.hearts) {
          session.afterLoss();
          rebuildClouds();
          armAnswer();
        } else settleBest();
        updateInputs();
        options.onViewChange();
        changed = true;
      }
      if (changed || now - lastPaint >= 31) {
        redraw();
        if (changed && !playing() && !$('replay').disabled) $('replay').focus({preventScroll: true});
        lastPaint = now;
      }
      schedule();
      if (raf === null) last = null;
    } catch (error) { fail(error); }
  }

  function restore() {
    if (saved.version !== 2) throw Error('摘星存档版本无效');
    session = new ScreenFlight({saved: saved.session});
    if (saved.missAge !== null) {
      if (!(saved.missAge >= 0 && saved.missAge < MISS_MS)) throw Error('摘星失手进度无效');
      missStart = clock - saved.missAge;
    }
    rebuildClouds();
    redraw();
    if (saved.flight) {
      const {id, direction, elapsed} = saved.flight;
      const wind = session.state.clouds.find(candidate => candidate.id === id);
      if (wind) {
        if (!(elapsed >= 0 && elapsed < art.end * 1000 / art.fps)) throw Error('摘星飞行进度无效');
        flight = newFlight(wind, direction, elapsed);
      }
    }
    saved = null;
  }

  function fit() {
    const nextWidth = root.clientWidth;
    const nextHeight = root.clientHeight;
    const wasSmall = small;
    const nextSmall = nextWidth < MIN_VIEW.width || nextHeight < MIN_VIEW.height;
    if (nextSmall && available()) countAnswer();
    small = nextSmall;
    root.toggleAttribute('data-small', small);
    root.toggleAttribute('data-compact', nextWidth < 500);
    if (small) {
      hold?.cancel({untilRelease: true});
      stop();
    } else if (width !== nextWidth || height !== nextHeight) {
      hold?.cancel({untilRelease: true});
      width = nextWidth;
      height = nextHeight;
      board = boardLayout(width, height);
      scene.resize(width, height);
      if (saved) restore();
      else if (session) {
        rebuildClouds();
        if (flight) flight.cloudAt = places.get(flight.id);
      }
    }
    if (wasSmall && !small) armAnswer();
    updateInputs();
    redraw();
    schedule();
    options.onViewChange();
  }

  function fail(error) {
    errors.push(error.message);
    hold?.cancel({untilRelease: true});
    stop();
    updateInputs();
    if (ready) redraw();
    options.onViewChange();
    console.error(error);
  }

  function suspend() {
    if (available()) countAnswer();
    presented = false;
    recovery = 0;
    hold?.cancel({untilRelease: true});
    stop();
    pixelText?.suspend();
    updateInputs();
    redraw();
  }

  async function start() {
    if (pending || !ready || small || !canReplay || !['welcome', 'finished'].includes(view())) return;
    pending = true;
    try {
      if (!await options.beforePlay() || !presented || disposed || small) return;
      if (language.selectNext()) applyLanguage();
      offset = {x: 0, y: 0};
      session = new ScreenFlight({seed: seed()});
      flight = null;
      missStart = null;
      places = new Map();
      batchSerial = 0;
      rebuildClouds();
      redraw();
      armAnswer();
      schedule();
      setText($('announce'), '');
      options.onViewChange();
    } catch (error) { fail(error); }
    finally { pending = false; updateInputs(); }
  }

  async function present({resume = true, start: directStart = false} = {}) {
    if (view() === 'welcome' && language.selectNext()) applyLanguage();
    const continuing = playing() && resume && !presented;
    presented = true;
    if (continuing) recovery = performance.now() + RECOVERY_MS;
    pixelText.present();
    if (directStart && view() === 'welcome') await start();
    updateInputs();
    redraw();
    pixelText.flush();
    if (answerSince === null) armAnswer();
    schedule();
  }

  function onMotionChange() { redraw(); schedule(); }

  const initialization = (async () => {
    const [css, html, motion] = await Promise.all([options.ui?.style ?? source('./style.css'),
      options.ui?.markup ?? source('./markup.html'), loadMotion(options), font.load()]);
    if (disposed) { motion.atlas.close?.(); return false; }
    art = motion;
    document.fonts.add(font);
    style.textContent = css;
    root.innerHTML = html;
    applyLanguage();
    records = mountGameRecords(root, '#welcome', '#result');
    records.setCopy(language.shared);
    drawRuleArt($('rule-add'), $('rule-subtract'), art);
    scene = makeScene($('canvas'), art);
    best = records.readScore(bestKey);
    hold = createMoveHandle($('pilot'), {
      canMove: available, onGrab() {}, onActivate: beginDrag, onMove: moveDrag,
      onDrop: endDrag, onCancel: cancelDrag, onTap() {}, onError: fail,
    });
    $('undo').addEventListener('click', undoMove);
    $('resume').addEventListener('click', () => Promise.resolve(options.onResume()).catch(fail));
    for (const id of ['start', 'replay']) $(id).addEventListener('click', () => void start());
    $('random').addEventListener('click', () => {
      if (canRandom && view() === 'finished') Promise.resolve(options.onRandom()).catch(fail);
    });
    $('reload').addEventListener('click', () => Promise.resolve(options.onReload()).catch(fail));
    pixelText = createPixelText(root, {alphaThreshold: 24});
    pixelText.suspend();
    ready = true;
    fit();
    observer = new ResizeObserver(() => { try { fit(); } catch (error) { fail(error); } });
    observer.observe(root);
    reduced.addEventListener('change', onMotionChange);
    return true;
  })().catch(error => { fail(error); return false; });

  return {
    ready: initialization, suspend, present, preview: suspend,
    getRoot: () => root,
    getRunState: () => ({view: view(), hasRound: Boolean(session || saved)}),
    snapshot: () => ({view: view(), ready, presented, viewportBlocked: small, rafPending: raf !== null,
      recovering: Boolean(recovery), relocating: Boolean(drag), flight: flight ? structuredClone(flight) : null,
      miss: missStart !== null, errors: [...errors], session: session ? structuredClone(session.state) : null,
      viewport: {width, height}, best}),
    checkpoint: () => !ready || errors.length ? null : saved ?? (session ? {version: 2, language: language.id,
      session: session.checkpoint(), offset, missAge: missStart === null ? null : clock - missStart,
      flight: flight ? {id: flight.id, direction: flight.direction, elapsed: flight.elapsed} : null} : null),
    setFrozen(value) {
      frozen = value;
      if (value) hold?.cancel({untilRelease: true});
      updateInputs();
    },
    setAvailability(next) { canReplay = next.canReplay; canRandom = next.canRandom; updateInputs(); },
    paintStatic: redraw,
    async dispose() {
      disposed = true;
      stop();
      await initialization;
      observer?.disconnect();
      hold?.dispose();
      pixelText?.dispose();
      document.fonts.delete(font);
      art?.atlas.close?.();
      reduced.removeEventListener('change', onMotionChange);
      shadow.replaceChildren();
    },
  };
}
