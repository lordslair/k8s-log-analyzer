"""Faux VictoriaLogs pour les tests : sert /select/logsql/field_names et /select/logsql/query
à partir d'une liste d'enregistrements, et garde les requêtes reçues."""
import http.server
import json
import threading
import urllib.parse


class FakeVictoriaLogs:
    def __init__(self, records):
        self.records = records
        self.requests = []  # (chemin, paramètres)
        fake = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
                params = {k: v[0] for k, v in urllib.parse.parse_qs(body).items()}
                fake.requests.append((self.path, params))
                if self.path == "/select/logsql/field_names":
                    names = sorted({k for r in fake.records for k in r})
                    out = json.dumps({"values": [{"value": n, "hits": 1} for n in names]})
                elif self.path == "/select/logsql/query":
                    if params.get("query", "").endswith("| stats count() n"):
                        out = json.dumps({"n": str(len(fake.records))})
                    else:
                        rows = fake.records
                        if "limit" in params:  # comme VictoriaLogs : les lignes les plus récentes
                            rows = sorted(rows, key=lambda r: r["_time"], reverse=True)[:int(params["limit"])]
                        out = "\n".join(json.dumps(r) for r in rows)
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                data = out.encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def rec(time, msg, ns="app", pod="api-0", container="api", node="node-1", cid="c1", **extra):
    """Enregistrement au format Vector (champs kubernetes.*)."""
    return {"_time": time, "_msg": msg, "kubernetes.pod_namespace": ns, "kubernetes.pod_name": pod,
            "kubernetes.container_name": container, "kubernetes.pod_node_name": node,
            "kubernetes.container_id": cid, **extra}
