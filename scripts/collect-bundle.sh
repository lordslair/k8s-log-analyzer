#!/usr/bin/env bash
# Génère un log bundle (.zip) lisible par K8s Log Analyzer.
#
# Contenu de l'archive :
#   <bundle>/manifest.json                      nœuds, pods, fenêtre de collecte
#   <bundle>/<namespace>/<pod>/pod.yaml         kubectl get pod -o yaml
#   <bundle>/<namespace>/<pod>/<conteneur>.log  kubectl logs --timestamps
#   <bundle>/<namespace>/<pod>/<conteneur>.previous.log   (si le conteneur a redémarré)
#
# Prérequis : kubectl (avec accès en lecture au cluster), et zip ou python3.
# Avec -V, les logs sont lus dans VictoriaLogs (plus rapide) : python3 est alors requis.
# Lecture seule : le script ne modifie rien dans le cluster.
set -euo pipefail

usage() {
  cat <<EOF
Usage : $0 [-s DURÉE] [-n NAMESPACE]... [-c CONTEXTE] [-o FICHIER.zip] [-V URL]

  -s DURÉE      fenêtre de logs à collecter, en h, m ou s (défaut : 24h)
  -n NAMESPACE  namespace à collecter (répétable ; défaut : tous)
  -c CONTEXTE   contexte kubeconfig à utiliser (défaut : contexte courant)
  -o FICHIER    archive à produire (défaut : logs-bundle-<contexte>-<date>.zip)
  -V URL        lire les logs dans VictoriaLogs (ex. http://127.0.0.1:9428) au lieu de
                kubectl logs ; kubectl ne sert alors qu'à l'état des pods et des nœuds
EOF
  exit "${1:-0}"
}

SINCE=24h
NAMESPACES=()
CONTEXT=""
OUTPUT=""
VLOGS_URL=""
while getopts "s:n:c:o:V:h" opt; do
  case "$opt" in
    s) SINCE=$OPTARG ;;
    n) NAMESPACES+=("$OPTARG") ;;
    c) CONTEXT=$OPTARG ;;
    o) OUTPUT=$OPTARG ;;
    V) VLOGS_URL=$OPTARG ;;
    h) usage 0 ;;
    *) usage 1 ;;
  esac
done

if [[ -n "$VLOGS_URL" ]]; then
  command -v python3 >/dev/null || { echo "python3 est requis avec -V" >&2; exit 1; }
  args=(--url "$VLOGS_URL" --since "$SINCE")
  for ns in "${NAMESPACES[@]}"; do args+=(-n "$ns"); done
  [[ -n "$CONTEXT" ]] && args+=(-c "$CONTEXT")
  [[ -n "$OUTPUT" ]] && args+=(-o "$OUTPUT")
  exec python3 "$(dirname "$0")/vlogs_bundle.py" "${args[@]}"
fi

case "$SINCE" in
  *h) SINCE_SECONDS=$(( ${SINCE%h} * 3600 )) ;;
  *m) SINCE_SECONDS=$(( ${SINCE%m} * 60 )) ;;
  *s) SINCE_SECONDS=${SINCE%s} ;;
  *) echo "Durée invalide : $SINCE (exemples : 24h, 90m)" >&2; exit 1 ;;
esac

command -v kubectl >/dev/null || { echo "kubectl est introuvable" >&2; exit 1; }
if command -v zip >/dev/null; then ZIPPER=zip
elif command -v python3 >/dev/null; then ZIPPER=python3
else echo "Il faut zip ou python3 pour créer l'archive" >&2; exit 1
fi

