#!/usr/bin/env python3
"""Construit un log bundle K8s Log Analyzer à partir de VictoriaLogs.

Produit le même .zip que collect-bundle.sh :
    <bundle>/manifest.json
    <bundle>/<namespace>/<pod>/<conteneur>.log   (lignes "<horodatage RFC3339> <message>", triées)
    <bundle>/<namespace>/<pod>/pod.yaml          (si kubectl est utilisé)

Les logs viennent de VictoriaLogs (API LogsQL, un seul appel). L'état du cluster
(phase des pods, redémarrages, nœuds) vient de kubectl, en deux appels, s'il est
disponible ; sans kubectl le bundle ne contient que les logs.

Bibliothèque standard uniquement. Utilisé par collect-bundle.sh (option -V) et par
frontend/server.py (option --victorialogs).

Usage : python3 vlogs_bundle.py --url http://127.0.0.1:9428 --since 15m [-n NS]... [-o bundle.zip]
"""
import argparse
import datetime as dt
import io
import json
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile

# Noms de champs essayés, dans l'ordre : vlagent / OpenTelemetry, Vector, Fluent Bit, génériques.
FIELD_CANDIDATES = {
    "namespace": ["k8s.namespace.name", "kubernetes.pod_namespace", "kubernetes.namespace_name",
                  "kubernetes_namespace_name", "namespace"],
    "pod": ["k8s.pod.name", "kubernetes.pod_name", "kubernetes_pod_name", "pod"],
    "container": ["k8s.container.name", "kubernetes.container_name", "kubernetes_container_name", "container"],
}
# Métadonnées facultatives, utilisées quand kubectl n'est pas disponible :
#   node     : nœud du pod
#   instance : identifiant de l'instance du conteneur (change à chaque redémarrage),
#              ou compteur de redémarrages (k8s.container.restart_count, OpenTelemetry)
META_CANDIDATES = {
    "node": ["k8s.node.name", "kubernetes.pod_node_name", "kubernetes.host", "kubernetes_host", "kubernetes.node_name"],
    "instance": ["k8s.container.restart_count", "kubernetes.container_id", "container.id", "kubernetes.docker_id",
                 "kubernetes_docker_id"],
}
DEFAULT_LIMIT = 2_000_000
DURATION_RE = re.compile(r"^(\d+)([smhd])$")
NAME_RE = re.compile(r"^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$")
TS_RE = re.compile(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:?\d\d)$")
SAFE_PART_RE = re.compile(r"[^A-Za-z0-9._-]")
# Champs de métadonnées ajoutés par VictoriaLogs ou le collecteur : jamais recopiés dans la ligne de log
META_FIELDS = {"_msg", "_time", "_stream", "_stream_id", "output_stream", "stream", "file", "source_type"}
META_PREFIXES = ("kubernetes.", "k8s.")
# En-têtes HTTP sensibles (jetons, sessions) : jamais recopiés dans le bundle
SENSITIVE_RE = re.compile(r"(^|\.)(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)$", re.I)


class BundleError(Exception):
    """Erreur présentable à l'utilisateur."""


def parse_duration(s):
    m = DURATION_RE.match(s or "")
    if not m:
        raise BundleError(f"Durée invalide : {s!r} (exemples : 5m, 1h, 24h, 2d)")
    return int(m[1]) * {"s": 1, "m": 60, "h": 3600, "d": 86400}[m[2]]


def check_url(url):
    """URL de VictoriaLogs : http(s)://hôte[:port][/préfixe], sans paramètres ni identifiants."""
    u = urllib.parse.urlparse((url or "").strip())
    try:
        port = u.port
    except ValueError:
        raise BundleError(f"Port invalide dans l'URL de VictoriaLogs : {url!r}") from None
    if u.scheme not in ("http", "https") or not u.hostname or port == 0 or u.query or u.fragment or u.username:
        raise BundleError(f"URL de VictoriaLogs invalide : {url!r} (exemple : http://127.0.0.1:9428)")
    return f"{u.scheme}://{u.netloc}{u.path}".rstrip("/")


