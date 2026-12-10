#!/usr/bin/env python3
"""Mini serveur HTTP pour K8s Log Analyzer.

Sert uniquement les fichiers statiques de ./static. L'analyse des logs reste faite
dans le navigateur : le serveur ne reçoit jamais les bundles.

Par défaut il n'écoute que sur 127.0.0.1, pour être consulté via un tunnel SSH :
    ssh -L 8080:127.0.0.1:8080 <machine>
puis ouvrir http://localhost:8080 dans le navigateur local.

Usage : python3 server.py [--host 127.0.0.1] [--port 8080]
"""
import argparse
import functools
import http.server
import os

STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")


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


def main():
    parser = argparse.ArgumentParser(description="Sert K8s Log Analyzer en local.")
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"),
                        help="adresse d'écoute (défaut : 127.0.0.1, accessible uniquement en local / tunnel SSH)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8080")),
                        help="port d'écoute (défaut : 8080)")
    args = parser.parse_args()

    handler = functools.partial(Handler, directory=STATIC_DIR)
    with http.server.ThreadingHTTPServer((args.host, args.port), handler) as httpd:
        print(f"K8s Log Analyzer servi sur http://{args.host}:{args.port} (Ctrl+C pour arrêter)")
        if args.host in ("127.0.0.1", "localhost"):
            print(f"Depuis ton poste : ssh -L {args.port}:127.0.0.1:{args.port} <cette machine>, "
                  f"puis http://localhost:{args.port}")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nArrêt du serveur.")


if __name__ == "__main__":
    main()
