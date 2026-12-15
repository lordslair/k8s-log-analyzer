## k8s-log-analyzer

A tool for analyzing Kubernetes log bundles. All the analysis happens in the browser: logs are never sent to a server.

### Generating a bundle from VictoriaLogs

The cluster's logs must be shipped to VictoriaLogs (vlagent, OpenTelemetry Collector, Vector, Fluent Bit…). Generate a bundle with [scripts/vlogs_bundle.py](scripts/vlogs_bundle.py), which only needs `python3`:

```bash
python3 scripts/vlogs_bundle.py --url http://127.0.0.1:9428 -s 24h
```

This writes `logs-bundle-<cluster>-<date>.zip` to the current directory. That file is the one to hand over. The app can also load logs straight from VictoriaLogs, without a file (see below).

Options:

| Option | Purpose | Default |
|---|---|---|
| `--url URL` | VictoriaLogs URL (`http(s)://host:port`) | required |
| `-s DURATION` | log window, in `s`, `m`, `h` or `d` (e.g. `15m`, `6h`, `2d`) | `1h` |
| `-n NAMESPACE` | namespace to collect (repeatable) | all |
| `-c NAME` | cluster name shown in the app | VictoriaLogs host |
| `-o FILE` | archive name | `logs-bundle-<cluster>-<date>.zip` |
| `--fields ns,pod,container` | Kubernetes field names | auto-detected (`k8s.namespace.name`, `kubernetes.pod_namespace`…) |
| `--limit N` | maximum number of lines | 2,000,000 |
| `--account-id`, `--project-id` | multi-tenant VictoriaLogs | – |

Example: `python3 scripts/vlogs_bundle.py --url http://127.0.0.1:9428 -s 6h -n kube-system -n flux-system -o incident.zip`

Archive layout:

```
logs-bundle-<cluster>-<date>/
├── manifest.json                      # cluster, date, window, nodes, pods, restarts
└── <namespace>/<pod>/
    ├── <container>.log                # timestamped lines, sorted
    └── <container>.previous.log       # earlier instances of the container, if it restarted
```

Each pod's node and its restarts are derived from the log metadata:
- **Node**: `kubernetes.pod_node_name` or `k8s.node.name`.
- **Restarts**: each instance of a container has its own ID (`kubernetes.container_id`, or `k8s.container.restart_count` with OpenTelemetry). Only restarts within the window are counted. A pod recreated under the same name (StatefulSet) also counts, because it can't be told apart from a restart.

A pod that never starts, or that gets killed for running out of memory, writes nothing to its logs, so these problems don't show up in the bundle. To see them, also ship Kubernetes events to VictoriaLogs.

### Running the app

```bash
python3 frontend/server.py            # listens on 127.0.0.1:8080
```

From your machine, open a tunnel, then go to http://localhost:8080:

```bash
ssh -L 8080:127.0.0.1:8080 <machine>
```

Then drag and drop the `.zip` onto the page.

To load logs straight from VictoriaLogs without a `.zip`, use the "Depuis VictoriaLogs" button in the app. It asks for the VictoriaLogs URL (`http(s)://host:port`), a time window and namespaces. The app remembers the last URL used in the browser. `--victorialogs` sets the default URL:

```bash
python3 frontend/server.py --victorialogs http://127.0.0.1:9428
```

The server is the one that queries VictoriaLogs, so the URL must be reachable from the server's machine, not from yours. It accepts any URL entered in the app, so keep the default listen address of `127.0.0.1` (access through the SSH tunnel). The server builds the bundle and the app analyzes it as if the file had been dropped onto the page.

#### Database analysis

```bash
python3 frontend/server.py --databases
```

The Anomalies tab then also analyzes the databases found in the logs. Without the server, adding `?databases` to the page URL does the same.

- **Detection**: the engine is recognized from the line format of each log file, whatever the pod is called. Supported engines: Redis, MySQL/MariaDB, MongoDB (native format or rebuilt from VictoriaLogs) and PostgreSQL. Client logs, such as backup jobs, aren't counted as databases.
- **Per-engine rules** ([knowledge.js](frontend/static/js/knowledge.js), `DB_KB`): crashes and corruption, full disks, persistence, memory, connection limits, replication, authentication, locks, slow queries, probes. They apply to every line, info level included, since MongoDB for instance logs its authentication failures at info level. Each anomaly lists the most frequent values (user, host, collection…).
- **Public IPs**: an anomaly flags connections received from non-private addresses.
- **Inventory**: an info-level anomaly lists the detected databases, with their line and error counts.

Both together: `python3 frontend/server.py --databases --victorialogs http://127.0.0.1:9428`.

### Docker

```bash
docker build -t k8s-log-analyzer .
docker run --rm -p 127.0.0.1:8080:8080 k8s-log-analyzer --databases
```

Or with Compose: `docker compose up -d --build` ([compose.yaml](compose.yaml)). Server options go after the image name, or under `command:` with Compose.

- **Port**: inside the container, the server listens on all interfaces (`HOST=0.0.0.0`). Publish the port on `127.0.0.1` on the host, as above, so that it's only reachable through the SSH tunnel.
- **VictoriaLogs**: inside the container, `127.0.0.1` is the container itself. For a service running on the host (VictoriaLogs, a port-forward or a tunnel), use `http://host.docker.internal:<port>` with `--add-host host.docker.internal:host-gateway`. That service must then listen on the Docker interface (`172.17.0.1`), and the host firewall must allow the traffic. The simplest option, especially with a firewall such as UFW, is the host network:

  ```bash
  docker run --rm --network host -e HOST=127.0.0.1 k8s-log-analyzer --victorialogs http://127.0.0.1:9428
  ```

- **Image**: it runs as a non-root user, and a healthcheck queries `/api/config`. The [.dockerignore](.dockerignore) only sends `frontend/` and `scripts/` to the build, never bundles or secrets.

### Kubernetes

[deploy/kubernetes/](deploy/kubernetes/) holds an example deployment with Kustomize: namespace, Deployment, Service and NetworkPolicy. Before applying it, adapt:
- the image in [kustomization.yaml](deploy/kubernetes/kustomization.yaml) (`DOCKER_USERNAME`, published by the CI workflow);
- the default VictoriaLogs URL in [deployment.yaml](deploy/kubernetes/deployment.yaml);
- the VictoriaLogs namespace, labels and port in [networkpolicy.yaml](deploy/kubernetes/networkpolicy.yaml).

```bash
kubectl apply -k deploy/kubernetes/
kubectl -n k8s-log-analyzer port-forward svc/k8s-log-analyzer 8080:80   # then http://localhost:8080
```

- **No public exposure**: the app has no authentication, so the Service is `ClusterIP` only. To publish it, put an Ingress with authentication in front (oauth2-proxy, basic auth…).
- **Restricted egress**: the server queries whatever VictoriaLogs URL is entered in the app. The NetworkPolicy only lets it reach DNS and VictoriaLogs, so it can't be used to reach other services in the cluster. This requires a CNI that enforces NetworkPolicies (Cilium, Calico…).
- **Hardened pod**: non-root user, read-only root filesystem, all capabilities dropped, no service account token, `restricted` Pod Security level on the namespace.
- **Memory**: bundles are built in memory. The 1 GiB limit covers windows of a few hundred thousand lines; raise it for larger windows.

### Tests and continuous integration

```bash
python3 -m unittest discover -s tests          # VictoriaLogs export and server (built-in fake VictoriaLogs)
node --test 'tests/js/*.test.mjs'              # parsers, rules, end-to-end analysis (Node 22+)
```