def check_namespace(ns):
    if not NAME_RE.match(ns):
        raise BundleError(f"Nom de namespace invalide : {ns!r}")
    return ns


def lq(s):
    """Chaîne entre guillemets pour LogsQL (même syntaxe que JSON)."""
    return json.dumps(s, ensure_ascii=False)


def norm_ts(t):
    """Horodatage RFC3339 → forme UTC à 9 décimales, triable comme une chaîne."""
    m = TS_RE.match(t or "")
    if not m:
        return None
    frac = (m[2] or "").ljust(9, "0")[:9]
    if m[3] == "Z":
        return f"{m[1]}.{frac}Z"
    base = dt.datetime.fromisoformat(m[1] + m[3]).astimezone(dt.timezone.utc)
    return base.strftime("%Y-%m-%dT%H:%M:%S") + f".{frac}Z"


def to_line(rec, skip):
    """Reconstitue la ligne de log d'un enregistrement VictoriaLogs.

    Les collecteurs découpent les logs JSON en champs : _msg ne contient alors que le texte,
    et le niveau, l'erreur ou le statut HTTP sont dans d'autres champs. Dans ce cas on
    reconstruit un objet JSON {level, msg, error, ...} que l'app sait lire ; sinon on garde
    _msg tel quel (klog, logfmt, texte brut…).
    """
    msg = rec.get("_msg", "")
    extra = {k: v for k, v in rec.items()
             if k not in META_FIELDS and k not in skip and not k.startswith(META_PREFIXES)
             and not SENSITIVE_RE.search(k)}
    if not extra:
        return msg
    o = {}
    level = extra.pop("level", None) or extra.pop("severity", None) or extra.pop("lvl", None)
    if not level and "s" in extra and "c" in extra:  # format MongoDB : s = sévérité (I/W/E/F), c = composant
        level = extra.pop("s")
        o["component"] = extra.pop("c")
    if level:
        o["level"] = level
    o["msg"] = msg
    err = extra.pop("error", None) or extra.pop("err", None)
    if err:
        o["error"] = err
    method = extra.get("request.method") or extra.get("method")
    if method and "duration" in extra:  # logs d'accès (Caddy…) : duration en secondes
        try:
            o["latency_ms"] = round(float(extra["duration"]) * 1000)
        except ValueError:
            pass
    o.update(extra)
    return json.dumps(o, ensure_ascii=False)


def safe_part(s, default):
    s = SAFE_PART_RE.sub("_", s or "").strip("._")
    return s or default


class VictoriaLogs:
    def __init__(self, url, timeout=300, headers=None):
        self.url = url.rstrip("/")
        self.timeout = timeout
        self.headers = dict(headers or {})

    def _post(self, path, params):
        req = urllib.request.Request(self.url + path, data=urllib.parse.urlencode(params).encode(),
                                     headers=self.headers, method="POST")
        try:
            return urllib.request.urlopen(req, timeout=self.timeout)
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", "replace").strip()
            raise BundleError(f"VictoriaLogs a répondu {e.code} sur {path} : {body[:500]}") from None
        except (urllib.error.URLError, OSError) as e:
            raise BundleError(f"VictoriaLogs injoignable ({self.url}) : {getattr(e, 'reason', e)}") from None

    def field_names(self, query):
        with self._post("/select/logsql/field_names", {"query": query}) as r:
            return {v.get("value") for v in json.load(r).get("values", [])}

    def count(self, query):
        with self._post("/select/logsql/query", {"query": query + " | stats count() n"}) as r:
            for line in r:
                if line.strip():
                    return int(json.loads(line).get("n") or 0)
        return 0

    def query(self, query, limit):
        # Le paramètre limit oblige VictoriaLogs à trier toute la fenêtre en mémoire pour garder
        # les lignes les plus récentes : ne le passer que si la fenêtre dépasse réellement la limite.
        params = {"query": query}
        if self.count(query) > limit:
            params["limit"] = str(limit)
        with self._post("/select/logsql/query", params) as r:
            for line in r:
                line = line.strip()
                if line:
                    yield json.loads(line)


