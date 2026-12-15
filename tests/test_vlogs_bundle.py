"""Tests du module d'export VictoriaLogs → bundle (scripts/vlogs_bundle.py)."""
import io
import json
import os
import sys
import unittest
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "scripts"))
sys.path.insert(0, HERE)
import vlogs_bundle as vb  # noqa: E402
from fake_victorialogs import FakeVictoriaLogs, rec  # noqa: E402


class Validation(unittest.TestCase):
    def test_parse_duration(self):
        self.assertEqual(vb.parse_duration("90s"), 90)
        self.assertEqual(vb.parse_duration("15m"), 900)
        self.assertEqual(vb.parse_duration("24h"), 86400)
        self.assertEqual(vb.parse_duration("2d"), 172800)
        for bad in ("", "15", "1w", "-1h", "1h; drop"):
            with self.assertRaises(vb.BundleError):
                vb.parse_duration(bad)

    def test_check_url(self):
        self.assertEqual(vb.check_url(" http://127.0.0.1:9428/ "), "http://127.0.0.1:9428")
        self.assertEqual(vb.check_url("https://vl.example.com/prefix/"), "https://vl.example.com/prefix")
        for bad in ("127.0.0.1:9428", "ftp://h:1", "http://u:p@h:1", "http://h:99999", "http://h:0", "http://h/?x=1"):
            with self.assertRaises(vb.BundleError, msg=bad):
                vb.check_url(bad)

    def test_check_namespace(self):
        self.assertEqual(vb.check_namespace("kube-system"), "kube-system")
        for bad in ("Kube", "a b", 'x") | delete', "-a"):
            with self.assertRaises(vb.BundleError):
                vb.check_namespace(bad)

    def test_norm_ts(self):
        self.assertEqual(vb.norm_ts("2026-12-14T10:00:00Z"), "2026-12-14T10:00:00.000000000Z")
        self.assertEqual(vb.norm_ts("2026-12-14T10:00:00.5Z"), "2026-12-14T10:00:00.500000000Z")
        self.assertEqual(vb.norm_ts("2026-12-14T12:00:00.123+02:00"), "2026-12-14T10:00:00.123000000Z")
        self.assertIsNone(vb.norm_ts("hier"))


class ToLine(unittest.TestCase):
    SKIP = {"kubernetes.pod_namespace", "kubernetes.pod_name", "kubernetes.container_name"}

    def test_plain_message_kept(self):
        r = rec("2026-12-14T10:00:00Z", "I1214 10:00:00.000000 1 main.go:1] démarrage")
        self.assertEqual(vb.to_line(r, self.SKIP), r["_msg"])

    def test_structured_fields_rebuilt(self):
        r = rec("2026-12-14T10:00:00Z", "Failed to watch", level="error", err="forbidden")
        o = json.loads(vb.to_line(r, self.SKIP))
        self.assertEqual((o["level"], o["msg"], o["error"]), ("error", "Failed to watch", "forbidden"))

    def test_mongodb_severity(self):
        o = json.loads(vb.to_line(rec("2026-12-14T10:00:00Z", "Slow query", s="W", c="COMMAND"), self.SKIP))
        self.assertEqual((o["level"], o["component"]), ("W", "COMMAND"))

    def test_access_log_latency(self):
        r = rec("2026-12-14T10:00:00Z", "handled request", **{"request.method": "GET", "status": "200", "duration": "0.25"})
        self.assertEqual(json.loads(vb.to_line(r, self.SKIP))["latency_ms"], 250)

    def test_sensitive_headers_removed(self):
        r = rec("2026-12-14T10:00:00Z", "handled request", **{
            "request.headers.Authorization": "Bearer secret", "request.headers.Cookie": "s=1",
            "request.headers.X-Api-Key": "k", "request.uri": "/"})
        line = vb.to_line(r, self.SKIP)
        self.assertNotIn("secret", line)
        self.assertNotIn("Cookie", line)
        self.assertNotIn("X-Api-Key", line)
        self.assertIn("request.uri", line)


