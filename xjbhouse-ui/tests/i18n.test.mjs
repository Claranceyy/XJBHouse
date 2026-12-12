import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { createTranslator, deviceLocale, interpolate, startupLocale, validLocale } from '../src/i18n/translate.ts';
import { planUpdate, updatePrompt, verifyUpdatePlan } from '../src/lib/updateConfirmation.ts';
import { analyzeSteamLog, exportSteamReport, splitImportedLog } from '../src/lib/steamvrLog.ts';
import { analyzeGeneralSteamLog, exportGeneralReport } from '../src/lib/steamvrGeneralLog.ts';

const base = new URL('../src/i18n/', import.meta.url);
const read = name => readFileSync(new URL(name, base), 'utf8');
const files = [...read('index.ts').matchAll(/import\('\.\/([^']+\.json)'\)/g)].map(m => m[1]);
const catalogs = files.map(file => JSON.parse(read(file)));
const messages = Object.assign({}, ...catalogs);
const slots = text => [...text.matchAll(/\{(\d+)\}/g)].map(m => m[1]).sort();
const locales = ['en', 'ja', 'ko'];

test('device language selects the first supported display language regardless of region or script', () => {
  for (const [languages, expected] of [
    [['zh-CN'], 'zh'], [['zh-Hant-TW', 'en-US'], 'zh'], [['zh_HK'], 'zh'],
    [['EN-gb'], 'en'], [['ja-JP', 'zh-CN'], 'ja'], [['ko-KR'], 'ko'],
    [[null, 'fr-CA', 'ja'], 'ja'], [['de-DE'], 'en'], [[], 'en'],
  ]) assert.equal(deviceLocale(languages), expected);
});

test('only first use without an existing language invokes device detection', async () => {
  let calls = 0;
  const detect = async () => { calls++; return 'ja'; };
  for (const saved of ['zh', ...locales]) {
    for (const guide of [null, 'completed', 'dismissed']) {
      assert.equal(await startupLocale(saved, guide, detect), saved);
    }
  }
  assert.equal(await startupLocale(null, 'completed', detect), 'zh');
  assert.equal(await startupLocale(undefined, 'dismissed', detect), 'zh');
  assert.equal(calls, 0);
  const initial = await startupLocale(null, null, detect);
  assert.equal(initial, 'ja');
  assert.equal(await startupLocale(initial, null, detect), initial);
  assert.equal(calls, 1);
});

test('the selector accepts only supported language IDs and falls back to the source copy', () => {
  for (const id of ['zh', ...locales]) assert.ok(validLocale(id));
  for (const value of ['', null, 'zh-CN', 'fr', 'constructor', ['en']]) assert.ok(!validLocale(value));
  const zh = createTranslator('zh', catalogs);
  for (const source of Object.keys(messages)) assert.equal(zh(source), source);
  assert.equal(createTranslator('en', catalogs)('用户自己的设备昵称'), '用户自己的设备昵称');
  assert.equal(interpolate('{1} — {0}', ['$1{1}', 'LHR-0102']), 'LHR-0102 — $1{1}');
});

test('each language pack is loaded, with a translation and identical arguments for every message', () => {
  assert.deepEqual([...files].sort(), readdirSync(base).filter(name => name.endsWith('.json')).sort());
  assert.equal(catalogs.reduce((count, catalog) => count + Object.keys(catalog).length, 0), Object.keys(messages).length,
    'Duplicate source strings in separate packs may silently override each other');
  for (const catalog of catalogs) {
    for (const [key, values] of Object.entries(catalog)) {
      assert.equal(values.length, 3, key);
      for (const text of values) {
        assert.ok(text.trim() && !text.includes('\uFFFD'), key);
        assert.deepEqual(slots(text), slots(key), key);
      }
    }
  }
});

test('visible JSX copy and literal translation keys are covered by the packs', () => {
  const src = new URL('../', base);
  const missing = [];
  for (const file of readdirSync(src, { recursive: true }).filter(name => /\.tsx?$/.test(name))) {
    const source = ts.createSourceFile(file, readFileSync(new URL(file.replaceAll('\\', '/'), src), 'utf8'), ts.ScriptTarget.Latest);
    function check(node) {
      if (ts.isJsxText(node) && /\p{Script=Han}/u.test(node.text)) missing.push(file + ' ' + node.text.trim());
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['tr', 'msg'].includes(node.expression.text)) {
        const key = node.arguments[0];
        if (key && ts.isStringLiteralLike(key) && /\p{Script=Han}/u.test(key.text) && !messages[key.text]) {
          missing.push(file + ' ' + key.text);
        }
      }
      ts.forEachChild(node, check);
    }
    check(source);
  }
  assert.deepEqual(missing, []);
});