def detect_fields(vl, since, forced=None):
    present = vl.field_names(f"_time:{since}")
    meta = {role: next((c for c in cands if c in present), None) for role, cands in META_CANDIDATES.items()}
    if forced:
        parts = [p.strip() for p in forced.split(",")]
        if len(parts) != 3 or not all(parts):
            raise BundleError("--fields attend 3 noms séparés par des virgules : namespace,pod,conteneur")
        return {**dict(zip(("namespace", "pod", "container"), parts)), **meta}
    fields = {}
    for role, candidates in FIELD_CANDIDATES.items():
        found = next((c for c in candidates if c in present), None)
        if not found and role != "container":
            raise BundleError(
                f"Aucun champ {role} Kubernetes trouvé dans VictoriaLogs sur les dernières {since} "
                f"(essayés : {', '.join(candidates)}). Indiquer les noms avec --fields namespace,pod,conteneur.")
        fields[role] = found
    return {**fields, **meta}


# ---------------- kubectl (facultatif) ----------------
def kubectl_json(args, context, log):
    cmd = ["kubectl"] + (["--context", context] if context else []) + args + ["-o", "json"]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    except (OSError, subprocess.TimeoutExpired) as e:
        log(f"Avertissement : {' '.join(cmd)} a échoué ({e})")
        return None
    if p.returncode:
        log(f"Avertissement : {' '.join(cmd)} : {p.stderr.strip().splitlines()[-1] if p.stderr.strip() else 'échec'}")
        return None
    return json.loads(p.stdout)


def current_context(context):
    if context:
        return context
    try:
        p = subprocess.run(["kubectl", "config", "current-context"], capture_output=True, text=True, timeout=30)
        return p.stdout.strip() if p.returncode == 0 else ""
    except OSError:
        return ""


def pod_yaml(pod):
    """pod.yaml réduit à ce que l'app lit (statuts des conteneurs), en YAML valide."""
    y = lambda v: json.dumps(v, ensure_ascii=False)
    md, spec, st = pod.get("metadata", {}), pod.get("spec", {}), pod.get("status", {})
    out = ["apiVersion: v1", "kind: Pod", "metadata:", f"  name: {y(md.get('name', ''))}",
           f"  namespace: {y(md.get('namespace', ''))}", "spec:", f"  nodeName: {y(spec.get('nodeName', ''))}",
           "status:", f"  phase: {y(st.get('phase', ''))}"]
    if st.get("startTime"):
        out.append(f"  startTime: {y(st['startTime'])}")
    for key in ("initContainerStatuses", "containerStatuses"):
        statuses = st.get(key) or []
        if not statuses:
            continue
        out.append(f"  {key}:")
        for c in statuses:
            out += [f"  - name: {y(c.get('name', ''))}", f"    image: {y(c.get('image', ''))}",
                    f"    ready: {'true' if c.get('ready') else 'false'}",
                    f"    restartCount: {int(c.get('restartCount') or 0)}"]
            for sk in ("state", "lastState"):
                states = c.get(sk) or {}
                if not states:
                    continue
                out.append(f"    {sk}:")
                for name, detail in states.items():
                    out.append(f"      {name}:")
                    for k in ("reason", "message", "exitCode", "startedAt", "finishedAt"):
                        if k in (detail or {}):
                            v = detail[k]
                            out.append(f"        {k}: {v if isinstance(v, int) else y(v)}")
    return "\n".join(out) + "\n"


def node_entry(n):
    st = n.get("status", {})
    return {"name": n.get("metadata", {}).get("name", ""),
            "k3s_version": st.get("nodeInfo", {}).get("kubeletVersion", ""),
            "conditions": [{"type": c.get("type"), "status": c.get("status")} for c in st.get("conditions", [])]}


