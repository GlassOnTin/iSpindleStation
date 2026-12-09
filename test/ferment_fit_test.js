'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const START_TS = 1796244529;
const LOCKED_OG = 1.09309566;

function loadEngine() {
  const header = fs.readFileSync(path.join(ROOT, 'src/webui.h'), 'utf8');
  const match = header.match(/static const char APP_JS\[\] PROGMEM = R"rawliteral\(([\s\S]*?)\)rawliteral";/);
  assert.ok(match, 'APP_JS raw literal must be present');
  const source = match[1].replace(
    '  window.addEventListener("DOMContentLoaded", () => {',
    '  globalThis.__ferment = { analyseFerment, fitGompertz, gompertzEval, renderActiveView, slotLockedOg, state };\n' +
    '  window.addEventListener("DOMContentLoaded", () => {'
  );
  const context = {
    console,
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { addEventListener: () => {} },
    document: {},
    setInterval: () => {},
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'webui.h:APP_JS' });
  context.__ferment.state.style = 1;
  context.__ferment.context = context;
  return context.__ferment;
}

function readFixture() {
  const csv = fs.readFileSync(path.join(__dirname, 'fixtures/blue-rollover.csv'), 'utf8');
  return csv.trim().split('\n').map(line => {
    const [id, ts, sg, temp, batt, angle] = line.split(',').map(Number);
    return { id, ts, sg, temp, batt, angle };
  });
}

function analyse(engine, points, anchored = true) {
  return engine.analyseFerment(points, anchored ? { fermentStartTs: START_TS, og: LOCKED_OG } : {});
}

function residuals(engine, analysis, points) {
  const gomp = analysis.gompertz;
  assert.ok(gomp, 'a Gompertz fit is required');
  const origin = analysis.timeOriginTs || points[0].ts;
  return points.map(p => engine.gompertzEval(
    gomp.og, gomp.fg, gomp.mu, gomp.lam, (p.ts - origin) / 3600
  ) - p.sg);
}

function rmseMsG(errors) {
  return 1000 * Math.sqrt(errors.reduce((sum, error) => sum + error * error, 0) / errors.length);
}

function report(name, analysis, points, errors) {
  const g = analysis.gompertz;
  console.log(name, JSON.stringify({
    points: points.length,
    og: g.og,
    fg: g.fg,
    mu: g.mu,
    lambda: g.lam,
    firstHour: analysis.hours[0],
    lastHour: analysis.hours[analysis.hours.length - 1],
    rmseMsG: rmseMsG(errors),
  }));
}

const engine = loadEngine();
const full = readFixture();
const retained = full.filter(p => p.ts >= 1796467618);

test('full captured batch fits the observed curve', () => {
  const analysis = analyse(engine, full);
  const errors = residuals(engine, analysis, full);
  report('full-anchored', analysis, full, errors);
  assert.equal(analysis.gompertz.og, LOCKED_OG);
  assert.ok(rmseMsG(errors) <= 1.25, `RMSE ${rmseMsG(errors)} mSG exceeds 1.25 mSG`);
});

test('rollover window retains locked OG, batch time, and an accurate fit', () => {
  const analysis = analyse(engine, retained);
  const errors = residuals(engine, analysis, retained);
  report('retained-anchored', analysis, retained, errors);
  assert.equal(analysis.gompertz.og, LOCKED_OG);
  assert.ok(Math.abs(analysis.hours[0] - (retained[0].ts - START_TS) / 3600) < 1e-9);
  assert.ok(rmseMsG(errors) <= 1.25, `RMSE ${rmseMsG(errors)} mSG exceeds 1.25 mSG`);
});

