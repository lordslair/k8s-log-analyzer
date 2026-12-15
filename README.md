## k8s-log-analyzer

Outil d'analyse de log bundles Kubernetes. L'analyse est faite entièrement dans le navigateur : les logs ne sont jamais envoyés à un serveur.

### Générer le bundle à fournir

Le bundle se génère avec [scripts/collect-bundle.sh](scripts/collect-bundle.sh), depuis une machine qui a accès au cluster avec `kubectl`. Le script ne fait que lire : il ne modifie rien dans le cluster.

```bash
./scripts/collect-bundle.sh -s 24h
```

Cette commande produit `logs-bundle-<contexte>-<date>.zip` dans le dossier courant. C'est ce fichier qu'il faut fournir.

Options :

| Option | Rôle | Défaut |
|---|---|---|
| `-s DURÉE` | fenêtre de logs, en `h`, `m` ou `s` (ex. `6h`, `90m`) | `24h` |
| `-n NAMESPACE` | namespace à collecter (répétable) | tous |
| `-c CONTEXTE` | contexte kubeconfig | contexte courant |
| `-o FICHIER` | nom de l'archive | `logs-bundle-<contexte>-<date>.zip` |

Exemple : `./scripts/collect-bundle.sh -s 6h -n kube-system -n flux-system -o incident.zip`

Prérequis :
- `kubectl`, avec le droit de lister les pods et de lire leurs logs. Lister les nœuds est facultatif : sans ce droit, l'onglet Nœuds sera simplement vide.
- `zip` ou `python3`, pour créer l'archive.

Contenu de l'archive :

```
logs-bundle-<contexte>-<date>/
├── manifest.json                      # cluster, date, fenêtre, nœuds, pods, redémarrages
└── <namespace>/<pod>/
    ├── pod.yaml                       # kubectl get pod -o yaml
    ├── <conteneur>.log                # kubectl logs --timestamps --since=<durée>
    └── <conteneur>.previous.log       # instance précédente, si le conteneur a redémarré
```

Les logs doivent être horodatés (`--timestamps`) : c'est ce qui permet de construire la chronologie.

### Générer le bundle depuis VictoriaLogs

Si les logs du cluster sont envoyés dans VictoriaLogs (vlagent, OpenTelemetry collector, Vector, Fluent Bit…), le script peut les y lire au lieu d'appeler `kubectl logs` pour chaque conteneur. C'est beaucoup plus rapide : un seul appel à VictoriaLogs, plus deux appels `kubectl` pour l'état des pods et des nœuds.

```bash
./scripts/collect-bundle.sh -V http://127.0.0.1:9428 -s 15m
```

Les options `-s`, `-n`, `-c` et `-o` restent valables. Ce mode demande `python3`. Pour les cas particuliers, `scripts/vlogs_bundle.py` s'appelle aussi directement (`--help` pour la liste des options) :
- `--fields ns,pod,conteneur` force les noms des champs Kubernetes. Par défaut, ils sont détectés automatiquement (`k8s.namespace.name`, `kubernetes.pod_namespace`…).
- `--no-kubectl` n'interroge pas le cluster : le nœud de chaque pod et les redémarrages sont alors déduits des métadonnées des logs (voir plus bas).
- `--limit N` fixe le nombre maximal de lignes (2 000 000 par défaut).
- `--account-id` et `--project-id` servent pour un VictoriaLogs multi-tenant.

Différences avec le mode `kubectl logs` : les `pod.yaml` sont réduits aux statuts des conteneurs, qui sont les seules informations que l'app utilise. Les logs des instances précédentes d'un conteneur sont séparés dans `<conteneur>.previous.log`, d'après l'identifiant de conteneur (`kubernetes.container_id`, ou `k8s.container.restart_count` en OpenTelemetry).

**Sans kubectl**, l'état du cluster est déduit des métadonnées des logs :

| Information | Sans kubectl |
|---|---|
| Nœud de chaque pod, liste des nœuds | Oui (`kubernetes.pod_node_name` ou `k8s.node.name`), pour les pods qui ont écrit des logs |
| Redémarrages | Ceux de la fenêtre seulement. Un pod recréé sous le même nom (StatefulSet) compte aussi, car on ne peut pas le distinguer d'un redémarrage |
| Logs de l'instance précédente | Oui |
| Phase des pods (Pending, CrashLoopBackOff, ImagePullBackOff) | Non |
| Raison des arrêts (OOMKilled, code de sortie) | Non |
| État des nœuds (NotReady, pressions) | Non |
| Pods qui n'ont écrit aucun log dans la fenêtre | Non |

Un pod qui ne démarre pas, ou qui est tué par OOM, n'écrit rien : ces problèmes ne sont visibles qu'avec kubectl, ou en envoyant aussi les événements Kubernetes dans VictoriaLogs. L'app le rappelle par une anomalie de niveau info.

### Consulter l'app