# ---------------- Construction du bundle ----------------
def build_bundle(url, since="1h", namespaces=(), fields=None, limit=DEFAULT_LIMIT, use_kubectl=True,
                 context=None, cluster=None, headers=None, log=None):
    """Renvoie (nom_de_fichier, octets_du_zip, résumé)."""
    log = log or (lambda msg: print(msg, file=sys.stderr))
    since_seconds = parse_duration(since)
    namespaces = [check_namespace(n) for n in namespaces if n]
    url = check_url(url)
    vl = VictoriaLogs(url, headers=headers)

    f = detect_fields(vl, since, fields)
    log("Champs utilisés : " + ", ".join(f"{k}={v or '(absent)'}" for k, v in f.items()))
    nsf, podf, cf = f["namespace"], f["pod"], f["container"]
    q = f"_time:{since} {lq(nsf)}:* {lq(podf)}:*"
    if namespaces:
        q += f" {lq(nsf)}:in({','.join(lq(n) for n in namespaces)})"

    nodef, instf = f["node"], f["instance"]
    skip = {x for x in (nsf, podf, cf, nodef, instf) if x}
    groups = {}          # (ns, pod, conteneur) -> {instance: [(ts, ligne)]}
    pod_nodes = {}       # (ns, pod) -> nœud
    count = 0
    for rec in vl.query(q, limit):
        ts = norm_ts(rec.get("_time", ""))
        if not ts:
            continue
        ns, pod = rec.get(nsf, ""), rec.get(podf, "")
        key = (ns, pod, rec.get(cf, "") if cf else "")
        inst = rec.get(instf, "") if instf else ""
        groups.setdefault(key, {}).setdefault(inst, []).append((ts, to_line(rec, skip)))
        if nodef and rec.get(nodef):
            pod_nodes[(ns, pod)] = rec[nodef]
        count += 1
    truncated = count >= limit
    log(f"{count} lignes reçues de VictoriaLogs pour {len(groups)} conteneurs"
        + (f" — limite de {limit} lignes atteinte, la fenêtre est tronquée" if truncated else ""))

    pods_json, nodes_json, ctx = None, None, ""
    if use_kubectl and shutil.which("kubectl"):
        ctx = current_context(context)
        if namespaces:
            items = []
            for ns in namespaces:
                r = kubectl_json(["get", "pods", "-n", ns], context, log)
                items += (r or {}).get("items", [])
            pods_json = items
        else:
            pods_json = (kubectl_json(["get", "pods", "-A"], context, log) or {}).get("items")
        nodes_json = (kubectl_json(["get", "nodes"], context, log) or {}).get("items")
    elif use_kubectl:
        log("kubectl introuvable : l'état des pods et des nœuds sera déduit des métadonnées des logs")
    with_kubectl = pods_json is not None
    if not with_kubectl:
        log("Sans kubectl : nœuds et redémarrages déduits des métadonnées des logs "
            f"(nœud : {nodef or 'champ absent'}, instance du conteneur : {instf or 'champ absent'})")

    now = dt.datetime.now(dt.timezone.utc)
    cluster = cluster or ctx or urllib.parse.urlparse(url).hostname or "victorialogs"
    top = f"logs-bundle-{safe_part(cluster, 'cluster')}-{now:%Y%m%d-%H%M}"
    buf = io.BytesIO()
    files, pods = [], {}
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for p in pods_json or []:
            md = p.get("metadata", {})
            ns, name = md.get("namespace", ""), md.get("name", "")
            if not ns or not name:
                continue
            path = f"{safe_part(ns, 'ns')}/{safe_part(name, 'pod')}/pod.yaml"
            z.writestr(f"{top}/{path}", pod_yaml(p))
            files.append(path)
            st = p.get("status", {})
            restarts = {c.get("name"): int(c.get("restartCount") or 0)
                        for c in (st.get("initContainerStatuses") or []) + (st.get("containerStatuses") or [])}
            pods[(ns, name)] = {"namespace": ns, "name": name, "node": p.get("spec", {}).get("nodeName", ""),
                                "phase": st.get("phase", ""), "restarts": restarts, "errors": {}}
        for (ns, pod, container), instances in sorted(groups.items()):
            # Instances du conteneur dans l'ordre chronologique (ou du compteur de redémarrages) :
            # la dernière va dans <conteneur>.log, les précédentes dans <conteneur>.previous.log.
            for lines in instances.values():
                lines.sort(key=lambda x: x[0])
            order = sorted(instances, key=lambda k: (int(k) if k.isdigit() and "restart_count" in (instf or "") else 0,
                                                     instances[k][0][0]))
            base = f"{safe_part(ns, 'ns')}/{safe_part(pod, 'pod')}/{safe_part(container, 'logs')}"
            current = instances[order[-1]]
            previous = sorted((x for k in order[:-1] for x in instances[k]), key=lambda x: x[0])
            for path, lines in ((base + ".log", current), (base + ".previous.log", previous)):
                if lines:
                    z.writestr(f"{top}/{path}", "".join(f"{ts} {line}\n" for ts, line in lines))
                    files.append(path)
            entry = pods.get((ns, pod))
            if entry is None:   # pod inconnu de kubectl : état déduit des métadonnées des logs
                entry = pods[(ns, pod)] = {"namespace": ns, "name": pod, "node": pod_nodes.get((ns, pod), ""),
                                           "phase": "", "restarts": {}, "errors": {},
                                           "restarts_scope": "window", "last_restart": {}}
            if entry.get("restarts_scope") == "window" and len(order) > 1:
                last = order[-1]
                if instf and "restart_count" in instf and last.isdigit():
                    entry["restarts"][container] = int(last)          # compteur exact (OpenTelemetry)
                else:
                    entry["restarts"][container] = len(order) - 1     # instances vues dans la fenêtre
                entry["last_restart"][container] = current[0][0]
        nodes_list = [node_entry(n) for n in nodes_json or []]
        if not with_kubectl:
            nodes_list = [{"name": n, "conditions": []} for n in sorted(set(pod_nodes.values()))]
        manifest = {
            "cluster": cluster, "source": "victorialogs",
            "generated_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "since_seconds": since_seconds, "hours": max(1, -(-since_seconds // 3600)),
            "truncated": truncated,
            "cluster_state": "kubectl" if with_kubectl else "logs",
            "nodes": nodes_list,
            "pods": list(pods.values()),
            "files": [{"name": p} for p in files],
        }
        z.writestr(f"{top}/manifest.json", json.dumps(manifest, ensure_ascii=False, indent=1))
    summary = {"lines": count, "containers": len(groups), "pods": len(pods), "truncated": truncated}
    return top + ".zip", buf.getvalue(), summary


