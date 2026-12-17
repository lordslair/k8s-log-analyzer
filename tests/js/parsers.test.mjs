import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers.mjs';

const L = loadApp();
const TS = '2026-12-14T10:00:00.000000000Z ';
const parse = rest => L.parseLine(TS + rest);

test('horodatage Kubernetes en tête de ligne', () => {
  const p = parse('bonjour');
  assert.equal(p.t, Date.parse('2026-12-14T10:00:00Z'));
  assert.equal(p.rest, 'bonjour');
});

test('klog', () => {
  const p = parse('E1214 10:00:00.123456       1 reflector.go:150] Failed to watch');
  assert.equal(p.l, 3);
  assert.equal(p.c, 'reflector.go:150');
  assert.equal(p.m, 'Failed to watch');
});

test('logfmt', () => {
  const p = parse('ts=x level=warn msg="disk almost full" error="95%" subsys=storage');
  assert.deepEqual([p.l, p.m, p.c], [2, 'disk almost full — 95%', 'storage']);
});

test('JSON générique avec erreur', () => {
  const p = parse('{"level":"error","msg":"Reconciliation failed","error":"timeout","logger":"helm"}');
  assert.deepEqual([p.l, p.m, p.c], [3, 'Reconciliation failed — timeout', 'helm']);
});

test('MongoDB natif : sévérité, composant et erreur', () => {
  const p = parse('{"t":{"$date":"2026-12-14T10:00:00.000+00:00"},"s":"E","c":"NETWORK","id":1,"ctx":"conn1","msg":"Error sending response","attr":{"error":{"code":6,"errmsg":"Connection reset by peer"}}}');
  assert.deepEqual([p.l, p.c, p.m], [3, 'NETWORK', 'Error sending response — Connection reset by peer']);
});

test('MongoDB reconstruit depuis VictoriaLogs', () => {
  const p = parse('{"component": "ACCESS", "level": "W", "msg": "Checking authorization failed", "attr.error.errmsg": "not authorized"}');
  assert.deepEqual([p.l, p.c, p.m], [2, 'ACCESS', 'Checking authorization failed — not authorized']);
});

test('champ s non MongoDB ignoré', () => {
  assert.equal(parse('{"s":"error","msg":"x"}').l, 1);
});

test('log d\'accès HTTP en JSON (Caddy)', () => {
  const p = parse('{"level":"info","msg":"handled request","request.method":"GET","request.uri":"/api","status":503,"latency_ms":1200}');
  assert.deepEqual([p.h, p.l, p.ms], [503, 3, 1200]);
  assert.equal(p.m, 'GET /api → 503 (1200 ms)');
});

test('log d\'accès HTTP classique', () => {
  const p = parse('10.0.0.1 - - [14/Dec/2026:10:00:00 +0000] "POST /login HTTP/1.1" 500 12 "-" "curl"');
  assert.deepEqual([p.h, p.l, p.m], [500, 3, 'POST /login → 500']);
});

test('CloudNativePG', () => {
  const p = parse('{"level":"info","logger":"postgres","record":{"error_severity":"FATAL","sql_state_code":"28P01","message":"password authentication failed"}}');
  assert.deepEqual([p.l, p.c, p.m], [4, 'postgres', '[28P01] password authentication failed']);
});

test('repli générique', () => {
  assert.equal(parse('something ERROR happened').l, 3);
  assert.equal(parse('FATAL: crash').l, 4);
  assert.equal(parse('WARNING: low memory').l, 2);
  assert.equal(parse('tout va bien').l, 1);
});

test('signature : identifiants normalisés', () => {
  const a = L.signature('conn 10.2.3.4:5555 id 6c60cde6-b451-4d82-b9b8-692d707f2f00 took 123ms');
  const b = L.signature('conn 10.9.9.9:1 id 00000000-0000-0000-0000-000000000000 took 9ms');
  assert.equal(a, b);
});

test('codes couleur ANSI détectés et retirés (avec ou sans ESC)', () => {
  const clean = '2026-12-17 15:01:05 | level=DEBUG    | __main__:websocket_handler:256 - Client remove OK';
  for (const E of ['\x1b', '']) {
    const colored = `${E}[32m2026-12-17 15:01:05${E}[0m | ${E}[36m${E}[1mlevel=DEBUG   ${E}[0m | ${E}[36m__main__${E}[0m:${E}[36mwebsocket_handler${E}[0m:${E}[36m256${E}[0m - ${E}[36m${E}[1mClient remove OK${E}[0m`;
    const p = parse(colored);
    assert.equal(p.ansi, 1);
    assert.equal(L.cleanRest(TS + colored, p.pre, p.ansi), clean);
    assert.equal(L.stripAnsi(TS + colored), TS + clean);
  }
});

test('codes couleur ANSI au milieu de la ligne (avec ou sans ESC)', () => {
  for (const E of ['\x1b', '']) {
    const colored = `2026-12-17T14:41:25.815Z [MASTER] ${E}[32minfo${E}[39m: Purging orphaned upload files: [ COMPLETED ]`;
    const p = parse(colored);
    assert.equal(p.ansi, 1);
    assert.equal(L.cleanRest(TS + colored, p.pre, p.ansi), '2026-12-17T14:41:25.815Z [MASTER] info: Purging orphaned upload files: [ COMPLETED ]');
  }
});

test('crochets ordinaires non pris pour des codes couleur', () => {
  const p = parse('2026-12-17T14:41:25.815Z [MASTER] [worker-1] job [3m] done');
  assert.equal(p.ansi, 0);
  assert.equal(p.rest, '2026-12-17T14:41:25.815Z [MASTER] [worker-1] job [3m] done');
});
