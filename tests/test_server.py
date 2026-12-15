"""Tests du serveur de l'app (frontend/server.py) : fichiers statiques et routes /api."""
import functools
import http.server
import io
import json
import os
import sys
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "frontend"))
sys.path.insert(0, HERE)
import server  # noqa: E402
from fake_victorialogs import FakeVictoriaLogs, rec  # noqa: E402


class Quiet(server.Handler):
    def log_message(self, *args):
        pass


class Server(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.vl = FakeVictoriaLogs([rec("2026-12-14T10:00:00Z", "bonjour"), rec("2026-12-14T10:00:01Z", "suite")])
        handler = functools.partial(Quiet, directory=server.STATIC_DIR)
        cls.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.vl.close()

    def setUp(self):
        server.APP["databases"] = False
        server.VLOGS["url"] = None

    def get(self, path):
        try:
            with urllib.request.urlopen(self.base + path, timeout=30) as r:
                return r.status, r.headers, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e.read()

    def test_static_files(self):
        for path, ctype in (("/", "text/html"), ("/js/analyzer.js", "javascript"), ("/css/app.css", "text/css")):
            status, headers, _ = self.get(path)
            self.assertEqual(status, 200, path)
            self.assertIn(ctype, headers["Content-Type"], path)
            self.assertEqual(headers.get("Cache-Control"), "no-cache")

    def test_no_directory_listing(self):
        self.assertEqual(self.get("/js/")[0], 404)
        self.assertEqual(self.get("/absent.html")[0], 404)

    def test_config(self):
        server.APP["databases"] = True
        server.VLOGS["url"] = self.vl.url
        status, _, body = self.get("/api/config")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"victorialogs": True, "victorialogs_url": self.vl.url, "databases": True})

    def test_unknown_api_route(self):
        self.assertEqual(self.get("/api/nope")[0], 404)

    def test_bundle_with_url_parameter(self):
        q = urllib.parse.urlencode({"url": self.vl.url, "since": "15m", "ns": "app"})
        status, headers, body = self.get("/api/vlogs/bundle?" + q)
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "application/zip")
        self.assertEqual(json.loads(headers["X-Bundle-Summary"])["lines"], 2)
        names = zipfile.ZipFile(io.BytesIO(body)).namelist()
        self.assertTrue(any(n.endswith("/manifest.json") for n in names))
        self.assertTrue(any(n.endswith("/app/api-0/api.log") for n in names))

    def test_bundle_uses_default_url(self):
        server.VLOGS["url"] = self.vl.url
        self.assertEqual(self.get("/api/vlogs/bundle?since=15m")[0], 200)

    def test_bundle_errors(self):
        cases = {
            "since=15m": "Aucune URL",                                       # ni paramètre ni --victorialogs
            "url=127.0.0.1:9428&since=15m": "URL de VictoriaLogs invalide",
            f"url={self.vl.url}&since=1w": "Durée invalide",
            f"url={self.vl.url}&since=15m&ns=Bad%20NS": "namespace invalide",
            "url=http://127.0.0.1:9&since=15m": "injoignable",
        }
        for query, expected in cases.items():
            status, _, body = self.get("/api/vlogs/bundle?" + query)
            self.assertEqual(status, 400, query)
            self.assertIn(expected, json.loads(body)["error"], query)


if __name__ == "__main__":
    unittest.main()
