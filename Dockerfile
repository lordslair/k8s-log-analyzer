# K8s Log Analyzer : sert l'app (frontend/server.py) et, en option, le chargement depuis VictoriaLogs.
#
#   docker build -t k8s-log-analyzer .
#   docker run --rm -p 127.0.0.1:8080:8080 k8s-log-analyzer [--databases] [--victorialogs URL] [--with-kubectl]
#
# kubectl n'est utile qu'avec --with-kubectl ; --build-arg KUBECTL_VERSION= construit une image sans kubectl.

ARG PYTHON_VERSION=3.13

# ---------- kubectl (téléchargé depuis dl.k8s.io, somme SHA-256 vérifiée) ----------
FROM python:${PYTHON_VERSION}-slim AS kubectl
ARG KUBECTL_VERSION=v1.35.2
ARG TARGETARCH
RUN <<EOF
set -eu
mkdir -p /out
[ -n "$KUBECTL_VERSION" ] || exit 0
python3 - <<PY
import hashlib, urllib.request
base = "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH:-amd64}/kubectl"
data = urllib.request.urlopen(base, timeout=300).read()
expected = urllib.request.urlopen(base + ".sha256", timeout=60).read().decode().split()[0]
if hashlib.sha256(data).hexdigest() != expected:
    raise SystemExit("kubectl : somme SHA-256 incorrecte")
open("/out/kubectl", "wb").write(data)
PY
chmod 755 /out/kubectl
EOF

# ---------- Image finale ----------
FROM python:${PYTHON_VERSION}-slim
COPY --from=kubectl /out/ /usr/local/bin/

RUN useradd --create-home --uid 10001 app
WORKDIR /app
COPY frontend/ frontend/
COPY scripts/ scripts/

USER app
# HOST=0.0.0.0 : nécessaire pour que le port publié atteigne le serveur dans le conteneur.
# Publier le port sur 127.0.0.1 côté hôte (-p 127.0.0.1:8080:8080) pour le garder privé.
ENV HOST=0.0.0.0 \
    PORT=8080 \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD ["python3", "-c", "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ[\"PORT\"]}/api/config', timeout=2)"]

ENTRYPOINT ["python3", "frontend/server.py"]
