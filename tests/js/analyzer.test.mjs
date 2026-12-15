// De bout en bout : un bundle ZIP comme celui que produit scripts/vlogs_bundle.py → anomalies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp, makeZip } from './helpers.mjs';

const L = loadApp();
const TOP = 'logs-bundle-dev-20261214-1100/';
const ts = (min, sec = 0) => `2026-12-14T10:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.000000000Z`;
const lines = (arr) => arr.map(([t, m]) => `${t} ${m}`).join('\n') + '\n';

function bundle() {
  const manifest = {
    cluster: 'dev', source: 'victorialogs', generated_at: '2026-12-14T11:00:00Z', since_seconds: 3600, hours: 1,
    truncated: false, nodes: [{ name: 'node-1' }, { name: 'node-2' }],
    pods: [
      { namespace: 'app', name: 'api-0', node: 'node-1', restarts: { api: 4 }, last_restart: { api: ts(40) } },
      { namespace: 'db', name: 'mariadb-0', node: 'node-2', restarts: {}, last_restart: {} },
      { namespace: 'db', name: 'mongodb-0', node: 'node-2', restarts: {}, last_restart: {} },
    ],
  };
  const api = [];
  for (let i = 0; i < 20; i++) api.push([ts(41, i), `{"level":"info","msg":"handled request","request.method":"GET","request.uri":"/api","status":${i < 5 ? 503 : 200}}`]);
  api.push([ts(42), '{"level":"error","msg":"worker killed","error":"OOMKilled"}']);
  const mariadb = [];
  for (let i = 0; i < 5; i++) mariadb.push([ts(10 + i), `2026-12-14 10:${10 + i}:00 ${100 + i} [Warning] Aborted connection ${100 + i} to db: 'unconnected' user: 'unauthenticated' host: '10.2.2.210' (This connection closed normally without authentication)`]);
  const mongo = [];
  for (let i = 0; i < 4; i++) mongo.push([ts(20 + i), `{"t":{"$date":"x"},"s":"I","c":"NETWORK","id":22943,"ctx":"listener","msg":"Connection accepted","attr":{"remote":"${i < 3 ? '162.19.117.29' : '10.2.3.4'}:4${i}000"}}`]);
  const files = {
    [TOP + 'manifest.json']: JSON.stringify(manifest),
    [TOP + 'app/api-0/api.log']: lines(api),
    [TOP + 'app/api-0/api.previous.log']: lines([[ts(30), 'panic: runtime error']]),
    [TOP + 'db/mariadb-0/mariadb.log']: lines(mariadb),
    [TOP + 'db/mongodb-0/mongodb.log']: lines(mongo),
  };
  return makeZip(files);
}

async function analyze(databases) {
  L.options.databases = databases;
  const b = await L.loadBundle('dev.zip', bundle());
  return { b, m: L.analyze([b]) };
}
const titles = m => m.findings.map(f => f.title);

test('chargement du bundle', async () => {
  const { b } = await analyze(false);
  assert.equal(b.label, 'dev');
  assert.equal(b.files.length, 4);
  assert.deepEqual(b.nodes.map(n => n.name), ['node-1', 'node-2']);
  const api = b.podMap.get('app/api-0');
  assert.equal(api.node, 'node-1');
  assert.deepEqual(api.restarts, { api: 4 });
  assert.ok(b.files.find(f => f.previous && f.container === 'api'));
  assert.equal(b.files.find(f => f.container === 'api' && !f.previous).n, 21);
});

test('anomalies sans analyse des bases', async () => {
  const { m } = await analyze(false);
  const t = titles(m);
  assert.ok(t.includes('4 redémarrages ou recréations du conteneur api (api-0)'), t.join('\n'));
  assert.ok(t.includes('Logs du conteneur précédent disponibles : api (api-0)'));
  assert.ok(t.includes('Réponses HTTP 5xx sur api'));
  assert.ok(t.includes('Mémoire épuisée (OOM)'));
  assert.ok(!m.findings.some(f => f.cat === 'Base de données'));
  assert.ok(m.score < 100 && m.score > 0);
  const restart = m.findings.find(f => f.title.startsWith('4 redémarrages'));
  assert.equal(restart.sev, 'medium');
  assert.match(restart.detail, /5 instances du conteneur dans la fenêtre, la dernière démarrée vers 2026-12-14T10:40/);
});

test('analyse des bases de données (--databases)', async () => {
  const { m } = await analyze(true);
  const db = m.findings.filter(f => f.cat === 'Base de données');
  const inv = db.find(f => f.title.startsWith('Bases de données détectées'));
  assert.ok(inv, titles(m).join('\n'));
  assert.match(inv.title, /MySQL|MariaDB/);
  assert.match(inv.title, /MongoDB/);
  const probe = db.find(f => f.kb === 'mysql-probe');
  assert.equal(probe.count, 5);
  assert.match(probe.detail, /10\.2\.2\.210 \(5×\)/);
  const pub = db.find(f => /adresses IP publiques/.test(f.title));
  assert.equal(pub.count, 3);
  assert.match(pub.detail, /162\.19\.117\.29 \(3×\)/);
  assert.ok(!/10\.2\.3\.4/.test(pub.detail), 'adresse privée exclue');
  // les warnings MariaDB couverts par une règle ne sont plus « non classés »
  assert.ok(!m.findings.some(f => f.cat === 'Non classé' && /mariadb/.test(f.title)));
  L.options.databases = false;
});
