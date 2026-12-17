/* User interface: loading, views, interactions. Everything runs client-side. */
(function () {
  'use strict';
  const L = window.LBA;
  const $ = (sel, el) => (el || document).querySelector(sel);
  const $$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));

  /* ---------------- Utilities ---------------- */
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ESC[c]);
  const nf = new Intl.NumberFormat('fr-FR');
  const num = n => nf.format(n || 0);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  function fmtTs(t, short) {
    if (!isFinite(t)) return '—';
    const d = new Date(t);
    const s = `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
    return short ? s : `${d.getUTCFullYear()}-${s}.${pad(d.getUTCMilliseconds(), 3)}`;
  }
  const fmtHM = t => { const d = new Date(t); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
  const fmtDay = t => { const d = new Date(t); return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}`; };
  const fmtRange = (a, b) => isFinite(a) ? `${fmtTs(a, true)} → ${new Date(a).toDateString() === new Date(b).toDateString() ? fmtHM(b) : fmtTs(b, true)} UTC` : '';
  const fmtBytes = n => n > 1e6 ? (n / 1e6).toFixed(1) + ' Mo' : n > 1e3 ? (n / 1e3).toFixed(0) + ' ko' : n + ' o';
  const debounce = (fn, ms) => { let h; return (...a) => { clearTimeout(h); h = setTimeout(() => fn(...a), ms); }; };
  // Badge et couleur d'un bundle : n'apparaissent que lorsque plusieurs bundles sont chargés.
  const BUNDLE_COLORS = ['var(--b1)', 'var(--b2)', 'var(--b3)', 'var(--b4)'];
  const bundleColor = b => BUNDLE_COLORS[Math.max(0, S.bundles.indexOf(b)) % BUNDLE_COLORS.length];
  const bundleTag = b => S.bundles.length < 2 ? ''
    : b ? `<span class="tag" style="color:${bundleColor(b)};border-color:${bundleColor(b)}" title="${esc(b.fileName)}">${esc(b.label.length > 18 ? b.label.slice(0, 17) + '…' : b.label)}</span>`
    : '<span class="tag both">Multi</span>';
  const LV_SHORT = ['DEBUG', 'INFO', 'WARN', 'ERROR', 'CRIT'];
  const MEM_WARN_BYTES = 1.5e9;

  const SEV_ICON = {
    critical: '<svg viewBox="0 0 12 12"><path d="M4 0.5h4L11.5 4v4L8 11.5H4L0.5 8V4z" fill="currentColor" opacity=".35"/><path d="M6 3v3.5M6 8.2v.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    high: '<svg viewBox="0 0 12 12"><path d="M6 1 11.5 11H.5z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M6 4.5v3M6 9.2v.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
    medium: '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M6 3.3v3.4M6 8.6v.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
    low: '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M6 5.5v3.2M6 3.4v.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
    info: '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M6 5.5v3.2M6 3.4v.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
    noise: '<svg viewBox="0 0 12 12"><path d="M1 7c1.5-3 3-3 5 0s3.5 3 5 0" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
  };
  const sevBadge = s => `<span class="sev ${s}">${SEV_ICON[s] || ''}${esc(L.SEV_LABEL[s])}</span>`;

  /* ---------------- State ---------------- */
  const S = {
    bundles: [], model: null, tab: 'overview',
    find: { sev: new Set(['critical', 'high', 'medium', 'low', 'info']), bundle: 'all', cat: 'all', q: '', open: new Set() },
    pods: { sort: 'err', dir: -1, q: '', bundle: 'all', onlyIssues: false, open: new Set() },
    sigs: { q: '', minL: 3, bundle: 'all', hideNoise: true },
    tl: { errorsOnly: false },
    logs: null,
  };
  const defaultLogFilter = () => ({ files: new Set(), levels: [true, true, true, true, true], hideNoise: true, q: '', regex: false,
    from: NaN, to: NaN, sig: -1, kb: null, http: 0, label: {} });
  S.logs = defaultLogFilter();

  /* ---------------- Loading ---------------- */
  const fileInput = $('#fileInput'), fileInput2 = $('#fileInput2');
  [fileInput, fileInput2].forEach(inp => inp.addEventListener('change', () => { handleFiles(inp.files); inp.value = ''; }));

  let dragDepth = 0;
  window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; showDrop(true); });
  window.addEventListener('dragleave', e => { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) showDrop(false); });
  window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth = 0; showDrop(false); handleFiles(e.dataTransfer.files); });
  function hasFiles(e) { return e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'); }
  function showDrop(on) {
    const welcome = !$('#welcome').hidden;
    $('#dropzone').classList.toggle('over', on && welcome);
    $('#dropOverlay').hidden = !(on && !welcome);
  }

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []).filter(f => /\.zip$/i.test(f.name) || f.type.includes('zip'));
    if (!files.length) { alert('Sélectionnez un ou plusieurs fichiers .zip'); return; }
    // Garde-fou mémoire : taille décompressée lue dans le répertoire central des ZIP (sans décompresser)
    const buffers = [];
    let totalBytes = S.bundles.reduce((s, b) => s + (b.totalBytes || 0), 0);
    for (const f of files) {
      try {
        const buf = await f.arrayBuffer();
        buffers.push(buf);
        totalBytes += L.openZip(buf).reduce((s, e) => s + e.size, 0);
      } catch (err) { buffers.push(null); }
    }
    if (totalBytes > MEM_WARN_BYTES && !confirm(
      `Les bundles représentent ${(totalBytes / 1e9).toFixed(1)} Go de logs décompressés.\n\n` +
      `Au-delà d'environ 1,5 Go, le navigateur risque de manquer de mémoire (onglet qui plante). ` +
      `Fermez les autres onglets lourds, ou demandez au client un bundle sur une période plus courte.\n\nContinuer quand même ?`)) return;
    show('loading');
    const list = $('#loadingList');
    list.innerHTML = files.map((f, i) => `<div class="load-item" id="ld${i}"><div class="name"><span>${esc(f.name)}</span><span class="pct">0 %</span></div>
      <div class="bar"><div style="width:0"></div></div><div class="sub">lecture…</div></div>`).join('');
    const loaded = [];
    for (let i = 0; i < files.length; i++) {
      const el = $('#ld' + i);
      try {
        const buf = buffers[i] || await files[i].arrayBuffer();
        buffers[i] = null;
        let last = 0;
        const b = await L.loadBundle(files[i].name, buf, (r, label) => {
          const now = performance.now();
          if (now - last < 60 && r < 1) return;
          last = now;
          $('.bar > div', el).style.width = (r * 100).toFixed(0) + '%';
          $('.pct', el).textContent = (r * 100).toFixed(0) + ' %';
          $('.sub', el).textContent = label;
        });
        $('.sub', el).textContent = `${b.label} — ${b.files.length} fichiers de log, ${b.pods.length} pods`;
        loaded.push(b);
      } catch (err) {
        console.error(err);
        el.classList.add('error');
        $('.sub', el).textContent = 'Erreur : ' + (err && err.message || err);
      }
    }
    for (const b of loaded) {
      // a bundle reloaded from the same file replaces the previous copy
      S.bundles = S.bundles.filter(x => x.fileName !== b.fileName);
      S.bundles.push(b);
    }
    if (!loaded.length) {
      setTimeout(() => show(S.bundles.length ? 'app' : 'welcome'), 2500);
      return;
    }
    reanalyze();
  }

  /* ---------------- VictoriaLogs (via server.py, URL saisie dans l'app ou --victorialogs) ---------------- */
  const vlDialog = $('#vlDialog');
  // Analyse des bases de données : --databases côté serveur, ou ?databases dans l'URL
  const setDatabases = on => {
    if (!on || L.options.databases) return;
    L.options.databases = true;
    if (S.bundles.length) reanalyze();
  };
  setDatabases(new URLSearchParams(location.search).has('databases'));
  fetch('api/config').then(r => r.ok ? r.json() : null).then(cfg => {
    if (!cfg) return;
    setDatabases(!!cfg.databases);
    // Dernière URL utilisée dans ce navigateur, sinon celle du serveur, sinon le port par défaut
    let saved = '';
    try { saved = localStorage.getItem('vlUrl') || ''; } catch (err) { /* stockage indisponible */ }
    $('#vlUrl').value = saved || cfg.victorialogs_url || 'http://127.0.0.1:9428';
    $('#vlBtn').hidden = false;
    $('#vlHint').hidden = false;
    $('#vlNote').textContent = "Le nœud de chaque pod et les redémarrages sont déduits des métadonnées des logs.";
  }).catch(() => {});
  $('#vlBtn').onclick = $('#vlLink').onclick = () => vlDialog.showModal();
  $('#vlCancel').onclick = () => vlDialog.close();
  $('#vlForm').addEventListener('submit', e => {
    e.preventDefault();
    vlDialog.close();
    const url = $('#vlUrl').value.trim();
    try { localStorage.setItem('vlUrl', url); } catch (err) { /* stockage indisponible */ }
    loadFromVictoriaLogs(url, $('#vlSince').value, $('#vlNs').value);
  });

  async function loadFromVictoriaLogs(url, since, ns) {
    show('loading');
    $('#loadingList').innerHTML = `<div class="load-item" id="ldVl"><div class="name"><span>VictoriaLogs ${esc(url)} — ${esc(since)}${ns.trim() ? ' — ' + esc(ns) : ''}</span><span class="pct"></span></div>
      <div class="bar"><div style="width:100%;opacity:.35"></div></div><div class="sub">requête en cours côté serveur…</div></div>`;
    try {
      const r = await fetch('api/vlogs/bundle?' + new URLSearchParams({ url, since, ns }));
      if (!r.ok) {
        let msg = 'HTTP ' + r.status;
        try { msg = (await r.json()).error || msg; } catch (err) { /* réponse non JSON */ }
        throw new Error(msg);
      }
      const name = r.headers.get('X-Bundle-Name') || `victorialogs-${since}.zip`;
      const summary = JSON.parse(r.headers.get('X-Bundle-Summary') || '{}');
      if (summary.truncated) alert(`La limite de lignes a été atteinte (${num(summary.lines)} lignes) : seule une partie de la fenêtre est chargée. Réduisez la fenêtre ou filtrez par namespace.`);
      const buf = await r.arrayBuffer();
      await handleFiles([new File([buf], name, { type: 'application/zip' })]);
    } catch (err) {
      console.error(err);
      const el = $('#ldVl');
      el.classList.add('error');
      $('.sub', el).textContent = 'Erreur : ' + (err && err.message || err);
      setTimeout(() => show(S.bundles.length ? 'app' : 'welcome'), 6000);
    }
  }

  function reanalyze() {
    if (!S.bundles.length) { S.model = null; renderChips(); show('welcome'); return; }
    S.model = L.analyze(S.bundles);
    S.find.open.clear(); S.pods.open.clear();
    maskCache.clear();
    S.logs = defaultLogFilter();
    renderChips();
    show('app');
    setTab(S.tab || 'overview', true);
  }

  function show(what) {
    $('#welcome').hidden = what !== 'welcome';
    $('#loading').hidden = what !== 'loading';
    $('#tabs').hidden = what !== 'app';
    $('#exportBtn').disabled = what !== 'app';
    $$('.view').forEach(v => { v.hidden = what !== 'app' || v.id !== 'view-' + S.tab; });
  }

  function renderChips() {
    $('#bundleChips').innerHTML = S.bundles.map(b => `<div class="bundle-chip" title="${esc(b.fileName)}">
      <span class="dot" style="background:${bundleColor(b)}"></span><span>${esc(b.label)}</span>
      <small>${isFinite(b.generatedAt) ? 'généré le ' + esc(fmtTs(b.generatedAt, true)) + ' UTC' : esc(b.fileName)}</small>
      <button data-rm="${b.id}" title="Retirer ce bundle" aria-label="Retirer">×</button></div>`).join('');
    $$('#bundleChips [data-rm]').forEach(btn => btn.onclick = () => {
      S.bundles = S.bundles.filter(b => b.id !== btn.dataset.rm);
      reanalyze();
    });
  }

  /* ---------------- Tabs ---------------- */
  $$('#tabs button').forEach(b => b.addEventListener('click', () => setTab(b.dataset.tab)));
  function setTab(tab, force) {
    S.tab = tab;
    $$('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    $$('.view').forEach(v => { v.hidden = v.id !== 'view-' + tab; });
    const visible = S.model.findings.filter(f => f.sev !== 'noise' && f.sev !== 'info');
    $('#findingsCount').textContent = visible.length;
    const R = { overview: renderOverview, findings: renderFindings, timeline: renderTimeline, pods: renderPods, signatures: renderSignatures, logs: renderLogs };
    R[tab]();
    if (tab !== 'logs') $('#main').scrollTop = 0;
  }
  window.addEventListener('resize', debounce(() => {
    if (!S.model) return;
    if (S.tab === 'timeline' || S.tab === 'overview') setTab(S.tab);
    if (S.tab === 'logs' && $('#vlist')) renderRows();
  }, 150));

  /* ---------------- Global statistics ---------------- */
  function stats(bundle) {
    const m = S.model;
    const files = m.files.filter(f => !bundle || f.bundle === bundle);
    const pods = (bundle ? [bundle] : m.bundles).flatMap(b => b.pods);
    let lines = 0, err = 0, warn = 0, noise = 0;
    for (const f of files) {
      lines += f.n; err += f.counts[3] + f.counts[4]; warn += f.counts[2];
      noise += f.noise;
    }
    // noise only applies to warnings in practice; subtract it on the appropriate side
    let noiseErr = 0;
    for (const f of files) if (f.noise) for (const [i, mt] of f.meta) if (mt.k && mt.k.sev === 'noise' && f.Lv[i] >= 3) noiseErr++;
    const restarts = pods.reduce((s, p) => s + Object.values(p.restarts || {}).reduce((a, b) => a + b, 0), 0);
    const restartedPods = pods.filter(p => Object.values(p.restarts || {}).some(n => n > 0)).length;
    return { files: files.length, lines, err: err - noiseErr, warn: warn - (noise - noiseErr), noise, restarts, pods: pods.length, restartedPods };
  }

  function healthState(score) {
    if (score >= 85) return { label: 'Sain', color: 'var(--good)', icon: '✓' };
    if (score >= 50) return { label: 'Dégradé', color: 'var(--sev-medium)', icon: '!' };
    return { label: 'Critique', color: 'var(--sev-critical)', icon: '✕' };
  }

  function scoreRing(score) {
    const st = healthState(score);
    const r = 32, c = 2 * Math.PI * r;
    return `<div class="score-ring"><svg width="76" height="76" viewBox="0 0 76 76">
      <circle cx="38" cy="38" r="${r}" fill="none" stroke="#2a2a2a" stroke-width="7"/>
      <circle cx="38" cy="38" r="${r}" fill="none" stroke="${st.color}" stroke-width="7" stroke-linecap="round"
        stroke-dasharray="${(c * score / 100).toFixed(1)} ${c.toFixed(1)}"/></svg><div class="val">${score}</div></div>`;
  }

  /* ---------------- Overview ---------------- */
  function renderOverview() {
    const m = S.model;
    const el = $('#view-overview');
    const sevCount = s => m.findings.filter(f => f.sev === s).length;
    const scoreCards = [];
    if (m.bundles.length > 1) scoreCards.push({ title: 'Santé globale', score: m.score, meta: `${m.bundles.length} bundles`, bundle: null });
    for (const b of m.bundles) {
      scoreCards.push({ title: b.label, score: b.score, bundle: b,
        meta: `${esc(b.fileName)} · ${b.hours ? b.hours + ' h de logs' : ''}${isFinite(b.generatedAt) ? ' · généré le ' + fmtTs(b.generatedAt, true) + ' UTC' : ''}` });
    }
    const st = stats(null);
    const top = m.findings.filter(f => f.sev !== 'noise' && f.sev !== 'info').slice(0, 8);
    const nodes = new Map();
    for (const b of m.bundles) for (const n of b.nodes) if (!nodes.has(n.name)) nodes.set(n.name, n);
    const podsByNode = new Map();
    for (const b of m.bundles) for (const p of b.pods) { if (!p.node) continue; podsByNode.set(p.node, (podsByNode.get(p.node) || 0) + 1); }

    el.innerHTML = `
      <div class="scores">${scoreCards.map(c => {
        const h = healthState(c.score);
        const fs = m.findings.filter(f => c.bundle ? f.bundle === c.bundle : true);
        const cnt = s => fs.filter(f => f.sev === s).length;
        return `<div class="card score-card">${scoreRing(c.score)}<div>
          <div class="label">${c.bundle ? bundleTag(c.bundle) + ' ' : ''}${esc(c.title)}</div>
          <div class="state" style="color:${h.color}">${h.icon} ${h.label}</div>
          <div class="meta">${cnt('critical')} critique(s) · ${cnt('high')} élevée(s) · ${cnt('medium')} moyenne(s) · ${cnt('low')} faible(s)</div>
          <div class="meta">${c.meta}</div></div></div>`;
      }).join('')}</div>

      <div class="kpis section">
        <div class="kpi ${st.restartedPods ? 'alert' : ''}"><div class="k">Pods redémarrés</div><div class="v">${st.restartedPods}</div><div class="s">sur ${st.pods} pods</div></div>
        <div class="kpi"><div class="k">Redémarrages de conteneurs</div><div class="v">${num(st.restarts)}</div><div class="s">dans la fenêtre</div></div>
        <div class="kpi ${st.err ? 'alert' : ''}"><div class="k">Lignes en erreur</div><div class="v">${num(st.err)}</div><div class="s">hors bruit connu</div></div>
        <div class="kpi"><div class="k">Warnings</div><div class="v">${num(st.warn)}</div><div class="s">${num(st.noise)} lignes de bruit masquées</div></div>
        <div class="kpi"><div class="k">Lignes analysées</div><div class="v">${num(st.lines)}</div><div class="s">${st.files} fichiers de log</div></div>
        <div class="kpi"><div class="k">Période couverte</div><div class="v" style="font-size:16px;padding-top:6px">${fmtTs(m.tMin, true)}</div><div class="s">→ ${fmtTs(m.tMax, true)} UTC</div></div>
      </div>

      <div class="grid cols-2 section">
        <div class="card">
          <div class="section-head"><h2>Principales anomalies</h2><a data-go="findings">Tout voir (${m.findings.filter(f => f.sev !== 'noise' && f.sev !== 'info').length})</a></div>
          ${top.length ? top.map(f => `<div class="finding-head" data-fid="${f.id}" style="padding:7px 4px">${sevBadge(f.sev)}<span class="title">${esc(f.title)}</span>${bundleTag(f.bundle)}</div>`).join('')
            : '<div class="empty">Aucune anomalie détectée 🎉</div>'}
        </div>
        <div class="card">
          <div class="section-head"><h2>Erreurs et warnings dans le temps</h2><a data-go="timeline">Chronologie détaillée</a></div>
          <div id="ovChart"></div>
          <h2 class="section">Nœuds</h2>
          <table class="data"><thead><tr><th>Nœud</th><th class="num">Pods</th></tr></thead><tbody>
          ${[...nodes.values()].map(n => `<tr><td class="mono">${esc(n.name)}</td>
            <td class="num">${podsByNode.get(n.name) || 0}</td></tr>`).join('') || '<tr><td colspan="2" class="dim">Aucune information de nœud dans le manifest</td></tr>'}
          </tbody></table>
        </div>
      </div>`;
    $$('[data-go]', el).forEach(a => a.onclick = () => setTab(a.dataset.go));
    $$('[data-fid]', el).forEach(r => r.onclick = () => { S.find.open = new Set([r.dataset.fid]); setTab('findings'); scrollToFinding(r.dataset.fid); });
    const combined = { err: new Array(m.timeline.nb).fill(0), warn: new Array(m.timeline.nb).fill(0) };
    for (const s of Object.values(m.timeline.series)) for (let i = 0; i < m.timeline.nb; i++) { combined.err[i] += s.err[i]; combined.warn[i] += s.warn[i]; }
    stackedChart($('#ovChart'), combined, { height: 150, onClick: (from, to) => openLogs({ from, to, minLevel: 2 }, `Fenêtre ${fmtRange(from, to)}`) });
  }

  function scrollToFinding(id) {
    requestAnimationFrame(() => { const el = document.querySelector(`.finding[data-id="${id}"]`); if (el) el.scrollIntoView({ block: 'center' }); });
  }

  /* ---------------- Findings ---------------- */
  function renderFindings() {
    const m = S.model, F = S.find;
    const el = $('#view-findings');
    const cats = [...new Set(m.findings.map(f => f.cat))].sort();
    const sevs = ['critical', 'high', 'medium', 'low', 'info', 'noise'];
    const counts = {}; sevs.forEach(s => counts[s] = m.findings.filter(f => f.sev === s).length);
    el.innerHTML = `
      <div class="toolbar">
        ${sevs.map(s => `<span class="chip-toggle ${F.sev.has(s) ? 'on' : ''}" data-sev="${s}">${SEV_ICON[s]}${esc(L.SEV_LABEL[s])} <span class="n">${counts[s]}</span></span>`).join('')}
        <span class="spacer"></span>
        <select id="fBundle"><option value="all">Tous les bundles</option>${m.bundles.map(b => `<option value="${b.id}" ${F.bundle === b.id ? 'selected' : ''}>${esc(b.label)}</option>`).join('')}<option value="none" ${F.bundle === 'none' ? 'selected' : ''}>Transverses</option></select>
        <select id="fCat"><option value="all">Toutes catégories</option>${cats.map(c => `<option ${F.cat === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
        <input id="fQ" type="search" placeholder="Rechercher dans les anomalies…" value="${esc(F.q)}">
        <button class="btn small" id="fExpand">Tout déplier</button>
      </div>
      <div id="findingList"></div>`;
    $$('[data-sev]', el).forEach(c => c.onclick = () => { F.sev.has(c.dataset.sev) ? F.sev.delete(c.dataset.sev) : F.sev.add(c.dataset.sev); renderFindings(); });
    $('#fBundle').onchange = e => { F.bundle = e.target.value; drawList(); };
    $('#fCat').onchange = e => { F.cat = e.target.value; drawList(); };
    $('#fQ').oninput = debounce(e => { F.q = e.target.value; drawList(); }, 150);
    $('#fExpand').onclick = () => {
      const list = filtered();
      const allOpen = list.every(f => F.open.has(f.id));
      list.forEach(f => allOpen ? F.open.delete(f.id) : F.open.add(f.id));
      drawList();
    };
    function filtered() {
      const q = F.q.toLowerCase();
      return m.findings.filter(f => F.sev.has(f.sev) &&
        (F.bundle === 'all' || (F.bundle === 'none' ? !f.bundle : f.bundle && f.bundle.id === F.bundle)) &&
        (F.cat === 'all' || f.cat === F.cat) &&
        (!q || (f.title + ' ' + f.detail + ' ' + f.cat).toLowerCase().includes(q)));
    }
    function drawList() {
      const list = filtered();
      const box = $('#findingList');
      if (!list.length) { box.innerHTML = '<div class="empty">Aucune anomalie ne correspond aux filtres.</div>'; return; }
      box.innerHTML = list.map(findingCard).join('');
      $$('.finding-head', box).forEach(h => h.onclick = () => {
        const card = h.parentElement, id = card.dataset.id;
        card.classList.toggle('open');
        card.classList.contains('open') ? F.open.add(id) : F.open.delete(id);
      });
      $$('[data-open-logs]', box).forEach(b => b.onclick = e => {
        e.stopPropagation();
        const f = m.findings.find(x => x.id === b.dataset.openLogs);
        openLogs(f.filter, f.title);
      });
      $$('[data-sample]', box).forEach(b => b.onclick = e => {
        e.stopPropagation();
        const f = m.findings.find(x => x.id === b.dataset.sample);
        openContext(f.sample);
      });
    }
    drawList();
  }

  function findingCard(f) {
    const open = S.find.open.has(f.id);
    const sample = f.sample ? `<div class="muted" style="margin-top:8px">Exemple (${esc(L.fileLabel(f.sample.f))}, ligne ${f.sample.n}) :</div>
      <pre>${esc(fmtTs(f.sample.t))}  ${esc(f.sample.r.slice(0, 2000))}</pre>` : '';
    return `<div class="finding ${f.sev} ${open ? 'open' : ''}" data-id="${f.id}">
      <div class="finding-head">
        <span class="chev">▶</span>${sevBadge(f.sev)}
        <span class="title">${esc(f.title)}</span>
        <span class="meta">
          ${f.count ? `<span class="nowrap">${num(f.count)} occ.</span>` : ''}
          ${isFinite(f.first) ? `<span class="nowrap">${esc(fmtRange(f.first, f.last))}</span>` : ''}
          <span class="cat">${esc(f.cat)}</span>${bundleTag(f.bundle)}
        </span>
      </div>
      <div class="finding-body">
        ${f.detail ? `<pre>${esc(f.detail)}</pre>` : ''}
        <dl class="kv">
          ${f.why && f.why !== '-' ? `<dt>Explication</dt><dd>${esc(f.why)}</dd>` : ''}
          ${f.action && f.action !== '-' ? `<dt>Piste d'action</dt><dd>${esc(f.action)}</dd>` : ''}
          <dt>Source</dt><dd>${esc(f.source)}${f.kb ? ` · règle <code>${esc(f.kb)}</code>` : ''}</dd>
        </dl>
        ${sample}
        <div style="display:flex;gap:8px">
          ${f.filter ? `<button class="btn small primary" data-open-logs="${f.id}">Voir les logs concernés →</button>` : ''}
          ${f.sample ? `<button class="btn small" data-sample="${f.id}">Voir l'exemple dans son contexte</button>` : ''}
        </div>
      </div></div>`;
  }

  /* ---------------- Charts ---------------- */
  const tip = $('#tooltip');
  function showTip(html, ev) {
    tip.innerHTML = html; tip.hidden = false;
    const r = tip.getBoundingClientRect();
    let x = ev.clientX + 14, y = ev.clientY + 14;
    if (x + r.width > innerWidth - 8) x = ev.clientX - r.width - 14;
    if (y + r.height > innerHeight - 8) y = ev.clientY - r.height - 14;
    tip.style.left = x + 'px'; tip.style.top = y + 'px';
  }
  const hideTip = () => { tip.hidden = true; };

  function niceMax(v) {
    if (v <= 5) return 5;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    for (const k of [1, 2, 2.5, 5, 10]) if (k * p >= v) return k * p;
    return 10 * p;
  }

  function timeTicks(t0, t1, W) {
    const span = t1 - t0;
    const cands = [300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 10800e3, 21600e3, 43200e3, 864e5];
    const step = cands.find(c => (span / c) * 70 <= W) || 864e5;
    const ticks = [];
    for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) ticks.push(t);
    return ticks;
  }

  /** Stacked bars: errors (bottom) + warnings (top). */
  function stackedChart(container, series, opt) {
    const tl = S.model.timeline;
    const W = Math.max(300, container.clientWidth || 600), H = opt.height || 160;
    const padL = 44, padR = 8, padT = 8, padB = 22;
    const iw = W - padL - padR, ih = H - padT - padB;
    const showWarn = !S.tl.errorsOnly;
    let max = 0;
    for (let i = 0; i < tl.nb; i++) max = Math.max(max, series.err[i] + (showWarn ? series.warn[i] : 0));
    max = niceMax(max);
    const bw = iw / tl.nb;
    const y = v => padT + ih - (v / max) * ih;
    const gap = bw > 4 ? 1 : 0;
    let bars = '', hits = '';
    for (let i = 0; i < tl.nb; i++) {
      const e = series.err[i], w = showWarn ? series.warn[i] : 0;
      const x = padL + i * bw + gap / 2, bwi = Math.max(1, bw - gap);
      if (e) bars += `<rect x="${x.toFixed(1)}" y="${y(e).toFixed(1)}" width="${bwi.toFixed(1)}" height="${(padT + ih - y(e)).toFixed(1)}" fill="var(--lvl-err)" rx="${bwi > 6 ? 2 : 0}"/>`;
      if (w) {
        const top = y(e + w), h = y(e) - top - (e ? 2 : 0);
        if (h > 0.4) bars += `<rect x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${bwi.toFixed(1)}" height="${h.toFixed(1)}" fill="var(--lvl-warn)" rx="${bwi > 6 ? 2 : 0}"/>`;
      }
      if (e || w) hits += `<rect class="bar-hit" data-i="${i}" x="${(padL + i * bw).toFixed(1)}" y="${padT}" width="${Math.max(bw, 2).toFixed(1)}" height="${ih}"/>`;
    }
    let grid = '', axis = '';
    for (const v of [0, max / 2, max]) {
      grid += `<line x1="${padL}" x2="${W - padR}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/>`;
      axis += `<text x="${padL - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${num(v)}</text>`;
    }
    const t1 = tl.t0 + tl.nb * tl.bucketMs;
    for (const t of timeTicks(tl.t0, t1, iw)) {
      const x = padL + ((t - tl.t0) / tl.bucketMs) * bw;
      const d = new Date(t);
      const label = d.getUTCHours() === 0 && d.getUTCMinutes() === 0 ? fmtDay(t) : fmtHM(t);
      axis += `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="middle">${label}</text>`;
    }
    container.classList.add('chart');
    container.innerHTML = `<svg width="${W}" height="${H}" role="img" aria-label="Erreurs et warnings par intervalle de ${tl.bucketMs / 60e3} minutes">
      <g class="grid">${grid}</g><g>${bars}</g><g class="axis">${axis}</g><g>${hits}</g></svg>
      <div class="legend"><span><span class="sw" style="background:var(--lvl-err)"></span>Erreurs</span>${showWarn ? '<span><span class="sw" style="background:var(--lvl-warn)"></span>Warnings</span>' : ''}<span class="dim">intervalles de ${tl.bucketMs / 60e3} min · UTC · bruit connu exclu · cliquez sur une barre pour voir les logs</span></div>`;
    $$('.bar-hit', container).forEach(r => {
      const i = +r.dataset.i, from = tl.t0 + i * tl.bucketMs, to = from + tl.bucketMs;
      r.onmousemove = ev => showTip(`<div class="tt-title">${fmtRange(from, to)}</div>
        <div class="tt-row"><span><span class="sw" style="background:var(--lvl-err)"></span>Erreurs</span><b>${num(series.err[i])}</b></div>
        ${showWarn ? `<div class="tt-row"><span><span class="sw" style="background:var(--lvl-warn)"></span>Warnings</span><b>${num(series.warn[i])}</b></div>` : ''}`, ev);
      r.onmouseleave = hideTip;
      r.onclick = () => { hideTip(); opt.onClick && opt.onClick(from, to); };
    });
  }

  /* ---------------- Timeline ---------------- */
  function renderTimeline() {
    const m = S.model, tl = m.timeline;
    const el = $('#view-timeline');
    const incidents = m.findings.filter(f => (f.cat === 'Corrélation' || f.cat === "Pic d'erreurs") && isFinite(f.first));
    el.innerHTML = `
      <div class="toolbar"><h2 style="margin:0">Chronologie</h2><span class="spacer"></span>
        <label class="check"><input type="checkbox" id="tlErr" ${S.tl.errorsOnly ? 'checked' : ''}> Erreurs seulement</label></div>
      <div class="card">${m.bundles.map(b => `<div class="chart-row-label">${bundleTag(b)} <b>${esc(b.label)}</b> <span class="dim">${esc(b.fileName)}</span></div><div id="tl-${b.id}"></div>`).join('')}</div>
      <div class="card section">
        <div class="section-head"><h2>Carte de chaleur des composants</h2><span class="dim">composants avec erreurs ou warnings (hors bruit) · rouge = erreurs, jaune = warnings seuls · cliquez sur une cellule</span></div>
        <div id="heatmap" class="heatmap"></div>
      </div>
      <div class="card section">
        <h2>Incidents et pics détectés</h2>
        ${incidents.length ? incidents.map(f => `<div class="finding-head" data-fid="${f.id}" style="padding:7px 4px">${sevBadge(f.sev)}<span class="title">${esc(f.title)}</span><span class="meta">${esc(fmtRange(f.first, f.last))}</span>${bundleTag(f.bundle)}</div>`).join('')
          : '<div class="empty">Aucun pic d\'erreurs détecté.</div>'}
      </div>`;
    $('#tlErr').onchange = e => { S.tl.errorsOnly = e.target.checked; renderTimeline(); };
    for (const b of m.bundles) {
      stackedChart($('#tl-' + b.id), tl.series[b.id], { height: 170, onClick: (from, to) => openLogs({ bundle: b.id, from, to, minLevel: 2 }, `${b.label} · ${fmtRange(from, to)}`) });
    }
    $$('[data-fid]', el).forEach(r => r.onclick = () => {
      const f = m.findings.find(x => x.id === r.dataset.fid);
      openLogs(f.filter, f.title);
    });
    renderHeatmap($('#heatmap'));
  }

  function renderHeatmap(container) {
    const m = S.model, tl = m.timeline;
    const rows = [];
    for (const f of m.files) {
      const err = new Int32Array(tl.nb), warn = new Int32Array(tl.nb);
      let te = 0, tw = 0;
      for (const [li, mt] of f.meta) {
        if (mt.k && mt.k.sev === 'noise') continue;
        const i = Math.floor((f.T[li] - tl.t0) / tl.bucketMs);
        if (i < 0 || i >= tl.nb) continue;
        if (f.Lv[li] >= 3) { err[i]++; te++; } else { warn[i]++; tw++; }
      }
      if (te || tw >= 5) rows.push({ f, err, warn, te, tw });
    }
    rows.sort((a, b) => b.te - a.te || b.tw - a.tw);
    const shown = rows.slice(0, 40);
    if (!shown.length) { container.innerHTML = '<div class="empty">Aucune erreur ni warning significatif.</div>'; return; }
    const labelW = 300, W = Math.max(500, container.clientWidth || 900), cw = (W - labelW - 70) / tl.nb, ch = 16;
    const H = shown.length * (ch + 2) + 26;
    let maxE = 1, maxW = 1;
    shown.forEach(r => { for (let i = 0; i < tl.nb; i++) { maxE = Math.max(maxE, r.err[i]); maxW = Math.max(maxW, r.warn[i]); } });
    const alpha = (v, max) => 0.25 + 0.75 * Math.log1p(v) / Math.log1p(max);
    let svg = '';
    shown.forEach((r, ri) => {
      const yy = ri * (ch + 2);
      const lab = `${r.f.pod}/${r.f.container}`;
      svg += `<text class="hm-label" data-file="${r.f.id}" x="0" y="${yy + 12}">${esc(lab.length > 44 ? '…' + lab.slice(-43) : lab)}</text>`;
      svg += `<rect x="${labelW}" y="${yy}" width="${(cw * tl.nb).toFixed(1)}" height="${ch}" fill="#1f1f1f"/>`;
      for (let i = 0; i < tl.nb; i++) {
        const e = r.err[i], w = r.warn[i];
        if (!e && !w) continue;
        const fill = e ? `rgba(220,60,61,${alpha(e, maxE).toFixed(2)})` : `rgba(251,179,21,${(alpha(w, maxW) * 0.7).toFixed(2)})`;
        svg += `<rect class="cell" data-r="${ri}" data-i="${i}" x="${(labelW + i * cw).toFixed(1)}" y="${yy}" width="${Math.max(cw - 0.5, 1).toFixed(1)}" height="${ch}" fill="${fill}"/>`;
      }
      svg += `<text x="${(labelW + cw * tl.nb + 8).toFixed(1)}" y="${yy + 12}" font-size="11" fill="var(--text-2)">${r.te ? `<tspan fill="#ff8a8a">${num(r.te)}</tspan>` : ''}${r.te && r.tw ? ' / ' : ''}${r.tw ? `<tspan fill="var(--lvl-warn)">${num(r.tw)}</tspan>` : ''}</text>`;
    });
    let axis = '';
    for (const t of timeTicks(tl.t0, tl.t0 + tl.nb * tl.bucketMs, cw * tl.nb)) {
      const x = labelW + ((t - tl.t0) / tl.bucketMs) * cw;
      axis += `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="middle">${new Date(t).getUTCHours() === 0 ? fmtDay(t) : fmtHM(t)}</text>`;
    }
    container.innerHTML = `<svg width="${W}" height="${H}">${svg}<g class="axis" style="font-size:11px;fill:var(--text-2)">${axis}</g></svg>
      ${rows.length > shown.length ? `<div class="dim" style="margin-top:6px">${rows.length - shown.length} composant(s) de plus non affiché(s)</div>` : ''}`;
    container.classList.add('chart');
    $$('rect.cell', container).forEach(c => {
      const r = shown[+c.dataset.r], i = +c.dataset.i, from = tl.t0 + i * tl.bucketMs, to = from + tl.bucketMs;
      c.onmousemove = ev => showTip(`<div class="tt-title">${esc(L.fileLabel(r.f))}</div><div class="dim">${fmtRange(from, to)}</div>
        <div class="tt-row"><span><span class="sw" style="background:var(--lvl-err)"></span>Erreurs</span><b>${num(r.err[i])}</b></div>
        <div class="tt-row"><span><span class="sw" style="background:var(--lvl-warn)"></span>Warnings</span><b>${num(r.warn[i])}</b></div>`, ev);
      c.onmouseleave = hideTip;
      c.onclick = () => { hideTip(); openLogs({ files: [r.f.id], from, to, minLevel: 2 }, `${r.f.container} · ${fmtRange(from, to)}`); };
    });
    $$('.hm-label', container).forEach(t => t.onclick = () => { const f = m.files[+t.dataset.file]; openLogs({ files: [f.id] }, L.fileLabel(f)); });
  }

  /* ---------------- Pods ---------------- */
  function renderPods() {
    const m = S.model, P = S.pods;
    const el = $('#view-pods');
    const rows = [];
    for (const b of m.bundles) for (const p of b.pods) {
      let err = 0, warn = 0, lines = 0, noise = 0;
      for (const f of p.files) { err += f.counts[3] + f.counts[4]; warn += f.counts[2]; lines += f.n; noise += f.noise; }
      const restarts = Object.values(p.restarts || {}).reduce((a, c) => a + c, 0);
      const issue = restarts > 0 || err > 0;
      rows.push({ p, b, err, warn: Math.max(0, warn - noise), lines, restarts, issue });
    }
    const keyF = { ns: r => r.p.ns, pod: r => r.p.name, node: r => r.p.node, restarts: r => r.restarts, err: r => r.err, warn: r => r.warn, lines: r => r.lines };
    const q = P.q.toLowerCase();
    const list = rows.filter(r => (P.bundle === 'all' || r.b.id === P.bundle) && (!P.onlyIssues || r.issue) &&
      (!q || (r.p.ns + '/' + r.p.name + ' ' + r.p.node).toLowerCase().includes(q)))
      .sort((a, b) => { const ka = keyF[P.sort](a), kb = keyF[P.sort](b); return (ka > kb ? 1 : ka < kb ? -1 : 0) * P.dir || b.err - a.err; });
    const th = (k, label, cls = '') => `<th class="${cls}" data-sort="${k}">${label}${P.sort === k ? (P.dir > 0 ? ' ▲' : ' ▼') : ''}</th>`;
    el.innerHTML = `
      <div class="toolbar">
        <select id="pBundle"><option value="all">Tous les bundles</option>${m.bundles.map(b => `<option value="${b.id}" ${P.bundle === b.id ? 'selected' : ''}>${esc(b.label)}</option>`).join('')}</select>
        <input id="pQ" type="search" placeholder="Filtrer (namespace, pod, nœud)…" value="${esc(P.q)}">
        <label class="check"><input type="checkbox" id="pIssues" ${P.onlyIssues ? 'checked' : ''}> Uniquement les pods à problème</label>
        <span class="spacer"></span><span class="dim">${list.length} pod(s)</span>
      </div>
      <div class="table-wrap"><table class="data"><thead><tr><th></th>${th('ns', 'Namespace')}${th('pod', 'Pod')}${th('node', 'Nœud')}
        ${th('restarts', 'Redém.', 'num')}${th('err', 'Erreurs', 'num')}${th('warn', 'Warnings', 'num')}${th('lines', 'Lignes', 'num')}</tr></thead>
        <tbody>${list.map(r => podRow(r)).join('')}</tbody></table></div>`;
    $('#pBundle').onchange = e => { P.bundle = e.target.value; renderPods(); };
    $('#pQ').oninput = debounce(e => { P.q = e.target.value; renderPods(); $('#pQ').focus(); const v = $('#pQ').value; $('#pQ').setSelectionRange(v.length, v.length); }, 200);
    $('#pIssues').onchange = e => { P.onlyIssues = e.target.checked; renderPods(); };
    $$('th[data-sort]', el).forEach(h => h.onclick = () => { const k = h.dataset.sort; if (P.sort === k) P.dir = -P.dir; else { P.sort = k; P.dir = ['ns', 'pod', 'node'].includes(k) ? 1 : -1; } renderPods(); });
    $$('tr[data-pod]', el).forEach(tr => tr.onclick = () => { const k = tr.dataset.pod; P.open.has(k) ? P.open.delete(k) : P.open.add(k); renderPods(); });
    $$('[data-file]', el).forEach(a => a.onclick = e => { e.stopPropagation(); const f = m.files[+a.dataset.file]; openLogs({ files: [f.id] }, L.fileLabel(f)); });
    $$('[data-podlogs]', el).forEach(a => a.onclick = e => { e.stopPropagation(); const [bid, key] = a.dataset.podlogs.split('|'); openLogs({ pod: key, bundle: bid }, key); });
  }

  function podRow(r) {
    const p = r.p, key = r.b.id + '|' + p.key, open = S.pods.open.has(key);
    let html = `<tr class="clickable" data-pod="${esc(key)}"><td>${bundleTag(r.b)}</td><td class="mono">${esc(p.ns)}</td><td class="mono">${esc(p.name)}</td>
      <td class="mono dim">${esc(p.node)}</td>
      <td class="num ${r.restarts ? 'n-warn' : 'zero'}">${r.restarts}</td><td class="num ${r.err ? 'n-err' : 'zero'}">${num(r.err)}</td>
      <td class="num ${r.warn ? 'n-warn' : 'zero'}">${num(r.warn)}</td><td class="num dim">${num(r.lines)}</td></tr>`;
    if (open) {
      const cs = Object.keys(p.restarts);
      html += `<tr class="sub"><td></td><td colspan="7">
        ${cs.length ? `<table class="data"><thead><tr><th>Conteneur</th><th class="num">Redém.</th><th>Dernière instance démarrée</th></tr></thead><tbody>
        ${cs.map(c => `<tr><td class="mono">${esc(c)}</td><td class="num">${p.restarts[c] || 0}</td>
          <td class="mono dim">${esc(p.lastRestart[c] || '—')}</td></tr>`).join('')}
        </tbody></table>` : ''}
        <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">
          ${p.files.length > 1 ? `<button class="btn small primary" data-podlogs="${esc(r.b.id + '|' + p.key)}">Tous les logs du pod (vue fusionnée)</button>` : ''}
          ${p.files.map(f => `<button class="btn small" data-file="${f.id}" ${f.n ? '' : 'disabled'}>${esc(f.container)}${f.previous ? ' (previous)' : ''} · ${num(f.n)} l.${f.counts[3] + f.counts[4] ? ` · <span class="n-err">${num(f.counts[3] + f.counts[4])} err.</span>` : ''}</button>`).join('')}
        </div></td></tr>`;
    }
    return html;
  }

  /* ---------------- Signatures ---------------- */
  function renderSignatures() {
    const m = S.model, G = S.sigs;
    const el = $('#view-signatures');
    const q = G.q.toLowerCase();
    const list = m.signatures.filter(s => s.maxL >= G.minL && (G.bundle === 'all' || s.bundle.id === G.bundle) &&
      (!G.hideNoise || !(s.kb && s.kb.sev === 'noise')) &&
      (!q || (s.sig + ' ' + s.comp + ' ' + (s.kb ? s.kb.title : '')).toLowerCase().includes(q)))
      .sort((a, b) => b.maxL - a.maxL || b.count - a.count);
    el.innerHTML = `
      <div class="toolbar">
        <select id="gL"><option value="3" ${G.minL === 3 ? 'selected' : ''}>Erreurs et critiques</option><option value="2" ${G.minL === 2 ? 'selected' : ''}>Warnings et plus</option></select>
        <select id="gBundle"><option value="all">Tous les bundles</option>${m.bundles.map(b => `<option value="${b.id}" ${G.bundle === b.id ? 'selected' : ''}>${esc(b.label)}</option>`).join('')}</select>
        <input id="gQ" type="search" placeholder="Rechercher une signature…" value="${esc(G.q)}">
        <label class="check"><input type="checkbox" id="gNoise" ${G.hideNoise ? 'checked' : ''}> Masquer le bruit connu</label>
        <span class="spacer"></span><span class="dim">${list.length} signature(s) · messages regroupés une fois les identifiants (UUID, IP, nombres) normalisés</span>
      </div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Niveau</th><th class="num">Occurrences</th><th>Composant</th><th>Signature</th><th>Pattern connu</th><th>Première</th><th>Dernière</th></tr></thead><tbody>
      ${list.slice(0, 500).map(s => `<tr class="clickable" data-sig="${s.idx}">
        <td><span class="${s.maxL >= 3 ? 'n-err' : 'n-warn'}">${LV_SHORT[s.maxL]}</span></td>
        <td class="num">${num(s.count)}</td><td class="mono nowrap">${bundleTag(s.bundle)} ${esc(s.comp)}</td>
        <td class="mono">${esc(s.sig)}</td>
        <td>${s.kb ? `${sevBadge(s.kb.sev)} <span class="muted">${esc(s.kb.title)}</span>` : '<span class="dim">—</span>'}</td>
        <td class="nowrap dim">${fmtTs(s.first, true)}</td><td class="nowrap dim">${fmtTs(s.last, true)}</td></tr>`).join('')}
      </tbody></table></div>`;
    $('#gL').onchange = e => { G.minL = +e.target.value; renderSignatures(); };
    $('#gBundle').onchange = e => { G.bundle = e.target.value; renderSignatures(); };
    $('#gNoise').onchange = e => { G.hideNoise = e.target.checked; renderSignatures(); };
    $('#gQ').oninput = debounce(e => { G.q = e.target.value; renderSignatures(); const i = $('#gQ'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }, 200);
    $$('tr[data-sig]', el).forEach(tr => tr.onclick = () => { const s = m.signatures.find(x => x.idx === +tr.dataset.sig); openLogs({ sig: s.idx }, 'Signature : ' + s.sig.slice(0, 80)); });
  }

  /* ---------------- Logs explorer ---------------- */
  const ROW_H = 20;
  let filteredRows = [];
  let selectedRef = null;   // référence (L.ref) de la ligne sélectionnée
  let pendingScrollTo = null;

  function openLogs(filter, label) {
    const m = S.model;
    const lf = defaultLogFilter();
    filter = filter || {};
    let files = null;
    if (filter.files) files = filter.files.slice();
    if (filter.pod) {
      const pf = m.files.filter(f => (f.ns + '/' + f.pod) === filter.pod && (!filter.bundle || f.bundle.id === filter.bundle)).map(f => f.id);
      files = files ? files.filter(id => pf.includes(id)) : pf;
    } else if (filter.bundle) {
      const bf = m.files.filter(f => f.bundle.id === filter.bundle).map(f => f.id);
      files = files ? files.filter(id => bf.includes(id)) : bf;
    }
    if (filter.node) {
      const nf2 = m.files.filter(f => { const p = f.bundle.podMap.get(f.ns + '/' + f.pod); return p && p.node === filter.node; }).map(f => f.id);
      files = files ? files.filter(id => nf2.includes(id)) : nf2;
    }
    if (files) lf.files = new Set(files);
    if (filter.minLevel != null) lf.levels = lf.levels.map((_, i) => i >= filter.minLevel);
    if (isFinite(filter.from)) lf.from = filter.from;
    if (isFinite(filter.to)) lf.to = filter.to;
    if (filter.sig != null) lf.sig = filter.sig;
    if (filter.kb) {
      lf.kb = filter.kb;
      const rule = L.KB.find(r => r.id === filter.kb);
      if (rule && rule.sev === 'noise') lf.hideNoise = false;
    }
    if (filter.http) lf.http = filter.http;
    if (filter.q) { lf.q = filter.q; lf.regex = !!filter.regex; }
    lf.label = { text: label || '' };
    S.logs = lf;
    selectedRef = null;
    setTab('logs');
  }

  function openContext(en) {
    const lf = defaultLogFilter();
    lf.files = new Set([en.f.id]);
    lf.hideNoise = false;
    lf.label = { text: 'Contexte : ' + L.fileLabel(en.f) };
    S.logs = lf;
    selectedRef = L.ref(en.f.id, en.i);
    pendingScrollTo = selectedRef;
    setTab('logs');
  }

  function buildMatcher(q, regex) {
    if (!q) return null;
    const src = regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      new RegExp(src, 'i');
      // 'm' : ^ et $ s'appliquent à chaque ligne lors du balayage du texte complet
      // Une regex ancrée (^ ou $) est testée ligne par ligne sur le texte affiché (sans l'horodatage k8s)
      const lineMode = regex && /(^|[^\\])[\^$]/.test(q);
      return { key: (regex ? 'r:' : 't:') + q, re: new RegExp(src, 'gi'), scan: new RegExp(src, 'gim'), line: lineMode ? new RegExp(src, 'i') : null };
    } catch (e) { return { error: e.message }; }
  }

  /* Masque des lignes correspondant à la recherche : balayage du texte complet du fichier
     (beaucoup plus rapide que de tester chaque ligne), puis recherche dichotomique de la ligne. */
  const maskCache = new Map(); // fileId -> {key, mask}
  function searchMask(f, matcher) {
    const c = maskCache.get(f.id);
    if (c && c.key === matcher.key) return c.mask;
    const mask = new Uint8Array(f.n);
    if (matcher.line) {
      for (let i = 0; i < f.n; i++) if (matcher.line.test(L.lineText(f, i))) mask[i] = 1;
      maskCache.set(f.id, { key: matcher.key, mask });
      return mask;
    }
    const re = matcher.scan, text = f.text, off = f.off, end = f.end;
    re.lastIndex = 0;
    let mm, guard = 0;
    while ((mm = re.exec(text))) {
      const at = mm.index;
      let lo = 0, hi = f.n - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (off[mid] <= at) lo = mid; else hi = mid - 1; }
      if (at < end[lo] || (mm[0].length === 0 && at === end[lo])) mask[lo] = 1;
      // passer à la ligne suivante
      const next = (lo + 1 < f.n) ? off[lo + 1] : text.length;
      re.lastIndex = Math.max(at + Math.max(mm[0].length, 1), next);
      if (++guard > 5e7) break;
    }
    maskCache.set(f.id, { key: matcher.key, mask });
    return mask;
  }

  function computeFiltered() {
    const m = S.model, F = S.logs;
    const matcher = buildMatcher(F.q, F.regex);
    if (matcher && matcher.error) return { rows: [], error: matcher.error };
    const sel = F.files.size ? F.files : null;
    const files = sel ? m.files.filter(f => sel.has(f.id)) : m.files;
    const lv = F.levels, from = F.from, to = F.to;
    const hasFrom = isFinite(from), hasTo = isFinite(to);
    const needMeta = F.hideNoise || F.sig >= 0 || !!F.kb;
    const minL = F.sig >= 0 || F.kb ? 2 : 0;
    const masks = matcher ? new Map(files.map(f => [f.id, searchMask(f, matcher)])) : null;
    const test = (f, i) => {
      const l = f.Lv[i];
      if (!lv[l] || l < minL) return false;
      const t = f.T[i];
      if (hasFrom && !(t >= from)) return false;
      if (hasTo && !(t < to)) return false;
      if (needMeta && l >= 2) {
        const mt = f.meta.get(i);
        if (F.hideNoise && mt && mt.k && mt.k.sev === 'noise') return false;
        if (F.sig >= 0 && (!mt || mt.s !== F.sig)) return false;
        if (F.kb && (!mt || !mt.k || mt.k.id !== F.kb)) return false;
      }
      if (F.http && !(f.H && ((f.H[i] / 100) | 0) === F.http)) return false;
      if (masks && !masks.get(f.id)[i]) return false;
      return true;
    };
    const out = [];
    if (files.length === 1) {
      const f = files[0], base = L.ref(f.id, 0);
      for (let i = 0; i < f.n; i++) if (test(f, i)) out.push(base + i);
    } else {
      // vue fusionnée : parcours de l'ordre chronologique global (calculé une seule fois)
      const order = L.globalOrder(m);
      const fl = m.files;
      for (let k = 0; k < order.length; k++) {
        const r = order[k], fid = L.refFile(r);
        if (sel && !sel.has(fid)) continue;
        if (test(fl[fid], L.refIdx(r))) out.push(r);
      }
    }
    return { rows: out, matcher };
  }

  function renderLogs() {
    const el = $('#view-logs');
    const m = S.model, F = S.logs;
    el.innerHTML = `<div class="logs-layout">
      <aside class="logs-side">
        <div class="side-actions">
          <button class="btn small" id="lgAll">Tous</button>
          <button class="btn small" id="lgErr">Fichiers en erreur</button>
          <button class="btn small" id="lgNone">Aucun</button>
        </div>
        <div class="tree" id="lgTree"></div>
      </aside>
      <div class="logs-main">
        <div class="logs-filters">
          <input type="search" id="lgQ" placeholder="Rechercher dans les logs (texte, ou expression régulière)…" value="${esc(F.q)}">
          <label class="check"><input type="checkbox" id="lgRe" ${F.regex ? 'checked' : ''}> Regex</label>
          ${['Debug', 'Info', 'Warn', 'Erreur', 'Critique'].map((n, i) => `<label class="check"><input type="checkbox" data-lv="${i}" ${F.levels[i] ? 'checked' : ''}> ${n}</label>`).join('')}
          <label class="check" title="Masque les lignes reconnues comme bruit bénin par la base de connaissances"><input type="checkbox" id="lgNoise" ${F.hideNoise ? 'checked' : ''}> Masquer le bruit</label>
          <span class="dim">De</span><input type="datetime-local" id="lgFrom" step="60" value="${isFinite(F.from) ? new Date(F.from).toISOString().slice(0, 16) : ''}">
          <span class="dim">à</span><input type="datetime-local" id="lgTo" step="60" value="${isFinite(F.to) ? new Date(F.to).toISOString().slice(0, 16) : ''}">
          <span class="dim">UTC</span>
          <button class="btn small" id="lgReset">Réinitialiser</button>
          <button class="btn small" id="lgExport" title="Télécharge les lignes affichées (fichiers cochés + filtres actifs) dans un fichier .log">Exporter la vue</button>
        </div>
        <div class="active-filters" id="lgChips"></div>
        <div class="logs-status"><span id="lgCount"></span><span class="dim">Clic sur une ligne : détail · double-clic : contexte complet du fichier</span></div>
        <div class="vlist" id="vlist"><div class="spacer" id="vspacer"></div></div>
        <div class="detail" id="lgDetail" hidden></div>
      </div></div>`;
    renderTree();
    const refresh = debounce(() => applyLogFilter(), 200);
    $('#lgQ').oninput = e => { F.q = e.target.value; refresh(); };
    $('#lgRe').onchange = e => { F.regex = e.target.checked; applyLogFilter(); };
    $$('[data-lv]', el).forEach(c => c.onchange = () => { F.levels[+c.dataset.lv] = c.checked; applyLogFilter(); });
    $('#lgNoise').onchange = e => { F.hideNoise = e.target.checked; applyLogFilter(); };
    const parseLocal = v => v ? Date.parse(v + ':00Z') : NaN;
    $('#lgFrom').onchange = e => { F.from = parseLocal(e.target.value); applyLogFilter(); };
    $('#lgTo').onchange = e => { F.to = parseLocal(e.target.value); applyLogFilter(); };
    $('#lgReset').onclick = () => { S.logs = defaultLogFilter(); selectedRef = null; renderLogs(); };
    $('#lgExport').onclick = exportLogView;
    $('#lgAll').onclick = () => { F.files.clear(); renderTree(); applyLogFilter(); };
    $('#lgNone').onclick = () => { F.files = new Set([-1]); renderTree(); applyLogFilter(); };
    $('#lgErr').onclick = () => { F.files = new Set(m.files.filter(f => f.counts[3] + f.counts[4] > 0).map(f => f.id)); renderTree(); applyLogFilter(); };
    const vl = $('#vlist');
    vl.addEventListener('scroll', () => requestAnimationFrame(renderRows));
    vl.addEventListener('wheel', () => {}, { passive: true });
    vl.addEventListener('click', e => {
      const row = e.target.closest('.vrow'); if (!row) return;
      selectedRef = filteredRows[+row.dataset.i]; renderRows(); renderDetail();
    });
    vl.addEventListener('dblclick', e => {
      const row = e.target.closest('.vrow'); if (!row) return;
      openContext(refEntry(filteredRows[+row.dataset.i]));
    });
    applyLogFilter();
  }

  function renderTree() {
    const m = S.model, F = S.logs;
    const sel = f => F.files.size === 0 || F.files.has(f.id);
    const cnt = f => { const e = f.counts[3] + f.counts[4], w = Math.max(0, f.counts[2] - f.noise);
      return `${e ? `<span class="cnt n-err">${num(e)}</span>` : ''}${w ? ` <span class="cnt n-warn">${num(w)}</span>` : ''}`; };
    let html = '';
    for (const b of m.bundles) {
      const byNs = new Map();
      for (const f of b.files) {
        if (!byNs.has(f.ns)) byNs.set(f.ns, new Map());
        const pods = byNs.get(f.ns);
        if (!pods.has(f.pod)) pods.set(f.pod, []);
        pods.get(f.pod).push(f);
      }
      html += `<details open><summary>${bundleTag(b)} <span class="sname">${esc(b.label)}</span></summary>`;
      for (const [ns, pods] of [...byNs].sort()) {
        const nsFiles = [...pods.values()].flat();
        const nsErr = nsFiles.reduce((s, f) => s + f.counts[3] + f.counts[4], 0);
        const hasSel = F.files.size > 0 && nsFiles.some(f => F.files.has(f.id));
        html += `<details class="lvl-1" ${hasSel ? 'open' : ''}><summary><input type="checkbox" data-group="${esc(nsFiles.map(f => f.id).join(','))}" ${nsFiles.every(sel) ? 'checked' : ''}><span class="sname">${esc(ns)}</span>${nsErr ? `<span class="cnt n-err">${num(nsErr)}</span>` : ''}</summary>`;
        for (const [pod, fs] of [...pods].sort()) {
          const pe = fs.reduce((s, f) => s + f.counts[3] + f.counts[4], 0);
          html += `<details class="lvl-2" ${F.files.size > 0 && fs.some(f => F.files.has(f.id)) ? 'open' : ''}><summary><input type="checkbox" data-group="${fs.map(f => f.id).join(',')}" ${fs.every(sel) ? 'checked' : ''}><span class="sname" title="${esc(pod)}">${esc(pod)}</span>${pe ? `<span class="cnt n-err">${num(pe)}</span>` : ''}</summary>`;
          for (const f of fs) {
            html += `<div class="file ${f.n ? '' : 'empty-file'}" data-fid="${f.id}" title="${esc(f.path)} · ${fmtBytes(f.size)}"><input type="checkbox" data-one="${f.id}" ${sel(f) ? 'checked' : ''}><span class="fname">${esc(f.container)}${f.previous ? ' (prev)' : ''}</span>${cnt(f)}</div>`;
          }
          html += '</details>';
        }
        html += '</details>';
      }
      html += '</details>';
    }
    const tree = $('#lgTree');
    tree.innerHTML = html;
    const allIds = () => m.files.map(f => f.id);
    const setSel = (ids, on) => {
      if (F.files.size === 0) F.files = new Set(allIds());
      F.files.delete(-1);
      ids.forEach(id => on ? F.files.add(id) : F.files.delete(id));
      if (F.files.size === m.files.length) F.files.clear();
      if (F.files.size === 0 && !on) F.files.add(-1);
    };
    $$('input[data-group]', tree).forEach(c => {
      c.onclick = e => e.stopPropagation();
      c.onchange = () => { setSel(c.dataset.group.split(',').map(Number), c.checked); renderTree(); applyLogFilter(); };
    });
    $$('input[data-one]', tree).forEach(c => {
      c.onclick = e => e.stopPropagation();
      c.onchange = () => { setSel([+c.dataset.one], c.checked); renderTree(); applyLogFilter(); };
    });
    $$('.file', tree).forEach(d => d.onclick = () => { F.files = new Set([+d.dataset.fid]); renderTree(); applyLogFilter(); });
  }

  /* Export de la vue courante : lignes brutes (horodatage k8s compris), dans l'ordre affiché,
     sans les codes couleur du terminal (comme à l'affichage).
     Vue fusionnée : chaque ligne est préfixée par namespace/pod/conteneur. */
  function exportLogView() {
    const m = S.model, rows = filteredRows;
    if (!rows.length) return;
    const fids = new Set();
    for (let k = 0; k < rows.length && fids.size < 2; k++) fids.add(L.refFile(rows[k]));
    const merged = fids.size > 1;
    const parts = [], labels = new Map();
    let chunk = [];
    for (let k = 0; k < rows.length; k++) {
      const f = m.files[L.refFile(rows[k])];
      const i = L.refIdx(rows[k]);
      let line = L.lineRaw(f, i);
      if (f.A && f.A[i]) line = L.stripAnsi(line);
      if (merged) {
        if (!labels.has(f.id)) labels.set(f.id, L.fileLabel(f) + ' | ');
        line = labels.get(f.id) + line;
      }
      chunk.push(line);
      if (chunk.length === 10000) { parts.push(chunk.join('\n') + '\n'); chunk = []; }
    }
    if (chunk.length) parts.push(chunk.join('\n') + '\n');
    const one = merged ? null : m.files[[...fids][0]];
    const name = one ? `${one.ns}_${one.pod}_${one.container}${one.previous ? '.previous' : ''}` : 'logs';
    const ts = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(parts, { type: 'text/plain;charset=utf-8' }));
    a.download = `${name.replace(/[^\w.-]+/g, '_')}-${ts}.log`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  let currentMatcher = null;
  const refEntry = r => { const f = S.model.files[L.refFile(r)]; return L.entry(f, L.refIdx(r)); };

  /* Liste virtuelle à échelle compressée : la hauteur du conteneur est plafonnée (les navigateurs
     limitent la hauteur d'un élément à ~17-33 M px) et la position de défilement est mise à l'échelle. */
  const MAX_SCROLL_PX = 6e6;
  const totalPx = () => Math.min(filteredRows.length * ROW_H, MAX_SCROLL_PX);
  function firstRowAt(scrollTop, viewH) {
    const real = filteredRows.length * ROW_H;
    if (real <= MAX_SCROLL_PX) return scrollTop / ROW_H;
    const maxTop = Math.max(1, MAX_SCROLL_PX - viewH);
    const maxRow = Math.max(0, filteredRows.length - viewH / ROW_H);
    return (scrollTop / maxTop) * maxRow;
  }
  function scrollTopFor(rowIdx, viewH) {
    const real = filteredRows.length * ROW_H;
    if (real <= MAX_SCROLL_PX) return rowIdx * ROW_H;
    const maxTop = Math.max(1, MAX_SCROLL_PX - viewH);
    const maxRow = Math.max(1, filteredRows.length - viewH / ROW_H);
    return (rowIdx / maxRow) * maxTop;
  }
  function scrollToRow(idx, center) {
    const vl = $('#vlist');
    const target = center ? idx - Math.floor(vl.clientHeight / ROW_H / 2) : idx;
    vl.scrollTop = scrollTopFor(Math.max(0, target), vl.clientHeight);
  }

  function applyLogFilter() {
    const F = S.logs, m = S.model;
    const t0 = performance.now();
    const res = computeFiltered();
    filteredRows = res.rows;
    currentMatcher = res.matcher && !res.matcher.error ? res.matcher : null;
    const dt = performance.now() - t0;
    const total = m.files.reduce((s, f) => s + f.n, 0);
    $('#lgCount').innerHTML = res.error ? `<span class="n-err">Regex invalide : ${esc(res.error)}</span>`
      : `<b>${num(filteredRows.length)}</b> ligne(s) sur ${num(total)} · ${F.files.size && !F.files.has(-1) ? F.files.size + ' fichier(s)' : F.files.has(-1) ? 'aucun fichier' : 'tous les fichiers'}${(F.files.size === 0 || F.files.size > 1) && !F.files.has(-1) ? ' · vue fusionnée triée par horodatage' : ''} <span class="dim">(${dt.toFixed(0)} ms)</span>`;
    const chips = [];
    if (F.label && F.label.text) chips.push(['label', '📌 ' + F.label.text]);
    if (F.sig >= 0) { const sg = m.signatures.find(x => x.idx === F.sig); chips.push(['sig', 'Signature : ' + (sg ? sg.sig.slice(0, 90) : F.sig)]); }
    if (F.kb) { const r = L.KB.find(x => x.id === F.kb); chips.push(['kb', 'Pattern : ' + (r ? r.title : F.kb)]); }
    if (F.http) chips.push(['http', `HTTP ${F.http}xx`]);
    if (isFinite(F.from) || isFinite(F.to)) chips.push(['time', `Période : ${isFinite(F.from) ? fmtTs(F.from, true) : '…'} → ${isFinite(F.to) ? fmtTs(F.to, true) : '…'}`]);
    $('#lgChips').innerHTML = chips.map(([k, t]) => `<span class="fchip"><span title="${esc(t)}">${esc(t)}</span><button data-rmf="${k}" title="Retirer">×</button></span>`).join('');
    $$('[data-rmf]').forEach(b => b.onclick = () => {
      const k = b.dataset.rmf;
      if (k === 'sig') F.sig = -1; if (k === 'kb') F.kb = null; if (k === 'http') F.http = 0; if (k === 'label') F.label = {};
      if (k === 'time') { F.from = NaN; F.to = NaN; $('#lgFrom').value = ''; $('#lgTo').value = ''; }
      applyLogFilter();
    });
    $('#lgExport').disabled = filteredRows.length === 0;
    $('#vspacer').style.height = totalPx() + 'px';
    const vl = $('#vlist');
    if (pendingScrollTo != null) {
      const idx = filteredRows.indexOf(pendingScrollTo);
      pendingScrollTo = null;
      if (idx >= 0) { scrollToRow(idx, true); flashRef = filteredRows[idx]; }
    } else if (selectedRef != null && filteredRows.includes(selectedRef)) {
      // la sélection reste visible
    } else {
      vl.scrollTop = 0;
      selectedRef = null;
    }
    renderRows();
    renderDetail();
  }

  let flashRef = null;
  function highlight(text, matcher) {
    if (!matcher || !matcher.re) return esc(text);
    let out = '', last = 0, mm, guard = 0;
    matcher.re.lastIndex = 0;
    while ((mm = matcher.re.exec(text)) && guard++ < 50) {
      if (!mm[0].length) { matcher.re.lastIndex++; continue; }
      out += esc(text.slice(last, mm.index)) + '<mark>' + esc(mm[0]) + '</mark>';
      last = mm.index + mm[0].length;
    }
    return out + esc(text.slice(last));
  }

  function renderRows() {
    const vl = $('#vlist'), sp = $('#vspacer');
    if (!vl) return;
    const m = S.model;
    const multi = S.logs.files.size !== 1;
    const viewH = vl.clientHeight;
    const first = firstRowAt(vl.scrollTop, viewH);
    const start = Math.max(0, Math.floor(first) - 5);
    const end = Math.min(filteredRows.length, Math.ceil(first + viewH / ROW_H) + 5);
    // position des lignes relative à la zone visible (compatible avec l'échelle compressée)
    const offsetPx = vl.scrollTop - (first - start) * ROW_H;
    let html = '';
    for (let i = start; i < end; i++) {
      const r = filteredRows[i];
      const f = m.files[L.refFile(r)], li = L.refIdx(r);
      const l = f.Lv[li], mt = l >= 2 ? f.meta.get(li) : null;
      let text = L.lineText(f, li);
      if (text.length > 1200) text = text.slice(0, 1200) + '…';
      const src = multi ? `${f.pod}/${f.container}` : f.container;
      html += `<div class="vrow l${l}${mt && mt.k && mt.k.sev === 'noise' ? ' noise' : ''}${r === selectedRef ? ' sel' : ''}${r === flashRef ? ' flash' : ''}" data-i="${i}" style="top:${(offsetPx + (i - start) * ROW_H).toFixed(1)}px">
        <span class="ts">${fmtTs(f.T[li])}</span><span class="lv">${LV_SHORT[l]}</span>${multi ? `<span class="src" title="${esc(L.fileLabel(f))}">${esc(src)}</span>` : ''}<span class="msg">${highlight(text, currentMatcher)}</span></div>`;
    }
    flashRef = null;
    sp.innerHTML = html || (filteredRows.length ? '' : '<div class="empty">Aucune ligne ne correspond aux filtres.</div>');
  }

  function renderDetail() {
    const box = $('#lgDetail');
    if (!box) return;
    if (selectedRef == null) { box.hidden = true; return; }
    const en = refEntry(selectedRef);
    box.hidden = false;
    const sig = en.s >= 0 ? S.model.signatures.find(x => x.idx === en.s) : null;
    box.innerHTML = `<div class="detail-head">${bundleTag(en.f.bundle)}<span class="mono">${esc(en.f.path)}</span><span>ligne ${en.n}</span><span>${fmtTs(en.t)} UTC</span>
      <span class="spacer"></span>
      <button class="btn small" id="dtCtx">Voir dans le contexte</button>
      ${sig ? `<button class="btn small" id="dtSig">Toutes les occurrences (${num(sig.count)})</button>` : ''}
      <button class="btn small" id="dtCopy">Copier</button>
      <button class="btn small" id="dtClose">×</button></div>
      <pre>${highlight(en.r, currentMatcher)}</pre>
      ${en.k ? `<div class="kb-box">${sevBadge(en.k.sev)} <b>${esc(en.k.title)}</b><div class="muted" style="margin-top:4px">${esc(en.k.why)}</div>${en.k.action !== '-' ? `<div style="margin-top:4px">→ ${esc(en.k.action)}</div>` : ''}</div>` : ''}`;
    $('#dtCtx').onclick = () => openContext(en);
    if (sig) $('#dtSig').onclick = () => openLogs({ sig: sig.idx }, 'Signature : ' + sig.sig.slice(0, 80));
    $('#dtCopy').onclick = () => navigator.clipboard && navigator.clipboard.writeText(L.lineRaw(en.f, en.i));
    $('#dtClose').onclick = () => { selectedRef = null; renderRows(); renderDetail(); };
  }

  document.addEventListener('keydown', e => {
    if (S.tab !== 'logs' || !S.model || /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'j' || e.key === 'k') {
      if (!filteredRows.length) return;
      e.preventDefault();
      let i = selectedRef != null ? filteredRows.indexOf(selectedRef) : -1;
      i = Math.min(filteredRows.length - 1, Math.max(0, i + (e.key === 'ArrowDown' || e.key === 'j' ? 1 : -1)));
      selectedRef = filteredRows[i];
      const vl = $('#vlist');
      const first = firstRowAt(vl.scrollTop, vl.clientHeight), rowsInView = vl.clientHeight / ROW_H;
      if (i < first) scrollToRow(i, false);
      else if (i + 1 > first + rowsInView) scrollToRow(Math.ceil(i + 1 - rowsInView), false);
      renderRows(); renderDetail();
    } else if (e.key === 'Escape') { selectedRef = null; renderRows(); renderDetail(); }
    else if (e.key === '/') { e.preventDefault(); $('#lgQ').focus(); }
  });

  /* ---------------- Markdown export ---------------- */
  $('#exportBtn').onclick = () => {
    const m = S.model;
    if (!m) return;
    const st = stats(null);
    const lines = [];
    lines.push('# Rapport d\'analyse des log bundles', '');
    lines.push(`_Généré le ${new Date().toISOString().replace('T', ' ').slice(0, 16)} UTC par K8s Log Analyzer_`, '');
    lines.push('## Bundles analysés', '');
    lines.push('| Bundle | Fichier | Généré le | Fenêtre | Score |', '|---|---|---|---|---|');
    for (const b of m.bundles) lines.push(`| ${b.label} | ${b.fileName} | ${isFinite(b.generatedAt) ? fmtTs(b.generatedAt, true) + ' UTC' : '?'} | ${b.hours ? b.hours + ' h' : '?'} | ${b.score}/100 (${healthState(b.score).label}) |`);
    lines.push('', `**Santé globale : ${m.score}/100 (${healthState(m.score).label})** — ${st.restartedPods} pod(s) redémarré(s) sur ${st.pods}, ${num(st.restarts)} redémarrage(s), ${num(st.err)} ligne(s) en erreur, ${num(st.warn)} warning(s) (hors bruit connu), ${num(st.lines)} lignes analysées.`, '');
    const nodes = new Map(); for (const b of m.bundles) for (const n of b.nodes) nodes.set(n.name, n);
    if (nodes.size) {
      lines.push('## Nœuds', '');
      for (const n of nodes.values()) lines.push(`- **${n.name}**`);
      lines.push('');
    }
    lines.push('## Anomalies', '');
    const groups = ['critical', 'high', 'medium', 'low', 'info'];
    for (const s of groups) {
      const fs = m.findings.filter(f => f.sev === s);
      if (!fs.length) continue;
      lines.push(`### ${L.SEV_LABEL[s]} (${fs.length})`, '');
      for (const f of fs) {
        lines.push(`#### ${f.title}`);
        lines.push(`- **Catégorie** : ${f.cat} · **Bundle** : ${f.bundle ? f.bundle.label : 'transverse'}${f.count ? ` · **Occurrences** : ${f.count}` : ''}${isFinite(f.first) ? ` · **Période** : ${fmtRange(f.first, f.last)}` : ''}`);
        if (f.detail) lines.push('', '```', f.detail, '```');
        if (f.why && f.why !== '-') lines.push(`- **Explication** : ${f.why}`);
        if (f.action && f.action !== '-') lines.push(`- **Piste d'action** : ${f.action}`);
        if (f.sample) lines.push('', 'Exemple :', '```', `${new Date(f.sample.t).toISOString()} [${L.fileLabel(f.sample.f)}] ${f.sample.r.slice(0, 600)}`, '```');
        lines.push('');
      }
    }
    const noise = m.findings.filter(f => f.sev === 'noise');
    if (noise.length) {
      lines.push('### Bruit connu (ignoré)', '');
      noise.forEach(f => lines.push(`- ${f.title} : ${f.count} occurrence(s)`));
      lines.push('');
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const ts = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    a.download = `rapport-logs-${ts}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
})();