def main():
    ap = argparse.ArgumentParser(description="Génère un log bundle à partir de VictoriaLogs.")
    ap.add_argument("--url", required=True, help="URL de VictoriaLogs (ex. http://127.0.0.1:9428)")
    ap.add_argument("-s", "--since", default="1h", help="fenêtre de logs : 5m, 1h, 24h, 2d… (défaut : 1h)")
    ap.add_argument("-n", "--namespace", action="append", default=[], help="namespace à collecter (répétable)")
    ap.add_argument("-c", "--context", help="contexte kubeconfig pour l'état du cluster")
    ap.add_argument("-o", "--output", help="archive à produire (défaut : logs-bundle-<cluster>-<date>.zip)")
    ap.add_argument("--fields", help="noms des champs namespace,pod,conteneur (défaut : détection automatique)")
    ap.add_argument("--limit", type=int, default=DEFAULT_LIMIT, help=f"nombre maximal de lignes (défaut : {DEFAULT_LIMIT})")
    ap.add_argument("--no-kubectl", action="store_true", help="ne pas interroger le cluster (logs seulement)")
    ap.add_argument("--account-id", help="AccountID VictoriaLogs (multi-tenant)")
    ap.add_argument("--project-id", help="ProjectID VictoriaLogs (multi-tenant)")
    a = ap.parse_args()
    headers = {k: v for k, v in (("AccountID", a.account_id), ("ProjectID", a.project_id)) if v}
    try:
        name, data, s = build_bundle(a.url, a.since, a.namespace, a.fields, a.limit, not a.no_kubectl,
                                     a.context, headers=headers)
    except BundleError as e:
        print(f"Erreur : {e}", file=sys.stderr)
        sys.exit(1)
    out = a.output or name
    with open(out, "wb") as fh:
        fh.write(data)
    print(f"Bundle créé : {out} ({s['lines']} lignes, {s['containers']} conteneurs, {s['pods']} pods)", file=sys.stderr)


if __name__ == "__main__":
    main()
