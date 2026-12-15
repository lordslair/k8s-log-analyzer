# K8s Log Analyzer : sert l'app (frontend/server.py) et le chargement depuis VictoriaLogs.
#
#   docker build -t k8s-log-analyzer .
#   docker run --rm -p 127.0.0.1:8080:8080 k8s-log-analyzer [--databases] [--victorialogs URL]

ARG PYTHON_VERSION=3.13

FROM python:${PYTHON_VERSION}-slim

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