test('rolling off early readings does not materially change the fitted curve', () => {
  const fullAnalysis = analyse(engine, full);
  const retainedAnalysis = analyse(engine, retained);
  const origin = fullAnalysis.timeOriginTs || full[0].ts;
  const delta = retained.map(p => {
    const h = (p.ts - origin) / 3600;
    const a = fullAnalysis.gompertz;
    const b = retainedAnalysis.gompertz;
    return engine.gompertzEval(a.og, a.fg, a.mu, a.lam, h) -
      engine.gompertzEval(b.og, b.fg, b.mu, b.lam, h);
  });
  console.log('rollover-curve-delta-mSG', rmseMsG(delta));
  assert.ok(rmseMsG(delta) <= 1.25, `curve delta ${rmseMsG(delta)} mSG exceeds 1.25 mSG`);
});

test('full batch still fits when no locked metadata is available', () => {
  const analysis = analyse(engine, full, false);
  const errors = residuals(engine, analysis, full);
  report('full-unanchored', analysis, full, errors);
  assert.ok(rmseMsG(errors) <= 1.5, `RMSE ${rmseMsG(errors)} mSG exceeds 1.5 mSG`);
});

test('active view passes locked metadata through to the chart time axis', () => {
  const ui = loadEngine();
  const elements = {};
  const context2d = new Proxy({}, {
    get: (target, property) => target[property] || (() => {}),
    set: (target, property, value) => Reflect.set(target, property, value),
  });
  const canvas = { clientWidth: 600, clientHeight: 250, getContext: () => context2d };
  ui.context.document = {
    getElementById: id => id === 'sgCanvas' ? canvas : (elements[id] ||= {
      style: {}, textContent: '', innerHTML: '', className: '',
    }),
  };
  ui.state.status = {
    slots: [{ slot: 1, og: LOCKED_OG, ogLocked: true, fermentStartTs: START_TS, style: 1 }],
    relay: { pressureEnabled: false },
  };
  ui.state.slot = 1;
  ui.state.points = retained;
  ui.state.exclusions = [];
  ui.state.fermentStartTs = START_TS;
  ui.state.segIdx = -1;
  ui.state.extrapolate = false;
  ui.renderActiveView();
  assert.equal(ui.slotLockedOg(1), LOCKED_OG);
  assert.equal(ui.state.viewPts.length, retained.length);
  assert.equal(ui.state.chartMinH, 0);
  assert.ok(Math.abs(ui.state.chartMaxH - (retained[retained.length - 1].ts - START_TS) / 3600) < 1e-9);
  assert.match(elements.phaseDesc.textContent, /Predicted FG: 1\.02/);
});

test('24-hour rolling-origin forecasts are useful beyond the fitted sample', () => {
  const modelErrors = [];
  const persistenceErrors = [];
  for (const originH of [48, 72, 96, 120]) {
    const train = full.filter(p => (p.ts - START_TS) / 3600 <= originH);
    const heldOut = full.filter(p => {
      const h = (p.ts - START_TS) / 3600;
      return h > originH && h <= originH + 24;
    });
    const analysis = analyse(engine, train);
    const errors = residuals(engine, analysis, heldOut);
    const naiveErrors = heldOut.map(p => train[train.length - 1].sg - p.sg);
    const modelRmse = rmseMsG(errors);
    const naiveRmse = rmseMsG(naiveErrors);
    modelErrors.push(modelRmse);
    persistenceErrors.push(naiveRmse);
    console.log('forecast', JSON.stringify({ originH, train: train.length, heldOut: heldOut.length,
      fg: analysis.gompertz.fg, modelRmse, naiveRmse }));
    assert.ok(modelRmse <= 15, `${originH}h forecast RMSE ${modelRmse} mSG exceeds 15 mSG`);
  }
  const sortedModel = modelErrors.slice().sort((a, b) => a - b);
  const sortedNaive = persistenceErrors.slice().sort((a, b) => a - b);
  const median = xs => (xs[1] + xs[2]) / 2;
  assert.ok(median(sortedModel) < median(sortedNaive),
    `median model RMSE ${median(sortedModel)} must beat persistence ${median(sortedNaive)}`);
});
