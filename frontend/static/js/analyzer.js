/* Moteur d'analyse : chargement des bundles, indexation des lignes, calcul des anomalies (findings). */
(function (root) {
  'use strict';
  const L = root.LBA;

  const RE_TB_FRAME = /^(Traceback \(most recent call last\)|\s|File "|raise |During handling of the above|The above exception|\^+\s*$|$)/;
  let bundleSeq = 0;

  /* ---------------- pod.yaml : extraction ciblée des statuts de conteneurs ---------------- */
  function unquote(v) {
    v = v.trim();
    if (v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'") return v.slice(1, -1).replace(/''/g, "'");
    if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') {
      try { return JSON.parse(v); } catch (e) { return v.slice(1, -1); }
    }
    return v;
  }

  function parsePodYaml(text) {
    const lines = text.split('\n');
    const res = { containers: [], phase: '', startTime: '', nodeName: '' };
    let section = null, sectionIndent = -1, itemIndent = -1, cur = null;
    const stack = [];
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      if (!line.trim()) continue;
      const indent = line.search(/\S/);
      let m;
      if ((m = /^ {2}(phase|startTime|nodeName): (.*)$/.exec(line))) res[m[1]] = unquote(m[2]);
      if ((m = /^(\s*)(containerStatuses|initContainerStatuses):\s*$/.exec(line))) {
        section = m[2]; sectionIndent = m[1].length; itemIndent = -1; cur = null; continue;
      }
      if (!section) continue;
      const t = line.slice(indent);
      const isItem = t.startsWith('- ');
      // Sortie de section : clé au même niveau (ou moins) que la section, hors item de liste
      if (indent < sectionIndent || (indent === sectionIndent && !isItem)) { section = null; cur = null; continue; }
      if (isItem && (itemIndent === -1 || indent === itemIndent)) {
        itemIndent = indent;
        cur = { init: section === 'initContainerStatuses', name: '', state: '', reason: '', message: '', exitCode: null,
          lastReason: '', lastExit: null, lastFinished: '', restartCount: 0, image: '', ready: null };
        res.containers.push(cur);
        stack.length = 0;
        line = ' '.repeat(indent + 2) + t.slice(2);
      }
      if (!cur) continue;
      const ind = line.search(/\S/);
      const kv = /^(\s*)([\w-]+):(?: (.*))?$/.exec(line);
      if (!kv) continue;
      while (stack.length && stack[stack.length - 1].indent >= ind) stack.pop();
      const key = kv[2];
      let val = kv[3] === undefined ? '' : kv[3];
      const vt = val.trim();
      if ((vt.startsWith("'") && (vt.length === 1 || !vt.endsWith("'"))) ) {
        while (i + 1 < lines.length) { i++; const n = lines[i].trim(); val += ' ' + n; if (n.endsWith("'") && !n.endsWith("''")) break; }
      } else if (vt.startsWith('"') && (vt.length === 1 || !/[^\\]"$/.test(vt))) {
        while (i + 1 < lines.length) { i++; const n = lines[i].trim(); val += ' ' + n; if (/[^\\]"$/.test(n)) break; }
      }
      val = unquote(val);
      const path = stack.map(s => s.key).concat(key).join('.');
      if (vt === '') stack.push({ indent: ind, key });
      switch (path) {
        case 'name': cur.name = val; break;
        case 'image': cur.image = val; break;
        case 'restartCount': cur.restartCount = +val || 0; break;
        case 'ready': cur.ready = val === 'true'; break;
        case 'state.waiting': cur.state = 'waiting'; break;
        case 'state.running': cur.state = 'running'; break;
        case 'state.terminated': cur.state = 'terminated'; break;
        case 'state.waiting.reason': case 'state.terminated.reason': cur.reason = val; break;
        case 'state.waiting.message': case 'state.terminated.message': cur.message = val; break;
        case 'state.terminated.exitCode': cur.exitCode = +val; break;
        case 'lastState.terminated.reason': cur.lastReason = val; break;
        case 'lastState.terminated.exitCode': cur.lastExit = +val; break;
        case 'lastState.terminated.finishedAt': cur.lastFinished = val; break;
      }
    }
    return res;
  }

  /* ---------------- Chargement d'un bundle ---------------- */
  /** Nom affiché d'un bundle : nom du cluster dans le manifest, sinon nom du fichier sans extension. */
  function bundleLabel(manifest, fileName) {
    const c = manifest && (manifest.cluster || manifest.cluster_name || manifest.clusterName);
    return c ? String(c) : fileName.replace(/\.zip$/i, '');
  }

  const tick = () => new Promise(r => setTimeout(r, 0));

  /**
   * Charge un bundle ZIP.
   * @param {string} fileName
   * @param {ArrayBuffer} buffer
   * @param {(ratio:number, label:string)=>void} onProgress
   */
  async function loadBundle(fileName, buffer, onProgress) {
    onProgress = onProgress || (() => {});
    const entries = L.openZip(buffer);
    const manEntry = entries.find(e => /(^|\/)manifest\.json$/.test(e.name));
    let manifest = null;
    if (manEntry) {
      try { manifest = JSON.parse(await manEntry.text()); } catch (e) { manifest = null; }
    }
    let prefix = '';
    if (manEntry && manEntry.name.includes('/')) prefix = manEntry.name.slice(0, manEntry.name.lastIndexOf('/') + 1);

    const b = {
      id: 'b' + (++bundleSeq), fileName, label: bundleLabel(manifest, fileName), manifest,
      generatedAt: manifest && manifest.generated_at ? Date.parse(manifest.generated_at) : NaN,
      hours: (manifest && manifest.hours) || null,
      nodes: (manifest && manifest.nodes) || [],
      pods: [], podMap: new Map(), files: [], missing: [], zipCount: entries.length,
      totalBytes: 0,
    };
    b.windowStart = isFinite(b.generatedAt) && manifest && manifest.since_seconds ? b.generatedAt - manifest.since_seconds * 1000 : NaN;

    const pk = (ns, name) => ns + '/' + name;
    const newPod = (ns, name) => ({ key: pk(ns, name), ns, name, node: '', phase: '', restarts: {}, errors: {}, containers: [], files: [], bundle: b });
    if (manifest && Array.isArray(manifest.pods)) {
      for (const p of manifest.pods) {
        const pod = Object.assign(newPod(p.namespace, p.name), { node: p.node || '', phase: p.phase || '', restarts: p.restarts || {}, errors: p.errors || {},
          restartsScope: p.restarts_scope || '', lastRestart: p.last_restart || {} });
        b.pods.push(pod); b.podMap.set(pod.key, pod);
      }
    }
    const getPod = (ns, name) => {
      let pod = b.podMap.get(pk(ns, name));
      if (!pod) { pod = newPod(ns, name); b.pods.push(pod); b.podMap.set(pod.key, pod); }
      return pod;
    };

    const items = entries.filter(e => e !== manEntry);
    const total = items.reduce((s, e) => s + e.size, 0) || 1;
    let done = 0;
    for (const e of items) {
      const rel = e.name.slice(prefix.length);
      const parts = rel.split('/');
      const ns = parts.length >= 3 ? parts[0] : '(racine)';
      const podName = parts.length >= 3 ? parts[1] : (parts.length === 2 ? parts[0] : '-');
      const base = parts[parts.length - 1];
      onProgress(done / total, rel);
      b.totalBytes += e.size;
      if (base === 'pod.yaml') {
        const pod = getPod(ns, podName);
        try {
          const y = parsePodYaml(await e.text());
          pod.containers = y.containers;
          if (!pod.phase) pod.phase = y.phase;
          if (!pod.node) pod.node = y.nodeName;
          pod.startTime = y.startTime;
        } catch (err) { pod.yamlError = String(err); }
      } else if (/\.(log|txt)$/.test(base)) {
        const previous = /\.previous\.log$/.test(base);
        const container = base.replace(/(\.previous)?\.(log|txt)$/, '');
        const file = newFile(b, rel, ns, podName, container, previous, e.size);
        const base0 = done;
        await indexText(file, await e.text(), (pos, len) => onProgress((base0 + e.size * pos / (len || 1)) / total, rel));
        b.files.push(file);
        getPod(ns, podName).files.push(file);
        await tick();
      }
      done += e.size;
    }
    if (manifest && Array.isArray(manifest.files)) {
      const present = new Set(entries.map(e => e.name.slice(prefix.length)));
      b.missing = manifest.files.filter(f => !present.has(f.name)).map(f => f.name);
    }
    onProgress(1, '');
    return b;
  }

  /* ---------------- Stockage en colonnes ----------------
   * Chaque fichier garde son texte une seule fois, plus des tableaux typés par ligne :
   *   off/end : bornes de la ligne dans le texte · pre : longueur du préfixe horodaté k8s
   *   T : horodatage (ms) · Lv : niveau · H : statut HTTP (si présent) · A : codes ANSI à retirer
   *   meta : Map(index de ligne → {k: règle KB, tb: frame de traceback, sig: signature, s: index de signature})
   *          uniquement pour les lignes warning/erreur/critique.
   * Environ 15 octets par ligne au lieu d'un objet JS par ligne.
   */
  function newFile(b, path, ns, pod, container, previous, size) {
    return { bundle: b, path, ns, pod, container, previous, size, n: 0, text: '',
      off: null, end: null, pre: null, T: null, Lv: null, H: null, A: null, meta: new Map(),
      counts: [0, 0, 0, 0, 0], noise: 0, first: NaN, last: NaN, http: null };
  }

  // Copie physique des chaînes conservées (évite de retenir tout le texte source via une sous-chaîne V8)
  const INTERN = new Map();
  function intern(s) {
    let c = INTERN.get(s);
    if (c === undefined) { c = JSON.parse(JSON.stringify(s)); INTERN.set(c, c); }
    return c;
  }

  function grow(arr, cap) { const n = new arr.constructor(cap); n.set(arr); return n; }

  async function indexText(file, text, onProgress) {
    const len = text.length;
    let cap = Math.max(256, (len / 110) | 0);
    let off = new Uint32Array(cap), end = new Uint32Array(cap), pre = new Uint8Array(cap);
    let T = new Float64Array(cap), Lv = new Uint8Array(cap), H = null, A = null;
    let http = null, i = 0, pos = 0, lastT = NaN;
    while (pos < len) {
      let nl = text.indexOf('\n', pos);
      if (nl < 0) nl = len;
      let stop = nl;
      if (stop > pos && text.charCodeAt(stop - 1) === 13) stop--; // CRLF
      if (stop > pos) {
        if (i === cap) {
          cap = Math.ceil(cap * 1.6);
          off = grow(off, cap); end = grow(end, cap); pre = grow(pre, cap); T = grow(T, cap); Lv = grow(Lv, cap);
          if (H) H = grow(H, cap);
          if (A) A = grow(A, cap);
        }
        const p = L.parseLine(text.slice(pos, stop));
        let t = p.t;
        if (isFinite(t)) {
          lastT = t;
          if (!(t >= file.first)) file.first = t;
          if (!(t <= file.last)) file.last = t;
        } else t = lastT; // ligne sans horodatage : hérite de la précédente
        off[i] = pos; end[i] = stop; pre[i] = Math.min(p.pre, 255); T[i] = t; Lv[i] = p.l;
        if (p.ansi) { if (!A) A = new Uint8Array(cap); A[i] = 1; }
        if (p.h) {
          if (!H) H = new Uint16Array(cap);
          H[i] = p.h;
          if (!http) http = { total: 0, c1: 0, c2: 0, c3: 0, c4: 0, c5: 0, lat: [], top5xx: new Map() };
          http.total++;
          const c = (p.h / 100) | 0;
          http['c' + c] = (http['c' + c] || 0) + 1;
          if (p.ms) http.lat.push(p.ms);
          if (c === 5) { const k = intern(p.m.replace(/ \(\d+ ms\)$/, '')); http.top5xx.set(k, (http.top5xx.get(k) || 0) + 1); }
        }
        if (p.l >= 2) {
          const kb = L.matchKB(p.m);
          if (kb && kb.sev === 'noise') file.noise++;
          const tb = RE_TB_FRAME.test(p.m) ? 1 : 0;
          file.meta.set(i, { k: kb, tb, sig: tb ? '' : intern(L.signature(p.m)), s: -1 });
        }
        file.counts[p.l]++;
        i++;
        if ((i & 0x1ffff) === 0) { onProgress && onProgress(pos, len); await tick(); }
      }
      pos = nl + 1;
    }
    // Ajustement à la taille exacte (libère la capacité inutilisée)
    file.n = i; file.text = text;
    file.off = off.slice(0, i); file.end = end.slice(0, i); file.pre = pre.slice(0, i);
    file.T = T.slice(0, i); file.Lv = Lv.slice(0, i);
    file.H = H ? H.slice(0, i) : null; file.A = A ? A.slice(0, i) : null;
    if (http) {
      const lat = Float64Array.from(http.lat).sort();
      http.p95 = lat.length ? lat[Math.floor(lat.length * 0.95)] : 0;
      http.p50 = lat.length ? lat[Math.floor(lat.length * 0.5)] : 0;
      http.lat = null;
      file.http = http;
    }
  }

  /** Texte affichable de la ligne i (sans l'horodatage k8s). */
  function lineText(f, i) {
    return L.cleanRest(f.text.slice(f.off[i], f.end[i]), f.pre[i], f.A && f.A[i]);
  }
  /** Ligne complète, telle que dans le fichier. */
  function lineRaw(f, i) { return f.text.slice(f.off[i], f.end[i]); }

  /** Matérialise une ligne en objet (pour l'affichage ou les exemples). */
  function entry(f, i) {
    const mt = f.meta.get(i);
    return { f, i, n: i + 1, t: f.T[i], l: f.Lv[i], r: lineText(f, i), h: f.H ? f.H[i] : 0,
      k: mt ? mt.k : null, s: mt ? mt.s : -1, tb: mt ? mt.tb : 0 };
  }

  /* Référence compacte d'une ligne : fileId * 2^26 + index */
  const REF_MUL = 67108864;
  const ref = (fid, i) => fid * REF_MUL + i;
  const refFile = r => Math.floor(r / REF_MUL);
  const refIdx = r => r % REF_MUL;

  /**
   * Ordre chronologique global de toutes les lignes (fusion k-way des fichiers, déjà triés).
   * Calculé une fois, à la demande, puis mis en cache sur le modèle.
   */
  function globalOrder(model) {
    if (model._order) return model._order;
    const files = model.files;
    const total = files.reduce((s, f) => s + f.n, 0);
    const out = new Float64Array(total);
    // tas binaire de [t, fid]
    const heap = [], pos = new Int32Array(files.length);
    const key = fid => { const f = files[fid]; const t = f.T[pos[fid]]; return isFinite(t) ? t : -Infinity; };
    const less = (a, b) => { const ka = key(a), kb = key(b); return ka < kb || (ka === kb && a < b); };
    const up = j => { while (j > 0) { const p = (j - 1) >> 1; if (!less(heap[j], heap[p])) break; [heap[j], heap[p]] = [heap[p], heap[j]]; j = p; } };
    const down = j => { for (;;) { const l = 2 * j + 1, r = l + 1; let m = j; if (l < heap.length && less(heap[l], heap[m])) m = l; if (r < heap.length && less(heap[r], heap[m])) m = r; if (m === j) break; [heap[j], heap[m]] = [heap[m], heap[j]]; j = m; } };
    for (const f of files) if (f.n) { heap.push(f.id); up(heap.length - 1); }
    let k = 0;
    while (heap.length) {
      const fid = heap[0];
      out[k++] = ref(fid, pos[fid]);
      if (++pos[fid] < files[fid].n) down(0);
      else { const last = heap.pop(); if (heap.length) { heap[0] = last; down(0); } }
    }
    model._order = out;
    return out;
  }

  /* ---------------- Analyse globale ---------------- */
  const SEV_W = { critical: 25, high: 8, medium: 3, low: 0.5, info: 0, noise: 0 };
  const downgrade = s => ({ critical: 'high', high: 'medium', medium: 'low', low: 'low' })[s] || s;
  const fmtDate = t => isFinite(t) ? new Date(t).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '?';
  const fmtTime = t => isFinite(t) ? new Date(t).toISOString().slice(11, 16) : '?';
  const fileLabel = f => f.ns + '/' + f.pod + '/' + f.container + (f.previous ? ' (previous)' : '');
  const plural = (n, s, p) => n + ' ' + (n > 1 ? (p || s + 's') : s);
  const daysAgo = (from, ref) => Math.floor((ref - from) / 864e5);

  /** Options d'analyse (modifiées par l'interface, par ex. --databases côté serveur). */
  const options = { databases: false };

  /* ---------------- Bases de données ---------------- */
  /** Moteur de base de données d'un fichier, reconnu sur un échantillon de ses premières lignes. */
  function detectDb(f) {
    const hits = new Map();
    let sampled = 0;
    for (let i = 0; i < f.n && sampled < 200; i++, sampled++) {
      const line = lineText(f, i);
      for (const e of L.DB_ENGINES) if (e.detect.test(line)) { hits.set(e, (hits.get(e) || 0) + 1); break; }
    }
    let best = null, bn = 0;
    for (const [e, n] of hits) if (n > bn) { best = e; bn = n; }
    if (!best || bn < Math.min(3, sampled) || bn < sampled * 0.2) return null;
    const label = best.variant ? best.variant(f.pod + ' ' + f.container + ' ' + f.text.slice(0, 200000)) : best.label;
    return { id: best.id, label, engine: best };
  }
  const isPrivateIp = ip => {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
  };
  const reEscape = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const topKeys = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} (${v}×)`).join(', ');

  function analyze(bundles) {
    const files = [];
    for (const b of bundles) for (const f of b.files) { f.id = files.length; files.push(f); }

    // Plage temporelle globale
    let tMin = Infinity, tMax = -Infinity;
    for (const f of files) {
      if (isFinite(f.first) && f.first < tMin) tMin = f.first;
      if (isFinite(f.last) && f.last > tMax) tMax = f.last;
    }
    for (const b of bundles) {
      if (isFinite(b.windowStart) && b.windowStart < tMin) tMin = b.windowStart;
      if (isFinite(b.generatedAt) && b.generatedAt > tMax) tMax = b.generatedAt;
    }
    if (!isFinite(tMin)) { tMax = Date.now(); tMin = tMax - 864e5; }
    const span = Math.max(tMax - tMin, 60e3);
    const steps = [60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 21600e3, 864e5];
    const bucketMs = steps.find(s => span / s <= 160) || 864e5;
    const t0 = Math.floor(tMin / bucketMs) * bucketMs;
    const nb = Math.ceil((tMax - t0) / bucketMs) + 1;
    const timeline = { t0, bucketMs, nb, series: {} };
    for (const b of bundles) timeline.series[b.id] = { err: new Array(nb).fill(0), warn: new Array(nb).fill(0), bundle: b };

    // Grille de détection fixe (10 min), indépendante de la granularité d'affichage
    const DET_MS = 600e3;
    const d0 = Math.floor(tMin / DET_MS) * DET_MS;
    const dnb = Math.ceil((tMax - d0) / DET_MS) + 1;

    // Bases de données (option --databases) : moteur reconnu par fichier, puis règles du moteur
    // appliquées à toutes les lignes (pas seulement warning+) et relevé des IP clientes.
    const dbFiles = [], dbCov = new Map(), dbHits = new Map(), dbPublic = new Map();
    if (options.databases) {
      for (const f of files) {
        const db = detectDb(f);
        if (!db) continue;
        f.db = db;
        dbFiles.push(f);
        const cov = new Map();
        dbCov.set(f.id, cov);
        for (let i = 0; i < f.n; i++) {
          const line = lineText(f, i), t = f.T[i];
          const r = L.matchDB(db.id, line);
          if (r) {
            cov.set(i, r);
            const key = f.bundle.id + '|' + r.id;
            let h = dbHits.get(key);
            if (!h) { h = { rule: r, db, bundle: f.bundle, count: 0, files: new Set(), first: Infinity, last: -Infinity, sf: f, si: i, maxL: -1, keys: new Map() }; dbHits.set(key, h); }
            h.count++; h.files.add(f);
            if (t < h.first) h.first = t;
            if (t > h.last) h.last = t;
            if (f.Lv[i] > h.maxL) { h.maxL = f.Lv[i]; h.sf = f; h.si = i; }
            const km = r.key && r.key.exec(line);
            if (km) {
              const k = km.slice(1).filter(Boolean).join(' ');
              if (k && (h.keys.size < 1000 || h.keys.has(k))) h.keys.set(k, (h.keys.get(k) || 0) + 1);
            }
          }
          const cm = db.engine.client && db.engine.client.exec(line);
          const ip = cm && (cm[1] || cm[2]);
          if (ip && !isPrivateIp(ip)) {
            let pu = dbPublic.get(f.id);
            if (!pu) { pu = { f, db, count: 0, ips: new Map(), first: Infinity, last: -Infinity, si: i }; dbPublic.set(f.id, pu); }
            pu.count++; pu.ips.set(ip, (pu.ips.get(ip) || 0) + 1);
            if (t < pu.first) pu.first = t;
            if (t > pu.last) pu.last = t;
          }
        }
      }
    } else for (const f of files) f.db = null;

    // Signatures, base de connaissances, histogrammes par fichier (seules les lignes warning+ sont parcourues)
    const sigMap = new Map();
    const signatures = [];
    const kbHits = new Map();
    const fileBuckets = new Map();
    for (const f of files) {
      const b = f.bundle;
      const ser = timeline.series[b.id];
      const comp = f.container;
      const T = f.T, Lv = f.Lv;
      const cov = dbCov.get(f.id); // lignes déjà couvertes par une règle de base de données
      for (const [i, mt] of f.meta) {
        const t = T[i], l = Lv[i];
        const dr = cov ? cov.get(i) : null;
        const rule = dr || mt.k;
        const isNoise = rule && rule.sev === 'noise';
        if (isFinite(t) && !isNoise) {
          const bi = Math.floor((t - t0) / bucketMs);
          if (bi >= 0 && bi < nb) { if (l >= 3) ser.err[bi]++; else ser.warn[bi]++; }
          if (l >= 3) {
            const di = Math.floor((t - d0) / DET_MS);
            let fb = fileBuckets.get(f.id);
            if (!fb) { fb = new Int32Array(dnb); fileBuckets.set(f.id, fb); }
            if (di >= 0 && di < dnb) fb[di]++;
          }
        }
        if (mt.k && !dr) {
          const key = b.id + '|' + mt.k.id;
          let h = kbHits.get(key);
          if (!h) { h = { rule: mt.k, bundle: b, count: 0, files: new Set(), first: Infinity, last: -Infinity, sf: f, si: i, maxL: 0 }; kbHits.set(key, h); }
          h.count++; h.files.add(f);
          if (t < h.first) h.first = t;
          if (t > h.last) h.last = t;
          if (l > h.maxL) { h.maxL = l; h.sf = f; h.si = i; }
        }
        if (mt.tb) continue;
        const key = b.id + '|' + comp + '|' + mt.sig;
        let sg = sigMap.get(key);
        if (!sg) {
          sg = { idx: signatures.length, sig: mt.sig, bundle: b, comp, count: 0, maxL: 0, first: Infinity, last: -Infinity, files: new Set(), sf: f, si: i, kb: rule };
          sigMap.set(key, sg); signatures.push(sg);
        }
        if (!sg.kb && rule) sg.kb = rule;
        sg.count++; sg.files.add(f);
        if (l > sg.maxL) { sg.maxL = l; sg.sf = f; sg.si = i; }
        if (t < sg.first) sg.first = t;
        if (t > sg.last) sg.last = t;
        mt.s = sg.idx;
      }
    }
    for (const h of kbHits.values()) h.sample = entry(h.sf, h.si);
    for (const sg of signatures) sg.sample = entry(sg.sf, sg.si);

    const findings = [];
    const add = f => { f.id = 'F' + findings.length; findings.push(f); };

    /* --- 1. Nœuds --- */
    const seenNodeCond = new Set();
    for (const b of bundles) {
      for (const n of b.nodes) {
        for (const c of n.conditions || []) {
          const bad = c.type === 'Ready' ? c.status !== 'True' : c.status === 'True';
          const key = n.name + c.type;
          if (!bad || seenNodeCond.has(key)) continue;
          seenNodeCond.add(key);
          add({ sev: c.type === 'Ready' ? 'critical' : 'high', cat: 'Kubernetes', bundle: b, source: 'manifest',
            title: c.type === 'Ready' ? `Nœud ${n.name} NotReady` : `Nœud ${n.name} : ${c.type}`,
            detail: `Condition ${c.type}=${c.status} sur le nœud ${n.name}.`,
            why: c.type === 'Ready' ? "Le kubelet du nœud ne remonte plus en bonne santé : ses pods peuvent être évincés ou injoignables."
              : 'Le nœud est sous pression de ressources : des évictions sont possibles.',
            action: 'Vérifier le nœud (kubectl describe node, journalctl -u k3s, df -h, free -m).',
            filter: { node: n.name } });
        }
      }
    }

    /* --- 2. Pods et conteneurs --- */
    for (const b of bundles) {
      const ref = isFinite(b.generatedAt) ? b.generatedAt : Date.now();
      for (const p of b.pods) {
        const containers = p.containers.length ? p.containers
          : Object.keys(p.restarts).map(name => ({ name, restartCount: p.restarts[name], state: '', reason: '' }));
        const podFilter = { pod: p.key, bundle: b.id };
        const inWindow = p.restartsScope === 'window'; // redémarrages déduits des logs (sans kubectl)

        if (p.phase && !/^(Running|Succeeded)$/.test(p.phase)) {
          const waiting = containers.filter(c => c.state === 'waiting' || (c.state === 'terminated' && c.reason !== 'Completed'));
          const reasons = waiting.map(c => `${c.name} : ${c.reason || c.state}${c.message ? ' — ' + c.message : ''}`);
          const imagePull = waiting.some(c => /ImagePull|ErrImage/.test(c.reason));
          const st = p.startTime ? Date.parse(p.startTime) : NaN;
          const age = isFinite(st) ? daysAgo(st, ref) : null;
          add({ sev: p.phase === 'Failed' || waiting.some(c => /CrashLoop/.test(c.reason)) ? 'critical' : 'high',
            cat: 'Kubernetes', bundle: b, source: 'manifest',
            title: `Pod ${p.name} en phase ${p.phase}` + (waiting[0] && waiting[0].reason ? ` (${waiting[0].reason})` : ''),
            detail: `${p.ns}/${p.name} sur ${p.node || '?'}` + (age != null ? `, bloqué depuis ${plural(age, 'jour')} (créé le ${p.startTime})` : '') + '.' +
              (reasons.length ? '\n' + reasons.join('\n') : ''),
            why: imagePull ? "L'image ne peut pas être téléchargée (tag erroné, registry privée sans identifiants, ou registry injoignable depuis le cluster)."
              : "Le pod ne tourne pas : le service ou le job qu'il porte est indisponible.",
            action: imagePull ? "Vérifier le nom et le tag de l'image, l'imagePullSecret et l'accès à la registry depuis les nœuds."
              : 'kubectl describe pod et les événements du namespace.',
            filter: podFilter });
        }

        for (const c of containers) {
          if (c.state === 'waiting' && /CrashLoopBackOff/.test(c.reason) && p.phase === 'Running') {
            add({ sev: 'critical', cat: 'Kubernetes', bundle: b, source: 'pod.yaml',
              title: `Conteneur ${c.name} en CrashLoopBackOff (${p.name})`, detail: c.message || '',
              why: 'Le conteneur plante en boucle dès son démarrage.',
              action: "Lire les logs précédents (previous.log) et le code de sortie.", filter: podFilter });
          }
          const rc = c.restartCount || p.restarts[c.name] || 0;
          if (c.lastReason === 'OOMKilled' || c.reason === 'OOMKilled') {
            add({ sev: 'critical', cat: 'Ressources', bundle: b, source: 'pod.yaml',
              title: `Conteneur ${c.name} tué par OOM (${p.name})`,
              detail: `${plural(rc, 'redémarrage')}. Dernière terminaison : OOMKilled${c.lastFinished ? ' le ' + c.lastFinished : ''}.`,
              why: 'Le conteneur a dépassé sa limite mémoire.', action: 'Augmenter limits.memory ou analyser la consommation mémoire.', filter: podFilter });
            continue;
          }
          if (rc > 0) {
            const isInit = c.init || /^(wait|init|.*-init|.*check-socket|.*perms|.*-setup|setup|mount-|clean-|install-|apply-)/.test(c.name);
            let sev = isInit ? 'low' : rc >= 10 ? 'high' : rc >= 3 ? 'medium' : 'low';
            const lastT = c.lastFinished ? Date.parse(c.lastFinished) : NaN;
            const old = isFinite(lastT) && isFinite(b.windowStart) && lastT < b.windowStart;
            if (old) sev = downgrade(sev);
            add({ sev, cat: 'Kubernetes', bundle: b, source: 'manifest',
              title: inWindow
                ? `${rc} redémarrage${rc > 1 ? 's' : ''} ou recréation${rc > 1 ? 's' : ''} ${isInit ? "de l'init container" : 'du conteneur'} ${c.name} (${p.name})`
                : `${plural(rc, 'redémarrage')} ${isInit ? "de l'init container" : 'du conteneur'} ${c.name} (${p.name})`,
              detail: `${p.ns}/${p.name} sur ${p.node || '?'}.` +
                (inWindow ? ` Déduit des logs : ${plural(rc + 1, 'instance')} du conteneur dans la fenêtre` +
                  (p.lastRestart[c.name] ? `, la dernière démarrée vers ${p.lastRestart[c.name]}` : '') +
                  ". Sans kubectl, on ne distingue pas un redémarrage du conteneur d'une recréation du pod sous le même nom (StatefulSet), et la raison des arrêts n'est pas connue." : '') +
                (c.lastReason ? ` Dernière terminaison : ${c.lastReason}${c.lastExit != null ? ' (exit ' + c.lastExit + ')' : ''}` : '') +
                (c.lastFinished ? ` le ${c.lastFinished}` : '') +
                (old ? ` — antérieur à la fenêtre du bundle (il y a ${plural(daysAgo(lastT, ref), 'jour')}) : les redémarrages sont plus anciens que les logs collectés.`
                  : (c.lastReason || c.lastFinished ? '.' : '')),
              why: isInit ? "Un init container qui redémarre attend souvent une dépendance au démarrage (base de données, socket, volume)."
                : 'Des redémarrages répétés signalent un crash, une liveness probe en échec ou un problème de configuration.',
              action: old ? "Vérifier que l'instabilité est résolue (aucun redémarrage récent). Les logs précédents ne couvrent que le dernier crash."
                : 'Consulter les logs précédents (previous.log), le code de sortie et les liveness probes.',
              filter: podFilter });
          }
        }
        for (const [cname, err] of Object.entries(p.errors || {})) {
          add({ sev: 'info', cat: 'Collecte', bundle: b, source: 'manifest',
            title: `Log non collecté : ${cname} (${p.name})`, detail: `Erreur remontée par le collecteur : « ${err} ».`,
            why: "Le collecteur n'a pas pu récupérer ce log (conteneur jamais démarré ou logs purgés).",
            action: '-', filter: podFilter });
        }
      }
    }

    for (const b of bundles) {
      if (b.manifest && b.manifest.cluster_state === 'logs') {
        add({ sev: 'info', cat: 'Collecte', bundle: b, source: 'manifest',
          title: "État du cluster non collecté (bundle sans kubectl)",
          detail: "Nœuds et redémarrages sont déduits des métadonnées des logs. Absents : phase des pods (Pending, CrashLoopBackOff, ImagePullBackOff), raisons d'arrêt (OOMKilled, code de sortie), état des nœuds (NotReady, pressions), et les pods qui n'ont écrit aucun log dans la fenêtre.",
          why: "Un pod qui ne démarre pas, ou qui est tué par OOM, n'écrit rien dans ses logs : ces problèmes ne sont pas visibles ici.",
          action: "Pour un diagnostic complet, regénérer le bundle avec kubectl (--with-kubectl), ou collecter aussi les événements Kubernetes dans VictoriaLogs." });
      }
    }

    /* --- 3. Logs du conteneur précédent --- */
    for (const f of files) {
      if (f.previous && f.n) {
        add({ sev: 'medium', cat: 'Kubernetes', bundle: f.bundle, source: 'logs',
          title: `Logs du conteneur précédent disponibles : ${f.container} (${f.pod})`,
          detail: `${plural(f.n, 'ligne')} ` + (f.bundle.manifest && f.bundle.manifest.source === 'victorialogs'
            ? "des instances précédentes du conteneur dans la fenêtre (séparées d'après l'identifiant de conteneur)."
            : "de l'instance précédente du conteneur."),
          why: "Ces logs montrent ce qui s'est passé juste avant le dernier crash.",
          action: 'Lire la fin de ce fichier.', filter: { files: [f.id] } });
      }
    }

    /* --- 4. Base de connaissances --- */
    for (const h of kbHits.values()) {
      const r = h.rule;
      const comps = [...h.files].map(fileLabel);
      add({ sev: r.sev, cat: r.cat, bundle: h.bundle, source: 'logs', kb: r.id,
        title: r.title, count: h.count, first: h.first, last: h.last,
        detail: `${plural(h.count, 'occurrence')} dans ${plural(comps.length, 'log')} : ${comps.slice(0, 4).join(', ')}${comps.length > 4 ? '…' : ''}`,
        sample: h.sample, why: r.why, action: r.action,
        filter: { kb: r.id, bundle: h.bundle.id, minLevel: 2 } });
    }

    /* --- 4 bis. Bases de données (option --databases) --- */
    if (options.databases) {
      for (const b of bundles) {
        const list = dbFiles.filter(f => f.bundle === b);
        add({ sev: 'info', cat: 'Base de données', bundle: b, source: 'logs',
          title: list.length ? `Bases de données détectées : ${[...new Set(list.map(f => f.db.label))].join(', ')}` : 'Aucune base de données reconnue dans les logs',
          detail: list.length
            ? list.map(f => `${f.db.label} : ${fileLabel(f)} (${plural(f.n, 'ligne')}, ${plural(f.counts[3] + f.counts[4], 'erreur')})`).join(' ; ')
            : 'Moteurs recherchés : ' + L.DB_ENGINES.map(e => e.label).join(', ') + '.',
          why: "Analyse des bases de données activée (--databases) : le moteur est reconnu au format des logs, puis ses règles propres sont appliquées à toutes les lignes, y compris au niveau info.",
          action: '-', filter: list.length ? { files: list.map(f => f.id) } : null });
      }
      for (const h of dbHits.values()) {
        const r = h.rule;
        const comps = [...h.files].map(fileLabel);
        const top = topKeys(h.keys, 5);
        add({ sev: r.sev, cat: 'Base de données', bundle: h.bundle, source: 'logs', kb: r.id,
          title: r.title, count: h.count, first: h.first, last: h.last,
          detail: `${plural(h.count, 'occurrence')} dans ${comps.slice(0, 4).join(', ')}${comps.length > 4 ? '…' : ''}` +
            (top ? `. Valeurs les plus fréquentes : ${top}` : ''),
          sample: entry(h.sf, h.si), why: r.why, action: r.action,
          filter: { files: [...h.files].map(f => f.id), q: r.re.source, regex: true } });
      }
      for (const pu of dbPublic.values()) {
        const ips = [...pu.ips.keys()];
        add({ sev: 'medium', cat: 'Base de données', bundle: pu.f.bundle, source: 'logs',
          title: `${pu.db.label} : connexions depuis des adresses IP publiques`, count: pu.count, first: pu.first, last: pu.last,
          detail: `${fileLabel(pu.f)} : ${topKeys(pu.ips, 5)}${ips.length > 5 ? ` (${ips.length} adresses au total)` : ''}`,
          why: "La base reçoit des connexions depuis des adresses qui ne sont pas privées : elle est peut-être exposée hors du cluster (Service LoadBalancer ou NodePort, hostNetwork, ingress TCP). Il peut aussi s'agir de l'adresse publique d'un nœud du cluster quand le trafic est translaté (SNAT).",
          action: "Comparer ces adresses avec les IP publiques des nœuds. Si elles sont externes, vérifier le type du Service, les NetworkPolicies et le pare-feu.",
          sample: entry(pu.f, pu.si), filter: { files: [pu.f.id], q: ips.slice(0, 50).map(reEscape).join('|'), regex: true } });
      }
    }

    /* --- 5. Signatures d'erreurs non reconnues --- */
    for (const s of signatures) {
      if (s.kb || s.maxL < 2) continue;
      let sev = null;
      if (s.maxL >= 4) sev = 'high';
      else if (s.maxL === 3) sev = s.count >= 10 ? 'medium' : 'low';
      else if (s.count >= 50) sev = 'low';
      if (!sev) continue;
      add({ sev, cat: 'Non classé', bundle: s.bundle, source: 'logs', sig: s.idx,
        title: (s.maxL >= 4 ? 'Erreur critique' : s.maxL === 3 ? 'Erreur' : 'Warning récurrent') + ' dans ' + s.comp,
        count: s.count, first: s.first, last: s.last, detail: s.sig, sample: s.sample,
        why: "Message non reconnu par la base de connaissances.",
        action: "Lire le contexte des premières occurrences. Si le pattern revient souvent, l'ajouter dans js/knowledge.js.",
        filter: { sig: s.idx, minLevel: 2 } });
    }

    /* --- 6. HTTP --- */
    for (const f of files) {
      const h = f.http;
      if (!h || !h.total) continue;
      const r5 = h.c5 / h.total, r4 = h.c4 / h.total;
      if (h.c5) {
        const top = [...h.top5xx].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${v}× ${k}`).join(' ; ');
        add({ sev: r5 > 0.01 ? 'high' : 'medium', cat: 'API', bundle: f.bundle, source: 'logs',
          title: `Réponses HTTP 5xx sur ${f.container}`, count: h.c5,
          detail: `${h.c5} réponses 5xx sur ${h.total} requêtes (${(r5 * 100).toFixed(2)} %). ${top}`,
          why: "Le service renvoie des erreurs serveur à ses clients (autres pods, ingress, utilisateurs).",
          action: 'Chercher les erreurs applicatives aux mêmes horodatages dans ce pod.',
          filter: { files: [f.id], http: 5 } });
      }
      if (h.c4 >= 20 && r4 > 0.2) {
        add({ sev: 'low', cat: 'API', bundle: f.bundle, source: 'logs',
          title: `Taux élevé de HTTP 4xx sur ${f.container}`, count: h.c4,
          detail: `${h.c4} réponses 4xx sur ${h.total} (${(r4 * 100).toFixed(1)} %).`,
          why: 'Beaucoup de requêtes rejetées (authentification, ressources introuvables).', action: 'Identifier le client et les URL concernées.',
          filter: { files: [f.id], http: 4 } });
      }
      if (h.p95 > 2000) {
        add({ sev: 'medium', cat: 'API', bundle: f.bundle, source: 'logs',
          title: `Latence élevée sur ${f.container}`, detail: `p95 = ${h.p95} ms (p50 = ${h.p50} ms) sur ${h.total} requêtes.`,
          why: 'Réponses lentes : base de données ou service en aval dégradé, ou pod en manque de CPU.', action: 'Corréler avec les dépendances du service (base de données, autres services) et les limites CPU du pod.',
          filter: { files: [f.id] } });
      }
    }

    /* --- 7. Pics d'erreurs et incidents corrélés --- */
    const spikes = []; // {fid, i, v}
    for (const [fid, fb] of fileBuckets) {
      const nz = Array.from(fb).filter(v => v > 0).sort((a, b) => a - b);
      const baseline = nz.length / dnb > 0.5 ? nz[Math.floor(nz.length / 2)] : 0; // fichier en erreur permanente : niveau habituel
      for (let i = 0; i < dnb; i++) if (fb[i] >= 5 && fb[i] >= 4 * (baseline + 1)) spikes.push({ fid, i, v: fb[i] });
    }
    // Fenêtres = groupes de buckets contigus (tolérance d'un bucket vide)
    spikes.sort((a, b) => a.i - b.i);
    const windows = [];
    for (const s of spikes) {
      const w = windows[windows.length - 1];
      if (w && s.i <= w.to + 2) { w.to = Math.max(w.to, s.i); w.items.push(s); }
      else windows.push({ from: s.i, to: s.i, items: [s] });
    }
    const soloSpikes = new Map(); // fid -> [{from,to,v}]
    for (const w of windows) {
      const per = new Map();
      for (const s of w.items) per.set(s.fid, (per.get(s.fid) || 0) + s.v);
      const fids = [...per.keys()];
      const from = d0 + w.from * DET_MS, to = d0 + (w.to + 1) * DET_MS;
      if (fids.length >= 2) {
        const total = [...per.values()].reduce((a, b) => a + b, 0);
        const comps = fids.map(id => files[id]).sort((a, b) => per.get(b.id) - per.get(a.id));
        // premier composant en erreur dans la fenêtre
        let firstF = null, firstT = Infinity;
        for (const f of comps) for (const [i, mt] of f.meta) {
          const t = f.T[i];
          if (f.Lv[i] >= 3 && t >= from && t < to && !(mt.k && mt.k.sev === 'noise')) { if (t < firstT) { firstT = t; firstF = f; } break; }
        }
        add({ sev: 'high', cat: 'Corrélation', bundle: comps.every(f => f.bundle === comps[0].bundle) ? comps[0].bundle : null, source: 'logs',
          title: `Incident corrélé : ${fids.length} composants en erreur simultanément (${fmtTime(from)}–${fmtTime(to)})`,
          count: total, first: from, last: to,
          detail: `Entre ${fmtDate(from)} et ${fmtDate(to)} :\n` + comps.slice(0, 8).map(f => `• ${fileLabel(f)} — ${plural(per.get(f.id), 'erreur')}`).join('\n') +
            (firstF ? `\nPremier composant en erreur : ${fileLabel(firstF)} à ${fmtDate(firstT)}.` : ''),
          why: 'Plusieurs composants se mettent en erreur dans la même fenêtre : cause commune probable (réseau, messaging, base de données, nœud, redéploiement).',
          action: 'Ouvrir la vue fusionnée sur cette fenêtre et remonter au premier composant touché.',
          filter: { files: fids, from, to, minLevel: 2 } });
      } else {
        const fid = fids[0];
        if (!soloSpikes.has(fid)) soloSpikes.set(fid, []);
        soloSpikes.get(fid).push({ from, to, v: per.get(fid) });
      }
    }
    for (const [fid, wins] of soloSpikes) {
      const f = files[fid];
      const total = wins.reduce((a, w) => a + w.v, 0);
      add({ sev: 'medium', cat: "Pic d'erreurs", bundle: f.bundle, source: 'logs',
        title: `${plural(wins.length, "pic", "pics")} d'erreurs dans ${f.container} (${f.pod})`, count: total,
        first: wins[0].from, last: wins[wins.length - 1].to,
        detail: wins.map(w => `• ${fmtDate(w.from)} → ${fmtTime(w.to)} : ${plural(w.v, 'erreur')}`).join('\n'),
        why: "Hausse soudaine des erreurs par rapport au niveau habituel du composant.",
        action: 'Lire les premières lignes de chaque pic pour identifier le déclencheur.',
        filter: { files: [fid], from: wins[0].from, to: wins[wins.length - 1].to, minLevel: 2 } });
    }

    /* --- 8. Intégrité et cohérence des bundles --- */
    for (const b of bundles) {
      if (!b.manifest) {
        add({ sev: 'info', cat: 'Collecte', bundle: b, source: 'manifest', title: 'manifest.json absent',
          detail: `${b.fileName} ne contient pas de manifest : les informations de pods (phase, redémarrages) sont incomplètes.`, why: '-', action: '-' });
      }
      if (b.missing.length) {
        add({ sev: 'low', cat: 'Collecte', bundle: b, source: 'manifest', title: `${plural(b.missing.length, 'fichier')} déclaré(s) dans le manifest mais absent(s) de l'archive`,
          detail: b.missing.slice(0, 10).join('\n'), why: 'Archive tronquée ou collecte interrompue.', action: 'Demander au client de régénérer le bundle.' });
      }
    }
    if (bundles.length >= 2) {
      const gens = bundles.filter(b => isFinite(b.generatedAt)).map(b => b.generatedAt);
      if (gens.length >= 2) {
        const gap = Math.max(...gens) - Math.min(...gens);
        if (gap > 3600e3) {
          add({ sev: 'info', cat: 'Collecte', bundle: null, source: 'manifest', title: 'Bundles générés à des moments éloignés',
            detail: `${(gap / 3600e3).toFixed(1)} h d'écart entre les générations : les fenêtres de temps ne se recouvrent que partiellement.`,
            why: "La corrélation entre bundles n'est fiable que sur la fenêtre commune.", action: 'Demander des bundles générés au même moment si besoin.' });
        }
      }
    }

    findings.sort((a, b) => L.SEV_ORDER[a.sev] - L.SEV_ORDER[b.sev] || (b.count || 0) - (a.count || 0));

    const scoreOf = list => Math.round(100 * Math.exp(-list.reduce((s, f) => s + SEV_W[f.sev], 0) / 80));
    const score = scoreOf(findings);
    for (const b of bundles) b.score = scoreOf(findings.filter(f => f.bundle === b));

    return { bundles, files, timeline, signatures, findings, score, tMin, tMax };
  }

  Object.assign(L, { options, loadBundle, analyze, parsePodYaml, fileLabel, fmtDate, fmtTime, plural,
    entry, lineText, lineRaw, globalOrder, ref, refFile, refIdx });
})(typeof window !== 'undefined' ? window : globalThis);