class BuildBundle(unittest.TestCase):
    def setUp(self):
        self.vl = FakeVictoriaLogs([
            # instance 1 (c1) puis instance 2 (c2) du même conteneur : un redémarrage
            rec("2026-12-14T10:00:02Z", "ligne 2", cid="c1"),
            rec("2026-12-14T10:00:01Z", "ligne 1", cid="c1"),
            rec("2026-12-14T10:05:00Z", "après redémarrage", cid="c2"),
            rec("2026-12-14T10:01:00Z", "autre pod", ns="db", pod="redis-0", container="redis", node="node-2"),
        ])

    def tearDown(self):
        self.vl.close()

    def build(self, **kw):
        name, data, summary = vb.build_bundle(self.vl.url, "1h", log=lambda m: None, **kw)
        z = zipfile.ZipFile(io.BytesIO(data))
        top = name[:-4]
        files = {n[len(top) + 1:]: z.read(n).decode() for n in z.namelist()}
        return name, files, json.loads(files.pop("manifest.json")), summary

    def test_bundle_content(self):
        name, files, manifest, summary = self.build(cluster="dev")
        self.assertTrue(name.startswith("logs-bundle-dev-") and name.endswith(".zip"))
        self.assertEqual(set(files), {"app/api-0/api.log", "app/api-0/api.previous.log", "db/redis-0/redis.log"})
        self.assertEqual(summary, {"lines": 4, "containers": 2, "pods": 2, "truncated": False})
        # instance précédente triée, instance courante à part
        self.assertEqual(files["app/api-0/api.previous.log"],
                         "2026-12-14T10:00:01.000000000Z ligne 1\n2026-12-14T10:00:02.000000000Z ligne 2\n")
        self.assertEqual(files["app/api-0/api.log"], "2026-12-14T10:05:00.000000000Z après redémarrage\n")

    def test_manifest_from_metadata(self):
        _, files, m, _ = self.build()
        self.assertEqual(m["nodes"], [{"name": "node-1"}, {"name": "node-2"}])
        pods = {p["name"]: p for p in m["pods"]}
        self.assertEqual(pods["api-0"]["node"], "node-1")
        self.assertEqual(pods["api-0"]["restarts"], {"api": 1})
        self.assertEqual(pods["api-0"]["last_restart"], {"api": "2026-12-14T10:05:00.000000000Z"})
        self.assertEqual(pods["redis-0"]["restarts"], {})
        self.assertEqual(sorted(f["name"] for f in m["files"]), sorted(files))
        self.assertEqual(m["since_seconds"], 3600)

    def test_namespace_filter_in_query(self):
        self.build(namespaces=["db"])
        query = [p["query"] for path, p in self.vl.requests if path == "/select/logsql/query" and "stats" not in p["query"]][0]
        self.assertIn('"kubernetes.pod_namespace":in("db")', query)

    def test_limit_only_when_exceeded(self):
        self.build()
        sent = [p for path, p in self.vl.requests if path == "/select/logsql/query" and "stats" not in p["query"]]
        self.assertNotIn("limit", sent[-1])  # 4 lignes < limite : pas de tri en mémoire demandé
        _, _, m, summary = self.build(limit=2)
        sent = [p for path, p in self.vl.requests if path == "/select/logsql/query" and "stats" not in p["query"]]
        self.assertEqual(sent[-1]["limit"], "2")
        self.assertTrue(summary["truncated"] and m["truncated"])

    def test_missing_fields(self):
        self.vl.records = [{"_time": "2026-12-14T10:00:00Z", "_msg": "pas de métadonnées k8s"}]
        with self.assertRaises(vb.BundleError):
            self.build()

    def test_unreachable(self):
        with self.assertRaises(vb.BundleError):
            vb.build_bundle("http://127.0.0.1:9", "1h", log=lambda m: None)


if __name__ == "__main__":
    unittest.main()