KUBECTL=(kubectl)
[[ -n "$CONTEXT" ]] && KUBECTL+=(--context "$CONTEXT")
CTX_NAME=${CONTEXT:-$("${KUBECTL[@]}" config current-context 2>/dev/null || echo cluster)}
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
STAMP=$(date -u +%Y%m%d-%H%M)
SAFE_CTX=$(printf '%s' "$CTX_NAME" | tr -c 'A-Za-z0-9._-' '_')
BUNDLE="logs-bundle-${SAFE_CTX}-${STAMP}"
OUTPUT=${OUTPUT:-$BUNDLE.zip}
case "$OUTPUT" in /*) ;; *) OUTPUT="$PWD/$OUTPUT" ;; esac

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
ROOT="$WORK/$BUNDLE"
mkdir -p "$ROOT"

# Échappement minimal pour une chaîne JSON
json_str() {
  local s=${1//\\/\\\\}
  s=${s//\"/\\\"}
  printf '"%s"' "$(printf '%s' "$s" | tr -d '\000-\037')"
}

echo "Contexte : $CTX_NAME · fenêtre : $SINCE" >&2

# --- Nœuds (facultatif : nécessite le droit de lister les nœuds) ---
NODES_JSON=$("${KUBECTL[@]}" get nodes -o go-template='{{range $i, $n := .items}}{{if $i}},{{end}}{"name":"{{$n.metadata.name}}","k3s_version":"{{$n.status.nodeInfo.kubeletVersion}}","conditions":[{{range $j, $c := $n.status.conditions}}{{if $j}},{{end}}{"type":"{{$c.type}}","status":"{{$c.status}}"}{{end}}]}{{end}}' 2>/dev/null) \
  || { echo "Avertissement : impossible de lister les nœuds" >&2; NODES_JSON=""; }

# --- Pods ---
JSONPATH='{range .items[*]}{.metadata.namespace}{"|"}{.metadata.name}{"|"}{.spec.nodeName}{"|"}{.status.phase}{"|"}{range .spec.initContainers[*]}{.name}{","}{end}{"|"}{range .spec.containers[*]}{.name}{","}{end}{"|"}{range .status.initContainerStatuses[*]}{.name}{"="}{.restartCount}{","}{end}{range .status.containerStatuses[*]}{.name}{"="}{.restartCount}{","}{end}{"\n"}{end}'
if [[ ${#NAMESPACES[@]} -eq 0 ]]; then
  POD_LINES=$("${KUBECTL[@]}" get pods -A -o jsonpath="$JSONPATH")
else
  POD_LINES=""
  for ns in "${NAMESPACES[@]}"; do
    POD_LINES+=$("${KUBECTL[@]}" get pods -n "$ns" -o jsonpath="$JSONPATH")$'\n'
  done
fi

PODS_JSON=""
FILES_JSON=""
add_file() { FILES_JSON+="${FILES_JSON:+,}{\"name\":$(json_str "$1")}"; }

total=$(grep -c . <<<"$POD_LINES" || true)
i=0
while IFS='|' read -r ns pod node phase inits conts restarts; do
  [[ -z "$ns" ]] && continue
  i=$((i + 1))
  printf '\r[%d/%d] %s/%s\033[K' "$i" "$total" "$ns" "$pod" >&2
  dir="$ROOT/$ns/$pod"
  mkdir -p "$dir"
  "${KUBECTL[@]}" get pod -n "$ns" "$pod" -o yaml > "$dir/pod.yaml" 2>/dev/null && add_file "$ns/$pod/pod.yaml" || rm -f "$dir/pod.yaml"

  restarts_json=""
  errors_json=""
  declare -A rc=()
  IFS=',' read -ra pairs <<<"$restarts"
  for p in "${pairs[@]}"; do [[ -n "$p" ]] && rc[${p%%=*}]=${p#*=}; done

  IFS=',' read -ra containers <<<"${inits}${conts}"
  for c in "${containers[@]}"; do
    [[ -z "$c" ]] && continue
    n=${rc[$c]:-0}
    restarts_json+="${restarts_json:+,}$(json_str "$c"):$n"
    if err=$("${KUBECTL[@]}" logs -n "$ns" "$pod" -c "$c" --timestamps --since="$SINCE" 2>&1 >"$dir/$c.log"); then
      add_file "$ns/$pod/$c.log"
    else
      rm -f "$dir/$c.log"
      errors_json+="${errors_json:+,}$(json_str "$c"):$(json_str "$(head -n1 <<<"$err")")"
    fi
    if [[ "$n" -gt 0 ]]; then
      "${KUBECTL[@]}" logs -n "$ns" "$pod" -c "$c" --timestamps --previous > "$dir/$c.previous.log" 2>/dev/null \
        && add_file "$ns/$pod/$c.previous.log" || rm -f "$dir/$c.previous.log"
    fi
  done
  unset rc

  PODS_JSON+="${PODS_JSON:+,}{\"namespace\":$(json_str "$ns"),\"name\":$(json_str "$pod"),\"node\":$(json_str "$node"),\"phase\":$(json_str "$phase"),\"restarts\":{${restarts_json}},\"errors\":{${errors_json}}}"
done <<<"$POD_LINES"
echo >&2

cat > "$ROOT/manifest.json" <<EOF
{
  "cluster": $(json_str "$CTX_NAME"),
  "generated_at": "$NOW",
  "since_seconds": $SINCE_SECONDS,
  "hours": $(( (SINCE_SECONDS + 3599) / 3600 )),
  "nodes": [${NODES_JSON}],
  "pods": [${PODS_JSON}],
  "files": [${FILES_JSON}]
}
EOF

rm -f "$OUTPUT"
if [[ $ZIPPER == zip ]]; then
  (cd "$WORK" && zip -qr "$OUTPUT" "$BUNDLE")
else
  (cd "$WORK" && python3 - "$OUTPUT" "$BUNDLE" <<'PY'
import os, sys, zipfile
out, top = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for d, _, files in os.walk(top):
        for f in files:
            z.write(os.path.join(d, f))
PY
  )
fi
echo "Bundle créé : $OUTPUT ($i pods)" >&2
