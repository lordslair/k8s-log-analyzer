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
      why: "metrics-server n'arrive pas à joindre le kubelet d'un nœud (kubectl top et HPA impactés).",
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
  Object.assign(root.LBA, { KB, matchKB, SEV_ORDER, SEV_LABEL });
})(typeof window !== 'undefined' ? window : globalThis);
