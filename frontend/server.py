#!/usr/bin/env python3
"""Mini serveur HTTP pour K8s Log Analyzer.

Sert uniquement les fichiers statiques de ./static. L'analyse des logs reste faite
dans le navigateur : le serveur ne reçoit jamais les bundles.

Par défaut il n'écoute que sur 127.0.0.1, pour être consulté via un tunnel SSH :
    ssh -L 8080:127.0.0.1:8080 <machine>
puis ouvrir http://localhost:8080 dans le navigateur local.

Avec --victorialogs URL, l'app propose aussi de charger les logs directement depuis
VictoriaLogs : le serveur construit alors le bundle (scripts/vlogs_bundle.py) et le
renvoie au navigateur, qui l'analyse comme un .zip déposé.

Usage : python3 server.py [--host 127.0.0.1] [--port 8080] [--databases] [--victorialogs URL [--with-kubectl]]
"""
import argparse
import functools
import http.server
import json
import os
import signal
import sys
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(HERE, "static")
sys.path.insert(0, os.path.join(HERE, "..", "scripts"))
import vlogs_bundle  # noqa: E402

# Renseigné au démarrage à partir des options
APP = {"databases": False}
VLOGS = {"url": None, "kubectl": False, "context": None, "fields": None, "limit": vlogs_bundle.DEFAULT_LIMIT,
         "headers": {}}


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".html": "text/html; charset=utf-8",
        ".svg": "image/svg+xml",
    }

    def end_headers(self):
        # Toujours servir la dernière version des fichiers après une modification.
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def list_directory(self, path):
        self.send_error(404)
        return None

    def _send(self, code, body, ctype, extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code, obj):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if url.path == "/api/config":
            return self._json(200, {"victorialogs": bool(VLOGS["url"]), "victorialogs_url": VLOGS["url"] or "",
                                    "kubectl": VLOGS["kubectl"], "databases": APP["databases"]})
        if url.path == "/api/vlogs/bundle":
            return self._vlogs_bundle(urllib.parse.parse_qs(url.query))
        if url.path.startswith("/api/"):
            return self._json(404, {"error": "Route inconnue"})
        return super().do_GET()

    def _vlogs_bundle(self, qs):
        # URL choisie dans l'app, sinon celle de --victorialogs
        vl_url = (qs.get("url") or [""])[0].strip() or VLOGS["url"]
        if not vl_url:
            return self._json(400, {"error": "Aucune URL de VictoriaLogs : la saisir dans l'app ou lancer server.py avec --victorialogs URL"})
        since = (qs.get("since") or ["15m"])[0]
        namespaces = [n.strip() for n in (qs.get("ns") or [""])[0].split(",") if n.strip()]
        messages = []
        try:
            name, data, summary = vlogs_bundle.build_bundle(
                vl_url, since, namespaces, VLOGS["fields"], VLOGS["limit"], VLOGS["kubectl"],
                VLOGS["context"], headers=VLOGS["headers"], log=lambda m: (messages.append(m), print(m)))
        except vlogs_bundle.BundleError as e:
            return self._json(400, {"error": str(e)})
        except Exception as e:  # erreur inattendue : la remonter lisiblement à l'app
            return self._json(502, {"error": f"Échec de la construction du bundle : {e}"})
        self._send(200, data, "application/zip", {
            "Content-Disposition": f'attachment; filename="{name}"',
            "X-Bundle-Name": name,
            "X-Bundle-Summary": json.dumps(summary),
        })


def main():
    parser = argparse.ArgumentParser(description="Sert K8s Log Analyzer en local.")
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"),
                        help="adresse d'écoute (défaut : 127.0.0.1, accessible uniquement en local / tunnel SSH)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8080")),
                        help="port d'écoute (défaut : 8080)")
    parser.add_argument("--databases", action="store_true",
                        help="analyser aussi les bases de données présentes dans les logs (Redis, MySQL/MariaDB, MongoDB, PostgreSQL)")
    parser.add_argument("--victorialogs", default=os.environ.get("VLOGS_URL"), metavar="URL",
                        help="URL de VictoriaLogs proposée par défaut dans l'app (ex. http://127.0.0.1:9428) ; modifiable dans l'app")
    parser.add_argument("--with-kubectl", action="store_true",
                        help="ajouter l'état des pods et des nœuds via kubectl (contexte courant de ce serveur)")
    parser.add_argument("--kube-context", help="contexte kubeconfig à utiliser avec --with-kubectl")
    parser.add_argument("--vlogs-fields", help="noms des champs namespace,pod,conteneur (défaut : détection automatique)")
    parser.add_argument("--vlogs-limit", type=int, default=vlogs_bundle.DEFAULT_LIMIT,
                        help=f"nombre maximal de lignes par chargement (défaut : {vlogs_bundle.DEFAULT_LIMIT})")
    args = parser.parse_args()
    APP["databases"] = args.databases
    VLOGS.update(url=args.victorialogs, kubectl=args.with_kubectl, context=args.kube_context,
                 fields=args.vlogs_fields, limit=args.vlogs_limit)

    handler = functools.partial(Handler, directory=STATIC_DIR)
    with http.server.ThreadingHTTPServer((args.host, args.port), handler) as httpd:
        print(f"K8s Log Analyzer servi sur http://{args.host}:{args.port} (Ctrl+C pour arrêter)")
        if APP["databases"]:
            print("Analyse des bases de données activée (Redis, MySQL/MariaDB, MongoDB, PostgreSQL)")
        if VLOGS["url"]:
            print(f"Chargement direct depuis VictoriaLogs : {VLOGS['url']}"
                  + (" (+ état du cluster via kubectl)" if VLOGS["kubectl"] else ""))
        if args.host in ("127.0.0.1", "localhost"):
            print(f"Depuis ton poste : ssh -L {args.port}:127.0.0.1:{args.port} <cette machine>, "
                  f"puis http://localhost:{args.port}")
        # docker stop envoie SIGTERM : s'arrêter comme sur Ctrl+C (en PID 1, il serait sinon ignoré)
        signal.signal(signal.SIGTERM, signal.default_int_handler)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nArrêt du serveur.")


if __name__ == "__main__":
    main()