```bash
python3 frontend/server.py            # écoute sur 127.0.0.1:8080
```

Depuis ton poste, ouvre un tunnel puis va sur http://localhost:8080 :

```bash
ssh -L 8080:127.0.0.1:8080 <machine>
```

Il suffit ensuite de glisser-déposer le `.zip` dans la page.

Pour charger les logs directement depuis VictoriaLogs, sans passer par un `.zip`, utilise le bouton « Depuis VictoriaLogs » de l'app. Il permet de saisir l'URL de VictoriaLogs (`http(s)://hôte:port`), une fenêtre de temps et des namespaces. L'app retient la dernière URL utilisée dans le navigateur. `--victorialogs` fixe l'URL proposée par défaut :

```bash
python3 frontend/server.py --victorialogs http://127.0.0.1:9428 --with-kubectl
```

C'est le serveur qui interroge VictoriaLogs : l'URL doit être joignable depuis la machine du serveur, pas depuis ton poste. Il accepte n'importe quelle URL saisie dans l'app ; garde donc l'écoute par défaut sur `127.0.0.1` (accès par tunnel SSH). Le serveur construit le bundle et l'app l'analyse comme un fichier déposé. `--with-kubectl` ajoute l'état des pods et des nœuds, avec le contexte kubectl courant du serveur (`--kube-context` pour en choisir un autre). Sans cette option, l'app n'affiche que les logs.

#### Analyse des bases de données

```bash
python3 frontend/server.py --databases
```

L'onglet Anomalies analyse alors aussi les bases de données présentes dans les logs. Sans le serveur, ajouter `?databases` à l'URL de la page a le même effet.

- **Détection** : le moteur est reconnu au format des lignes de chaque fichier de logs, quel que soit le nom du pod. Moteurs reconnus : Redis, MySQL/MariaDB, MongoDB (format natif ou reconstruit depuis VictoriaLogs) et PostgreSQL. Les logs des clients, comme les jobs de sauvegarde, ne sont pas comptés comme des bases.
- **Règles par moteur** ([knowledge.js](frontend/static/js/knowledge.js), `DB_KB`) : crash et corruption, disque plein, persistance, mémoire, limites de connexions, réplication, authentification, verrous, requêtes lentes, sondes. Elles s'appliquent à toutes les lignes, y compris au niveau info, puisque MongoDB journalise par exemple ses échecs d'authentification en info. Chaque anomalie liste les valeurs les plus fréquentes (utilisateur, hôte, collection…).
- **IP publiques** : une anomalie signale les connexions reçues depuis des adresses qui ne sont pas privées.
- **Inventaire** : une anomalie de niveau info liste les bases détectées, avec leur nombre de lignes et d'erreurs.

Les combiner : `python3 frontend/server.py --databases --victorialogs http://127.0.0.1:9428 --with-kubectl`.

### Docker

```bash
docker build -t k8s-log-analyzer .
docker run --rm -p 127.0.0.1:8080:8080 k8s-log-analyzer --databases
```

Ou avec Compose : `docker compose up -d --build` ([compose.yaml](compose.yaml)). Les options du serveur se passent après le nom de l'image, ou dans `command:` avec Compose.

- **Port** : dans le conteneur, le serveur écoute sur toutes les interfaces (`HOST=0.0.0.0`). Publie le port sur `127.0.0.1` côté hôte, comme ci-dessus, pour qu'il ne soit accessible que par le tunnel SSH.
- **VictoriaLogs** : dans le conteneur, `127.0.0.1` désigne le conteneur lui-même. Pour un service de l'hôte (VictoriaLogs, `kubectl port-forward`), utilise `http://host.docker.internal:<port>` avec `--add-host host.docker.internal:host-gateway`. Ce service doit alors écouter sur l'interface Docker (`kubectl port-forward --address 172.17.0.1 …`) et le pare-feu de l'hôte doit laisser passer ce trafic. Le plus simple, surtout avec un pare-feu comme UFW, est le réseau de l'hôte :

  ```bash
  docker run --rm --network host -e HOST=127.0.0.1 k8s-log-analyzer --victorialogs http://127.0.0.1:9428
  ```

- **kubectl** (`--with-kubectl`) : l'image contient kubectl, en version v1.35.2 par défaut (`--build-arg KUBECTL_VERSION=vX.Y.Z` pour en choisir une autre, vide pour ne pas l'installer). Monte un kubeconfig en lecture seule : `-v ~/.kube/config:/kube/config:ro -e KUBECONFIG=/kube/config`. Un kubeconfig qui s'authentifie par un plugin (`exec`, comme `kubelogin` ou `aws`) ne fonctionnera pas tel quel, car le plugin n'est pas dans l'image.
- **Image** : l'utilisateur n'est pas root et un healthcheck interroge `/api/config`. Le [.dockerignore](.dockerignore) n'envoie au build que `frontend/` et `scripts/`, jamais de bundles ni de kubeconfig.
