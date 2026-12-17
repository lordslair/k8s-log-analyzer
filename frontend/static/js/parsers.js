/* Parsing of log lines in the formats found in the log bundles.
 * Every line starts with an RFC3339 timestamp (added when the bundle is built).
 * Levels are normalized: 0=debug 1=info 2=warn 3=error 4=critical.
 */
(function (root) {
  'use strict';

  const LEVELS = ['debug', 'info', 'warn', 'error', 'critical'];
  const LEVEL_LABELS = ['Debug', 'Info', 'Warning', 'Erreur', 'Critique'];

  const LEVEL_MAP = {
    trace: 0, debug: 0, dbg: 0, d: 0,
    info: 1, notice: 1, log: 1, statement: 1, detail: 1, hint: 1, i: 1,
    warn: 2, warning: 2, w: 2,
    d1: 0, d2: 0, d3: 0, d4: 0, d5: 0,
    error: 3, err: 3, e: 3,
    fatal: 4, critical: 4, crit: 4, panic: 4, emer: 4, emerg: 4, alert: 4, f: 4,
  };
  function lvl(s) {
    if (!s) return 1;
    const v = LEVEL_MAP[String(s).toLowerCase()];
    return v === undefined ? 1 : v;
  }

  const RE_K8S_TS = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) ?/;
  const RE_ANSI = /\x1b?\[[0-9;]*m/g;
  // Without ESC (lost by some log pipelines), a color code mid-line is only trusted when a reset code follows it
  const RE_ANSI_BARE = /\[[0-9;]*\d+m.*\[(?:0|22|39|49)?m/;

  // Formats
  const RE_ACCESS = /^(\S+) \S+ \S+ \[[^\]]+\] "(\w+) (\S+)[^"]*" (\d{3}) \S+(?: "[^"]*" "([^"]*)")?/;
  const RE_KLOG = /^([IWEF])\d{4} \d\d:\d\d:\d\d\.\d+\s+\d+ ([^\]]+)\] (.*)$/;
  const RE_BRACKET_LVL = /^\[(DEBUG|INFO|WARNING|WARN|ERROR|FATAL)\] (.*)$/;
  const RE_SYSLOG = /^[A-Z][a-z]{2}\s+\d+ \d\d:\d\d:\d\d ([\w.-]+?)(?:\[\d+\])?: (.*)$/;
  const RE_LOGFMT_LVL = /(?:^|\s)level=(\w+)/;
  const RE_LOGFMT_MSG = /(?:^|\s)msg=(?:"((?:[^"\\]|\\.)*)"|(\S+))/;
  const RE_LOGFMT_ERR = /(?:^|\s)error=(?:"((?:[^"\\]|\\.)*)"|(\S+))/;
  const RE_LOGFMT_SUB = /(?:^|\s)(?:subsys|module|logger)=(\S+)/;
  const RE_GENERIC_ERR = /\b(FATAL|CRITICAL|PANIC|ERROR|Traceback \(most recent call last\))\b/;
  const RE_GENERIC_WARN = /\b(WARN|WARNING)\b/;

  /**
   * Parse a raw line.
   * Returns {t (ms|NaN), l (level), m (message, for warn+ or when full=true), c (component), h (HTTP status|0), ms (latency)}
   */
  function parseLine(raw, full) {
    let t = NaN;
    let rest = raw;
    const m0 = RE_K8S_TS.exec(raw);
    let pre = 0, ansi = 0;
    if (m0) { t = Date.parse(m0[1]); pre = m0[0].length; rest = raw.slice(pre); }
    if (rest.indexOf('[') !== -1 && (rest.indexOf('\x1b[') !== -1 || rest.indexOf('m') < 12 || RE_ANSI_BARE.test(rest))) {
      rest = rest.replace(RE_ANSI, ''); ansi = 1;
    }

    const out = { t, l: 1, m: '', c: '', h: 0, ms: 0, rest, pre, ansi };
    const ch = rest.charCodeAt(0);
    let m;

    // JSON (flux, controller-runtime, CloudNativePG/postgres)
    if (ch === 123 /* { */) {
      try {
        const o = JSON.parse(rest);
        if (o.record && typeof o.record === 'object') {
          const r = o.record;
          out.c = 'postgres';
          out.l = r.error_severity ? lvl(r.error_severity) : lvl(o.level);
          out.m = r.message || o.msg || '';
          if (r.sql_state_code && out.l >= 2) out.m = '[' + r.sql_state_code + '] ' + out.m;
        } else {
          // o.s / o.c : format natif MongoDB ("s":"E", "c":"NETWORK")
          out.l = lvl(o.level || o.severity || o.lvl || (/^(?:[FEWI]|D[1-5])$/.test(o.s) ? o.s : ''));
          out.c = o.logger || o.controller || o.component || (o.s && typeof o.c === 'string' ? o.c : '') || '';
          let err = o.error;
          if (!err && o.attr && o.attr.error) err = o.attr.error;                       // MongoDB natif
          if (!err) err = o['attr.error.errmsg'] || o['attr.error'];                    // MongoDB via VictoriaLogs
          if (err && typeof err === 'object') err = err.errmsg || err.message || JSON.stringify(err);
          out.m = (o.msg || o.message || '') + (err ? ' — ' + err : '');
          // Logs d'accès HTTP en JSON (Caddy, ou lignes reconstruites depuis VictoriaLogs)
          const method = o.method || o['request.method'] || (o.request && o.request.method);
          const st = +o.status;
          if (method && st >= 100 && st < 600) {
            const uri = o.uri || o['request.uri'] || (o.request && o.request.uri) || '';
            out.h = st; out.c = out.c || 'http';
            if (st >= 500 && out.l < 3) out.l = 3;
            out.m = method + ' ' + uri + ' → ' + st;
            if (o.latency_ms) { out.ms = +o.latency_ms; out.m += ' (' + out.ms + ' ms)'; }
          }
        }
        return out;
      } catch (e) { /* not JSON, fall through */ }
    }

    if (rest.indexOf('level=') !== -1 && (m = RE_LOGFMT_LVL.exec(rest))) {
      out.l = lvl(m[1]);
      const mm = RE_LOGFMT_MSG.exec(rest);
      const me = RE_LOGFMT_ERR.exec(rest);
      const ms = RE_LOGFMT_SUB.exec(rest);
      out.c = ms ? ms[1] : '';
      out.m = (mm ? (mm[1] !== undefined ? mm[1] : mm[2]) : rest) + (me ? ' — ' + (me[1] !== undefined ? me[1] : me[2]) : '');
      return out;
    }
    if ((m = RE_KLOG.exec(rest))) {
      out.l = lvl(m[1]); out.c = m[2]; out.m = m[3];
      return out;
    }
    if ((m = RE_BRACKET_LVL.exec(rest))) {
      out.l = lvl(m[1]); out.c = 'coredns'; out.m = m[2];
      return out;
    }
    if ((m = RE_ACCESS.exec(rest))) {
      out.h = +m[4]; out.c = 'http';
      out.l = out.h >= 500 ? 3 : 1;
      out.m = m[2] + ' ' + m[3] + ' → ' + m[4];
      return out;
    }
    if ((m = RE_SYSLOG.exec(rest))) {
      out.c = m[1]; out.m = m[2];
      out.l = RE_GENERIC_ERR.test(m[2]) ? 3 : RE_GENERIC_WARN.test(m[2]) ? 2 : 1;
      return out;
    }
    // Generic fallback
    out.m = rest;
    if (RE_GENERIC_ERR.test(rest)) out.l = /FATAL|CRITICAL|PANIC/.test(rest) ? 4 : 3;
    else if (RE_GENERIC_WARN.test(rest)) out.l = 2;
    return out;
  }

  /* Signature normalization: groups messages that differ only by identifiers. */
  const NORMALIZERS = [
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>'],
    [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<ip>'],
    [/\b[0-9a-f]{12,}\b/gi, '<hex>'],
    [/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?/g, '<date>'],
    [/(unix#|#)\d+/g, '$1<n>'],
    [/\b\d+(\.\d+)?[a-zµ]*\b/gi, '<n>'],
    [/:[a-z0-9-]+:[0-9a-f-]{8,}/gi, ':<id>'],
    [/\s+/g, ' '],
  ];
  function signature(msg) {
    let s = msg.length > 400 ? msg.slice(0, 400) : msg;
    for (let i = 0; i < NORMALIZERS.length; i++) s = s.replace(NORMALIZERS[i][0], NORMALIZERS[i][1]);
    return s.trim().slice(0, 220);
  }

  root.LBA = root.LBA || {};
  /** Displayable text of a line (without the k8s timestamp, ANSI codes stripped). */
  function cleanRest(raw, pre, ansi) {
    const r = pre ? raw.slice(pre) : raw;
    return ansi ? r.replace(RE_ANSI, '') : r;
  }
  /** Removes terminal color codes (ANSI SGR sequences, with or without the ESC character). */
  const stripAnsi = s => s.replace(RE_ANSI, '');

  Object.assign(root.LBA, { parseLine, signature, cleanRest, stripAnsi, LEVELS, LEVEL_LABELS });
})(typeof window !== 'undefined' ? window : globalThis);
