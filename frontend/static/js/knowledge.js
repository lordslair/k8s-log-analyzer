/* Base de connaissances des patterns connus.
 * Chaque règle est testée sur le message des lignes warning/erreur/critique, dans l'ordre :
 * la première qui correspond l'emporte (le « bruit connu » est donc évalué en premier).
 *   sev   : critical | high | medium | low | noise  (noise = bruit bénin connu, rétrogradé)
 * Pour ajouter un pattern : ajouter un objet à cette liste, rien d'autre à modifier.
 */
(function (root) {
  'use strict';

  const KB = [
    // ---------- Bruit connu (rétrogradé) ----------
    { id: 'noise-coredns-glob', sev: 'noise', cat: 'Bruit connu',
      title: 'CoreDNS : pas de configuration custom',
      re: /No files matching import glob pattern: \/etc\/coredns\/custom/i,
      why: "Message attendu quand aucune configuration CoreDNS personnalisée n'est fournie (défaut k3s).", action: '-' },
    { id: 'noise-deprecation', sev: 'noise', cat: 'Bruit connu',
      title: 'Avertissements de dépréciation',
      re: /is deprecated|Deprecated: Option/i,
      why: "Dépréciations de code ou de configuration, sans impact sur le fonctionnement.", action: '-' },
    // ---------- Bases de données ----------
    { id: 'pg-auth-failed', sev: 'medium', cat: 'Base de données',
      title: "PostgreSQL : échec d'authentification",
      re: /(Peer|password) authentication failed for user|no pg_hba\.conf entry/i,
      why: "Un client a été refusé par PostgreSQL. Une tentative isolée via [local] correspond souvent à une action manuelle d'un opérateur.",
      action: "Déterminer si la connexion vient d'un service (secret d'identifiants désynchronisé) ou d'une intervention manuelle." },
    { id: 'pg-duplicate', sev: 'medium', cat: 'Base de données',
      title: "PostgreSQL : violation de contrainte d'unicité",
      re: /duplicate key value violates unique constraint|UniqueViolation/i,
      why: "Une insertion entre en collision avec un enregistrement existant. C'est souvent le symptôme de données incohérentes ou d'un traitement exécuté deux fois.",
      action: "Identifier la contrainte et la table concernées, puis l'application à l'origine de l'insertion." },
    { id: 'pg-missing-relation', sev: 'low', cat: 'Base de données',
      title: 'PostgreSQL : table interrogée dans la mauvaise base',
      re: /relation "[^"]+" does not exist/i,
      why: "Une requête vise une table absente de cette base. Sur une connexion [local], c'est généralement une requête manuelle sur la mauvaise base.",
      action: "Ignorer si c'est manuel ; sinon vérifier les migrations de schéma (db sync)." },
    { id: 'db-unreachable', sev: 'high', cat: 'Base de données',
      title: 'Base de données injoignable',
      re: /OperationalError|could not connect to server|Can't connect to (MySQL|PostgreSQL)|connection to server at .* failed|too many connections|remaining connection slots are reserved/i,
      why: "Le service n'arrive pas à ouvrir de connexion vers sa base.",
      action: "Vérifier le pod de la base (ex. *-1 pour CloudNativePG), son nombre de connexions et le service d'accès (-rw)." },

    // ---------- DNS ----------
    { id: 'dns-timeout', sev: 'high', cat: 'Réseau',
      title: 'Résolution DNS en échec (timeout)',
      re: /Lookup timed out|Temporary failure in name resolution|gaierror|i\/o timeout.*:53|no such host/i,
      why: "Le pod n'arrive pas à résoudre les noms (CoreDNS injoignable ou surchargé, problème réseau Cilium).",
      action: "Vérifier les pods CoreDNS (kube-system) et la connectivité depuis le nœud qui héberge le pod." },

    // ---------- Sécurité ----------
    { id: 'tls', sev: 'high', cat: 'Sécurité',
      title: 'Erreur TLS / certificat',
      re: /x509: certificate|certificate (has )?expired|certificate verify failed|SSLError|tls: (bad certificate|handshake failure)/i,
      why: "Échec de validation TLS (certificat expiré, CA inconnue, mauvais SAN).",
      action: "Vérifier les dates d'expiration (cert-manager, certificats k3s) et le bundle de CA." },

    // ---------- Kubernetes / Flux / Cilium ----------
    { id: 'flux-crd-missing', sev: 'high', cat: 'GitOps',
      title: "Flux : CRD manquante (version d'API non servie)",
      re: /the server could not find the requested resource \(get [\w.]+toolkit\.fluxcd\.io\)/i,
      why: "Un contrôleur Flux surveille une version d'API (ex. v1beta2) que le cluster ne sert plus : décalage de version entre les contrôleurs et les CRD installées.",
      action: "Aligner la version des contrôleurs Flux et des CRD (flux check / flux install), puis redémarrer le contrôleur concerné." },
    { id: 'flux-reconcile', sev: 'high', cat: 'GitOps',
      title: 'Flux : échec de réconciliation',
      re: /Reconciliation failed|failed to reconcile|install retries exhausted|upgrade retries exhausted|Helm (install|upgrade) failed|health check failed/i,
      why: "Une Kustomization ou une HelmRelease n'a pas pu être appliquée : l'état déclaré ne correspond pas à l'état réel.",
      action: "Lancer `flux get all -A --status-selector ready=false` et lire le message d'erreur de l'objet concerné." },
    { id: 'tofu-failed', sev: 'high', cat: 'GitOps',
      title: 'Tofu-controller : échec de plan/apply',
      re: /error running (Plan|Apply)|terraform (plan|apply) failed|tofu (plan|apply) failed/i,
      why: "Un objet Terraform/OpenTofu n'a pas pu être appliqué.",
      action: "Consulter le pod runner et les outputs de l'objet Terraform." },
    { id: 'k8s-api-unreachable', sev: 'high', cat: 'Kubernetes',
      title: 'API Kubernetes injoignable',
      re: /dial tcp [\d.:]+:6443: connect: connection refused|Unable to connect to the server|the server was unable to return a response|etcdserver: request timed out|apiserver not ready/i,
      why: "Le control plane ne répond pas : les contrôleurs ne réconcilient plus.",
      action: "Vérifier k3s sur les nœuds controllers (journalctl -u k3s) et etcd/kine." },
    { id: 'k8s-leader-lost', sev: 'medium', cat: 'Kubernetes',
      title: "Perte d'élection de leader",
      re: /leader(ship)? (election )?lost|failed to renew lease|lost lease|stopped leading/i,
      why: "Un contrôleur a perdu son verrou de leader (API lente ou pod qui se fige).",
      action: "Corréler avec la latence de l'API et les redémarrages du pod." },
    { id: 'metrics-scrape', sev: 'medium', cat: 'Kubernetes',
      title: "metrics-server : échec de collecte sur un nœud",
      re: /Failed to scrape node/i,
      why: "metrics-server n'arrive pas à joindre le kubelet d'un nœud (métriques de ressources et HPA impactés).",
      action: "Vérifier la connectivité réseau vers le nœud concerné (Cilium) et le kubelet sur le port 10250." },
    { id: 'cilium-errors', sev: 'medium', cat: 'Réseau',
      title: 'Cilium : erreur de datapath ou d\'endpoint',
      re: /(Unable to|Failed to) (restore|regenerate|update|create|sync) (endpoint|policy|BPF|ipcache)|BPF program .* failed|endpoint regeneration failed/i,
      why: "Le CNI n'arrive pas à programmer le réseau de certains pods.",
      action: "Lancer `cilium status` et `cilium endpoint list` sur l'agent concerné." },
    { id: 'cilium-podcidr', sev: 'low', cat: 'Réseau',
      title: 'Cilium : PodCIDR pas encore disponible',
      re: /required IPv4 PodCIDR not available/i,
      why: "Message transitoire au démarrage de l'agent, en attente de l'objet node.",
      action: "Ignorer s'il n'apparaît qu'une fois au démarrage." },

    // ---------- Système / générique (évalués en dernier) ----------
    { id: 'oom', sev: 'critical', cat: 'Ressources',
      title: 'Mémoire épuisée (OOM)',
      re: /OOMKilled|Out of memory|Cannot allocate memory|MemoryError|oom-kill/i,
      why: "Un processus a été tué ou a échoué faute de mémoire.",
      action: "Augmenter la limite mémoire ou chercher une fuite ; vérifier la pression mémoire du nœud." },
    { id: 'disk-full', sev: 'critical', cat: 'Ressources',
      title: 'Disque plein',
      re: /No space left on device|disk quota exceeded/i,
      why: "Plus d'espace disponible sur un volume.",
      action: "Nettoyer ou agrandir le volume (PVC local-path, /var/lib/rancher)." },
    { id: 'timeout', sev: 'medium', cat: 'Réseau',
      title: 'Timeouts répétés',
      re: /timed out|context deadline exceeded|ReadTimeout|ConnectTimeout|Gateway Time-?out/i,
      why: "Des appels entre composants n'aboutissent pas dans les délais.",
      action: "Identifier la cible de l'appel et vérifier sa charge et sa disponibilité." },
    { id: 'conn-refused', sev: 'medium', cat: 'Réseau',
      title: 'Connexion refusée ou réinitialisée',
      re: /Connection refused|connection reset by peer|ECONNREFUSED|Broken pipe/i,
      why: "Le service cible refuse ou coupe les connexions (pod en redémarrage, mauvais port, network policy).",
      action: "Identifier la cible à partir du message et vérifier son état à ce moment-là." },
  ];

  /* ---------- Bases de données (analyse optionnelle, activée par --databases) ----------
   * DB_ENGINES : reconnaissance du moteur d'après le format des lignes d'un fichier de logs ;
   *   client : capture l'adresse IP d'un client qui se connecte (contrôle des IP publiques).
   * DB_KB : règles propres à chaque moteur, testées sur toutes les lignes (y compris info :
   *   MongoDB journalise par exemple les échecs d'authentification au niveau I).
   *   key : capture facultative ; ses valeurs les plus fréquentes sont listées dans l'anomalie.
   *   Les lignes JSON MongoDB existent sous deux formes : native ("attr":{"remote":…})
   *   et reconstruite depuis VictoriaLogs ("attr.remote": …), d'où les motifs "(?:attr\.)?x": ?".
   */
  const DB_ENGINES = [
    { id: 'redis', label: 'Redis',
      detect: /^\d+:[MSCX] \d{1,2} [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d\.\d{3} [.\-*#] /,
      client: /Accepted (\d{1,3}(?:\.\d{1,3}){3}):\d+/ },
    { id: 'mysql', label: 'MySQL / MariaDB', variant: text => /mariadb/i.test(text) ? 'MariaDB' : 'MySQL',
      detect: /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?Z? +\d+ \[(?:Note|Warning|ERROR|System)\]/,
      client: /host: '(\d{1,3}(?:\.\d{1,3}){3})'|Access denied for user '[^']*'@'(\d{1,3}(?:\.\d{1,3}){3})'/ },
    { id: 'mongodb', label: 'MongoDB',
      detect: /^\{"t":\{"\$date"|^\{.*"t\.\$date": ?"/,
      client: /"msg": ?"Connection accepted".*?"(?:attr\.)?remote": ?"(\d{1,3}(?:\.\d{1,3}){3}):\d+"/ },
    { id: 'postgres', label: 'PostgreSQL',
      detect: /"logger":"postgres"|^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)? \w+ \[\d+\] (?:LOG|ERROR|FATAL|WARNING|STATEMENT):/,
      client: /connection received: host=(\d{1,3}(?:\.\d{1,3}){3})/ },
  ];

  const DB_KB = [
    // ----- Redis -----
    { db: 'redis', id: 'redis-crash', sev: 'critical', title: 'Redis : crash ou chargement des données impossible',
      re: /REDIS BUG REPORT|crashed by signal|Guru Meditation|Short read or OOM loading DB|Fatal error loading the DB|Bad file format reading the append only file/i,
      why: "Redis s'est arrêté brutalement ou n'a pas pu recharger ses données au démarrage.",
      action: "Lire les lignes qui précèdent le crash, vérifier l'intégrité des fichiers RDB/AOF et la mémoire du pod." },
    { db: 'redis', id: 'redis-oom', sev: 'high', title: 'Redis : mémoire maximale atteinte (écritures refusées)',
      re: /OOM command not allowed|used memory > 'maxmemory'/i,
      why: "Redis a atteint maxmemory et refuse les écritures (politique noeviction ou clés non évictables).",
      action: "Augmenter maxmemory et la limite du pod, ou choisir une politique d'éviction adaptée (allkeys-lru…)." },
    { db: 'redis', id: 'redis-persist', sev: 'high', title: 'Redis : échec de la persistance sur disque',
      re: /MISCONF|Background saving error|Failed opening the (?:temp )?RDB file|Write error (?:saving DB on disk|writing append only file)|Can't save in background|Error writing to the AOF file|Can't open the append-only file/i,
      why: "Les sauvegardes RDB/AOF échouent : en cas de redémarrage, les dernières écritures seront perdues. Avec MISCONF, Redis refuse aussi les écritures.",
      action: "Vérifier l'espace et les droits du volume de données, et la mémoire disponible pour le fork." },
    { db: 'redis', id: 'redis-aof-slow', sev: 'medium', title: 'Redis : disque trop lent pour l\'AOF',
      re: /Asynchronous AOF fsync is taking too long/i,
      why: "Le disque n'absorbe pas les fsync de l'AOF : la latence de Redis augmente.",
      action: "Vérifier les performances du volume (classe de stockage) ou passer appendfsync à everysec." },
    { db: 'redis', id: 'redis-maxclients', sev: 'high', title: 'Redis : nombre maximal de clients atteint',
      re: /max number of clients reached/i,
      why: "Redis refuse les nouvelles connexions : une application ouvre trop de connexions ou ne les referme pas.",
      action: "Identifier le client qui multiplie les connexions (CLIENT LIST) et vérifier ses pools de connexions." },
    { db: 'redis', id: 'redis-replication', sev: 'medium', title: 'Redis : réplication interrompue',
      re: /Connection with master lost|MASTER timeout|Error condition on socket for SYNC|Unable to connect to MASTER|Timeout connecting to the MASTER|Disconnecting timedout replica|Master is currently unable to PSYNC/i,
      key: /(?:MASTER|master|replica)[^\d]*(\d{1,3}(?:\.\d{1,3}){3}:\d+)/,
      why: "Le lien entre le primaire et un réplica a été coupé, ce qui déclenche une resynchronisation (complète si le backlog ne suffit pas).",
      action: "Vérifier la connectivité entre les pods Redis, la taille du repl-backlog et les redémarrages éventuels." },
    { db: 'redis', id: 'redis-sysconf', sev: 'low', title: 'Redis : réglage système déconseillé',
      re: /WARNING (?:overcommit_memory|Memory overcommit must be enabled|you have Transparent Huge Pages|The TCP backlog setting)|WARNING.*vm\.overcommit_memory/i,
      why: "Redis signale un réglage du noyau du nœud défavorable (overcommit, THP, somaxconn) qui peut faire échouer les sauvegardes en arrière-plan.",
      action: "Ajuster les sysctl du nœud (vm.overcommit_memory=1) si les sauvegardes échouent ; sinon, à garder en tête." },

    // ----- MySQL / MariaDB -----
    { db: 'mysql', id: 'mysql-crash', sev: 'critical', title: 'MySQL/MariaDB : crash ou corruption',
      re: /mysqld got signal|mariadbd got signal|Assertion failure|This could be because you hit a bug|Database page corruption|InnoDB: .*[Cc]orrupt|is marked as crashed|Incorrect key file for table/i,
      why: "Le serveur s'est arrêté brutalement ou a détecté une corruption de données.",
      action: "Lire les lignes autour du crash, vérifier les tables concernées (CHECK TABLE) et l'état du volume." },
    { db: 'mysql', id: 'mysql-disk', sev: 'critical', title: 'MySQL/MariaDB : disque plein',
      re: /Disk (?:is )?full|The table '[^']+' is full|errno: 28|No space left on device/i,
      why: "Le volume de données est plein : les écritures échouent.",
      action: "Agrandir le volume ou purger les binlogs et données inutiles." },
    { db: 'mysql', id: 'mysql-recovery', sev: 'medium', title: 'MySQL/MariaDB : récupération après arrêt brutal',
      re: /Starting crash recovery|Database was not shutdown normally|Crash recovery finished|Starting recovery for XA/i,
      why: "Le serveur a redémarré sans arrêt propre (OOMKilled, nœud perdu, kill) et rejoue ses journaux.",
      action: "Chercher la cause de l'arrêt précédent (redémarrages et OOM du pod, état du nœud)." },
    { db: 'mysql', id: 'mysql-too-many', sev: 'high', title: 'MySQL/MariaDB : trop de connexions',
      re: /Too many connections|max_connections|Too many open files/i,
      why: "Le serveur refuse des connexions : limite atteinte ou fuite de connexions côté application.",
      action: "Comparer max_connections avec les pools des applications (SHOW PROCESSLIST)." },
    { db: 'mysql', id: 'mysql-access-denied', sev: 'medium', title: "MySQL/MariaDB : accès refusé",
      re: /Access denied for user/i,
      key: /Access denied for user '([^']*)'@'([^']*)'/i,
      why: "Des connexions sont refusées : mot de passe désynchronisé avec un secret, utilisateur supprimé, ou tentatives non autorisées.",
      action: "Identifier l'utilisateur et l'hôte, puis l'application correspondante." },
    { db: 'mysql', id: 'mysql-probe', sev: 'low', title: 'MySQL/MariaDB : connexions fermées sans authentification (sonde probable)',
      re: /Aborted connection .*user: 'unauthenticated'/i,
      key: /host: '([^']+)'/i,
      why: "Un client ouvre une connexion TCP puis la ferme sans s'authentifier. À intervalle régulier et depuis la même adresse, c'est typiquement une sonde (tcpSocket, supervision, scanner de ports).",
      action: "Identifier le pod derrière l'adresse. Remplacer une sonde TCP par une sonde applicative (healthcheck.sh, mysqladmin ping) supprime ces messages." },
    { db: 'mysql', id: 'mysql-aborted', sev: 'medium', title: 'MySQL/MariaDB : connexions client interrompues',
      re: /Aborted connection .*(?:Got an error|Got timeout) (?:reading|writing) communication packets/i,
      key: /user: '([^']+)' host: '([^']+)'/i,
      why: "Des connexions authentifiées sont coupées sans fermeture propre : application qui crashe, timeout réseau, ou wait_timeout trop court pour le pool.",
      action: "Corréler avec les redémarrages et erreurs de l'application cliente, et comparer wait_timeout avec la durée de vie du pool." },
    { db: 'mysql', id: 'mysql-deadlock', sev: 'medium', title: 'MySQL/MariaDB : verrous (deadlock, attente)',
      re: /Deadlock found|LATEST DETECTED DEADLOCK|Lock wait timeout exceeded/i,
      why: "Des transactions se bloquent mutuellement ou attendent trop longtemps un verrou.",
      action: "Examiner SHOW ENGINE INNODB STATUS et l'ordre d'accès aux tables dans l'application." },
    { db: 'mysql', id: 'mysql-replication', sev: 'high', title: 'MySQL/MariaDB : réplication ou cluster en erreur',
      re: /Slave (?:I\/O|SQL)|Replica (?:I\/O|SQL)|Error reading packet from server|WSREP:.*(?:failed|non-primary|Will never receive state)|SST failed|Member .* left the group/i,
      why: "La réplication (ou le cluster Galera) est cassée ou dégradée : les réplicas ne sont plus à jour.",
      action: "Vérifier SHOW REPLICA STATUS (ou wsrep_cluster_status) et la connectivité entre les membres." },

    // ----- MongoDB -----
    { db: 'mongodb', id: 'mongo-fatal', sev: 'critical', title: 'MongoDB : erreur fatale',
      re: /"s": ?"F"|"level": ?"F"|Fatal assertion|Invariant failure|"msg": ?"(?:Writing fatal message|Got signal)|WT_PANIC/,
      why: "Le serveur MongoDB s'est arrêté sur une erreur fatale.",
      action: "Lire le message fatal et les lignes précédentes ; vérifier le volume de données et la mémoire." },
    { db: 'mongodb', id: 'mongo-wiredtiger', sev: 'high', title: 'MongoDB : erreur du moteur de stockage (WiredTiger)',
      re: /"msg": ?"WiredTiger error message"|WiredTiger error/,
      why: "Le moteur de stockage signale une erreur d'accès aux données (disque, corruption, cache).",
      action: "Vérifier l'espace et les performances du volume, puis l'intégrité (validate) des collections citées." },
    { db: 'mongodb', id: 'mongo-auth-failed', sev: 'medium', title: "MongoDB : échec d'authentification",
      re: /"msg": ?"(?:Failed to authenticate|Authentication failed)"/,
      key: /"(?:attr\.)?user": ?"([^"]*)"/,
      why: "Des clients n'arrivent pas à s'authentifier : identifiants désynchronisés, mauvaise base d'authentification, ou client qui abandonne la négociation.",
      action: "Lire attr.error sur les lignes concernées et identifier l'application par attr.client." },
    { db: 'mongodb', id: 'mongo-authz', sev: 'low', title: 'MongoDB : commandes refusées (droits insuffisants)',
      re: /"msg": ?"Checking authorization failed"/,
      key: /not authorized on (\w+) to execute command \{ (\w+): \\?"?([\w.$-]*)/,
      why: "Un client authentifié exécute des commandes pour lesquelles son rôle n'a pas les droits. C'est souvent un outil de supervision ou d'administration qui sonde des informations (shardIdentity…) : sans impact, mais bruyant.",
      action: "Identifier le client (même ctx/conn dans les lignes voisines) et lui donner le rôle adapté (clusterMonitor) ou ignorer." },
    { db: 'mongodb', id: 'mongo-slow', sev: 'low', title: 'MongoDB : requêtes lentes',
      re: /"msg": ?"Slow query"/,
      key: /"(?:attr\.)?ns": ?"([^"]+)"/,
      why: "Des opérations dépassent le seuil slowms (100 ms par défaut).",
      action: "Examiner les collections listées : index manquants (planSummary COLLSCAN) ou volume de données." },
    { db: 'mongodb', id: 'mongo-conn-limit', sev: 'high', title: 'MongoDB : limite de connexions atteinte',
      re: /connection refused because (?:there are )?too many open connections|Too many open files/i,
      why: "MongoDB refuse de nouvelles connexions.",
      action: "Vérifier maxIncomingConnections, les ulimits et les pools de connexions des applications." },
    { db: 'mongodb', id: 'mongo-replset', sev: 'medium', title: 'MongoDB : changement d\'état du replica set',
      re: /"msg": ?"(?:Replica set state transition|Starting an election|Election succeeded|Stepping down|Heartbeat failed|No primary detected|Member is now in state)/,
      why: "Le replica set a changé de primaire ou perdu un membre : les clients voient une coupure courte.",
      action: "Corréler avec les redémarrages des pods MongoDB et la latence réseau entre eux." },
  ];

  /** Règles de base de données applicables à un moteur, première correspondance retenue. */
  function matchDB(engine, line) {
    for (let i = 0; i < DB_KB.length; i++) {
      const r = DB_KB[i];
      if (r.db === engine && r.re.test(line)) return r;
    }
    return null;
  }

  const SEV_ORDER = { critical: 0, high: 1, medium: 2, low: 3, info: 4, noise: 5 };
  const SEV_LABEL = { critical: 'Critique', high: 'Élevée', medium: 'Moyenne', low: 'Faible', info: 'Info', noise: 'Bruit' };

  function matchKB(msg) {
    for (let i = 0; i < KB.length; i++) {
      const r = KB[i];
      if (r.re.test(msg)) return r;
    }
    return null;
  }

  root.LBA = root.LBA || {};
  Object.assign(root.LBA, { KB, matchKB, DB_ENGINES, DB_KB, matchDB, SEV_ORDER, SEV_LABEL });
})(typeof window !== 'undefined' ? window : globalThis);