test('localized diagnostic reports keep redaction enabled and leave raw evidence intact', () => {
  const source = [
    'Thu Dec 10 2026 23:58:00.000 [Info] - vrserver 2.19.6 startup with PID=100, config=x',
    'Thu Dec 10 2026 23:58:01.000 [Info] - lighthouse: [INFO] LHR-12345678: uninitialized -> tracking',
    'Thu Dec 10 2026 23:58:05.000 [Info] - lighthouse: [WARN] LHR-12345678: coasting -> lost',
  ].join('\n');
  const session = splitImportedLog(source)[0];
  const report = analyzeSteamLog(source, session);
  const raw = 'Thu Dec 10 2026 23:58:02.000 [Warning] - 测试消息 LHR-12345678';
  const general = analyzeGeneralSteamLog(raw, session);
  for (const lang of ['zh', ...locales]) {
    const tr = createTranslator(lang, catalogs);
    const redacted = exportSteamReport(report, session, true, tr);
    assert.ok(redacted.includes(tr('设备统计')));
    assert.doesNotMatch(redacted, /LHR-12345678/);
    assert.match(exportSteamReport(report, session, false, tr), /LHR-12345678/);
    assert.doesNotMatch(exportGeneralReport(general, session, 'compositor', true, tr), /测试消息|LHR-12345678/);
    assert.match(exportGeneralReport(general, session, 'compositor', false, tr), /测试消息 LHR-12345678/);
  }
});

test('messages already formatted by the bridge preserve dynamic values in each language', () => {
  const data = Array.from({length: 32}, (_, i) => 'LHR-00' + i);
  for (const [column, lang] of locales.entries()) {
    const tr = createTranslator(lang, catalogs);
    for (const [key, values] of Object.entries(messages)) {
      assert.equal(tr(key), values[column], key);
      if (key.includes('{0}')) {
        assert.equal(tr(interpolate(key, data)), interpolate(values[column], data), key);
      }
    }
  }
});

test('the first step includes the disclaimer and the flashing warning in all four languages', () => {
  const guide = read('../components/SetupGuideModal.tsx');
  const welcome = guide.slice(guide.indexOf('<LanguagePicker'), guide.indexOf('</section>', guide.indexOf('<LanguagePicker')));
  assert.match(welcome, /免责声明/);
  const content = [...welcome.matchAll(/tr\('([^']+)'\)/g)].map(m => m[1]);
  for (const lang of ['zh', ...locales]) {
    const tr = createTranslator(lang, catalogs);
    const copy = content.map(text => tr(text)).join(' ');
    for (const term of ['MIT', 'Valve', 'HTC', 'SteamVR']) assert.ok(copy.includes(term), lang + ' ' + term);
    if (lang !== 'zh') for (const key of content) assert.notEqual(tr(key), key, key);
  }
});

test('changing language preserves the forced-exit warning and never changes update approval', () => {
  const state = {
    steamvrRoot: 'test', steamvrValid: true, driverFound: true, installed: true,
    replaced: false, hasStockBackup: true, runningRuntimes: ['steam.exe', 'vrserver.exe'],
  };
  for (const action of ['desktop', 'driver', 'close']) {
    const plan = planUpdate(action, '1.4.0', state);
    const snapshot = structuredClone(plan);
    for (const [lang, exit, unsaved] of [['zh', /退出/, /未保存/], ['en', /exit/i, /unsaved/i],
      ['ja', /終了/, /未保存/], ['ko', /종료/, /저장하지 않은/]]) {
      const tr = createTranslator(lang, catalogs);
      const prompt = updatePrompt(plan);
      const warning = tr(prompt.warning);
      assert.match(warning, /SteamVR/);
      assert.match(warning, exit);
      assert.match(warning, unsaved);
      if (lang !== 'zh') for (const text of Object.values(prompt).filter(Boolean)) assert.notEqual(tr(text), text, text);
      assert.deepEqual(plan, snapshot);
      assert.throws(() => verifyUpdatePlan(plan, { ...state, runningRuntimes: ['vrmonitor.exe'] }));
    }
  }
});
