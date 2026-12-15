## k8s-log-analyzer

Outil d'analyse de log bundles Kubernetes. L'analyse est faite entièrement dans le navigateur : les logs ne sont jamais envoyés à un serveur.

### Générer le bundle depuis VictoriaLogs

Les logs du cluster doivent être envoyés dans VictoriaLogs (vlagent, OpenTelemetry collector, Vector, Fluent Bit…). Le bundle se génère avec [scripts/vlogs_bundle.py](scripts/vlogs_bundle.py), qui ne demande que `python3` :

```bash
python3 scripts/vlogs_bundle.py --url http://127.0.0.1:9428 -s 24h
```

Cette commande produit `logs-bundle-<cluster>-<date>.zip` dans le dossier courant. C'est ce fichier qu'il faut fournir. L'app peut aussi charger les logs directement depuis VictoriaLogs, sans passer par un fichier (voir plus bas).

Options :

| Option | Rôle | Défaut |
|---|---|---|
| `--url URL` | URL de VictoriaLogs (`http(s)://hôte:port`) | obligatoire |
| `-s DURÉE` | fenêtre de logs, en `s`, `m`, `h` ou `d` (ex. `15m`, `6h`, `2d`) | `1h` |
| `-n NAMESPACE` | namespace à collecter (répétable) | tous |
| `-c NOM` | nom du cluster, affiché dans l'app | hôte de VictoriaLogs |
| `-o FICHIER` | nom de l'archive | `logs-bundle-<cluster>-<date>.zip` |
| `--fields ns,pod,conteneur` | noms des champs Kubernetes | détection automatique (`k8s.namespace.name`, `kubernetes.pod_namespace`…) |
| `--limit N` | nombre maximal de lignes | 2 000 000 |
| `--account-id`, `--project-id` | VictoriaLogs multi-tenant | – |

Exemple : `python3 scripts/vlogs_bundle.py --url http://127.0.0.1:9428 -s 6h -n kube-system -n flux-system -o incident.zip`

Contenu de l'archive :

```
logs-bundle-<cluster>-<date>/
├── manifest.json                      # cluster, date, fenêtre, nœuds, pods, redémarrages
└── <namespace>/<pod>/
    ├── <conteneur>.log                # lignes horodatées, triées
    └── <conteneur>.previous.log       # instances précédentes du conteneur, s'il a redémarré
```

Le nœud de chaque pod et les redémarrages sont déduits des métadonnées des logs :
- **Nœud** : `kubernetes.pod_node_name` ou `k8s.node.name`.
- **Redémarrages** : chaque instance d'un conteneur a son propre identifiant (`kubernetes.container_id`, ou `k8s.container.restart_count` en OpenTelemetry). Seuls les redémarrages de la fenêtre sont comptés, et un pod recréé sous le même nom (StatefulSet) compte aussi, car il ne se distingue pas d'un redémarrage.

Un pod qui ne démarre pas, ou qui est tué par manque de mémoire, n'écrit rien dans ses logs : ces problèmes ne sont pas visibles dans le bundle. Pour les voir, il faut aussi envoyer les événements Kubernetes dans VictoriaLogs.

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
python3 frontend/server.py --victorialogs http://127.0.0.1:9428
```

C'est le serveur qui interroge VictoriaLogs : l'URL doit être joignable depuis la machine du serveur, pas depuis ton poste. Il accepte n'importe quelle URL saisie dans l'app ; garde donc l'écoute par défaut sur `127.0.0.1` (accès par tunnel SSH). Le serveur construit le bundle et l'app l'analyse comme un fichier déposé.

#### Analyse des bases de données

```bash
python3 frontend/server.py --databases
```

L'onglet Anomalies analyse alors aussi les bases de données présentes dans les logs. Sans le serveur, ajouter `?databases` à l'URL de la page a le même effet.

- **Détection** : le moteur est reconnu au format des lignes de chaque fichier de logs, quel que soit le nom du pod. Moteurs reconnus : Redis, MySQL/MariaDB, MongoDB (format natif ou reconstruit depuis VictoriaLogs) et PostgreSQL. Les logs des clients, comme les jobs de sauvegarde, ne sont pas comptés comme des bases.
- **Règles par moteur** ([knowledge.js](frontend/static/js/knowledge.js), `DB_KB`) : crash et corruption, disque plein, persistance, mémoire, limites de connexions, réplication, authentification, verrous, requêtes lentes, sondes. Elles s'appliquent à toutes les lignes, y compris au niveau info, puisque MongoDB journalise par exemple ses échecs d'authentification en info. Chaque anomalie liste les valeurs les plus fréquentes (utilisateur, hôte, collection…).
- **IP publiques** : une anomalie signale les connexions reçues depuis des adresses qui ne sont pas privées.
- **Inventaire** : une anomalie de niveau info liste les bases détectées, avec leur nombre de lignes et d'erreurs.

Les combiner : `python3 frontend/server.py --databases --victorialogs http://127.0.0.1:9428`.

### Docker

```bash
docker build -t k8s-log-analyzer .
docker run --rm -p 127.0.0.1:8080:8080 k8s-log-analyzer --databases
```

Ou avec Compose : `docker compose up -d --build` ([compose.yaml](compose.yaml)). Les options du serveur se passent après le nom de l'image, ou dans `command:` avec Compose.

- **Port** : dans le conteneur, le serveur écoute sur toutes les interfaces (`HOST=0.0.0.0`). Publie le port sur `127.0.0.1` côté hôte, comme ci-dessus, pour qu'il ne soit accessible que par le tunnel SSH.
- **VictoriaLogs** : dans le conteneur, `127.0.0.1` désigne le conteneur lui-même. Pour un service de l'hôte (VictoriaLogs, port-forward ou tunnel), utilise `http://host.docker.internal:<port>` avec `--add-host host.docker.internal:host-gateway`. Ce service doit alors écouter sur l'interface Docker (`172.17.0.1`), et le pare-feu de l'hôte doit laisser passer ce trafic. Le plus simple, surtout avec un pare-feu comme UFW, est le réseau de l'hôte :

  ```bash
  docker run --rm --network host -e HOST=127.0.0.1 k8s-log-analyzer --victorialogs http://127.0.0.1:9428
  ```

- **Image** : l'utilisateur n'est pas root et un healthcheck interroge `/api/config`. Le [.dockerignore](.dockerignore) n'envoie au build que `frontend/` et `scripts/`, jamais de bundles ni de secrets.
