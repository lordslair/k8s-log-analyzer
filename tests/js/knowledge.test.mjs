import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers.mjs';

const L = loadApp();

test('règles de la base de connaissances : identifiants uniques', () => {
  const ids = [...L.KB, ...L.DB_KB].map(r => r.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const r of [...L.KB, ...L.DB_KB]) {
    assert.ok(L.SEV_ORDER[r.sev] !== undefined, `${r.id} : sévérité ${r.sev}`);
    assert.ok(r.title && r.why && r.action, `${r.id} : texte manquant`);
  }
});

test('matchKB : première règle qui correspond', () => {
  assert.equal(L.matchKB('No files matching import glob pattern: /etc/coredns/custom/*.override').id, 'noise-coredns-glob');
  assert.equal(L.matchKB('container OOMKilled').id, 'oom');
  assert.equal(L.matchKB('write /data/x: No space left on device').id, 'disk-full');
  assert.equal(L.matchKB('x509: certificate has expired').id, 'tls');
  assert.equal(L.matchKB('dial tcp 10.0.0.1:443: connect: connection refused').id, 'conn-refused');
  assert.equal(L.matchKB('tout va bien'), null);
});

const ENGINES = {
  redis: '1:M 14 Dec 2026 10:00:00.000 * Ready to accept connections tcp',
  mysql: "2026-12-14 10:00:00 12 [Warning] Access denied for user 'app'@'10.2.3.4' (using password: YES)",
  mongodb: '{"t":{"$date":"2026-12-14T10:00:00.000+00:00"},"s":"I","c":"NETWORK","id":22943,"ctx":"listener","msg":"Connection accepted","attr":{"remote":"10.2.3.4:5555"}}',
  postgres: '2026-12-14 10:00:00.000 UTC [42] LOG:  database system is ready to accept connections',
};

test('détection des moteurs de base de données', () => {
  for (const [id, line] of Object.entries(ENGINES)) {
    const found = L.DB_ENGINES.filter(e => e.detect.test(line)).map(e => e.id);
    assert.deepEqual(found, [id], line);
  }
  assert.ok(!L.DB_ENGINES.some(e => e.detect.test('[2026-12-14 12:00:18] [Redis]  └>    Zipped 69 KB')), 'job de sauvegarde');
});

test('règles par moteur', () => {
  const cases = [
    ['redis', '1:M 14 Dec 2026 10:00:01.000 # Background saving error', 'redis-persist'],
    ['redis', '1:M 14 Dec 2026 10:00:06.000 # Error accepting a client connection: max number of clients reached', 'redis-maxclients'],
    ['mysql', "2026-12-14 10:00:00 5 [Warning] Aborted connection 5 to db: 'unconnected' user: 'unauthenticated' host: '10.2.2.210' (This connection closed normally without authentication)", 'mysql-probe'],
    ['mysql', "2026-12-14 10:00:02 14 [Warning] Aborted connection 14 to db: 'wiki' user: 'wikijs' host: '10.2.3.5' (Got an error reading communication packets)", 'mysql-aborted'],
    ['mysql', '2026-12-14 10:00:04 16 [ERROR] mariadbd got signal 11 ;', 'mysql-crash'],
    ['mongodb', '{"t":{"$date":"x"},"s":"I","c":"ACCESS","msg":"Authentication failed","attr":{"user":"app"}}', 'mongo-auth-failed'],
    ['mongodb', '{"component": "COMMAND", "level": "I", "msg": "Slow query", "attr.ns": "db.coll"}', 'mongo-slow'],
    ['mongodb', '{"t":{"$date":"x"},"s":"I","c":"NETWORK","msg":"Connection refused because there are too many open connections"}', 'mongo-conn-limit'],
  ];
  for (const [db, line, id] of cases) assert.equal(L.matchDB(db, line)?.id, id, line);
  assert.equal(L.matchDB('redis', ENGINES.mysql), null, "une règle MySQL ne s'applique pas à Redis");
});

test('clés extraites : valeurs les plus fréquentes', () => {
  const r = L.DB_KB.find(x => x.id === 'mysql-access-denied');
  assert.deepEqual(r.key.exec(ENGINES.mysql).slice(1), ['app', '10.2.3.4']);
  const mongo = L.DB_KB.find(x => x.id === 'mongo-authz');
  const m = mongo.key.exec('"msg":"Checking authorization failed","attr":{"error":{"errmsg":"not authorized on admin to execute command { find: \\"system.version\\" }"}}');
  assert.deepEqual(m.slice(1), ['admin', 'find', 'system.version']);
});
