# SQL Workbook : mode déconnecté (jobs serveur)

Suite du plan `2026-12-05-sql-workbook.md`. Lot et PR séparés, après la fusion du workbook.

## Contexte

Aujourd'hui, une requête distante appartient à la connexion Quack de sa session. Quand le desktop s'arrête, elle est annulée : par `quack_cancel` à la sortie de l'app, par la fermeture d'onglet, ou par le nettoyeur du recorder (`share_max_query_seconds`). Ce comportement par défaut reste.

Le **mode déconnecté** est une demande explicite, faite au lancement : « continue sur le serveur même si je me déconnecte ». Le desktop peut revenir plus tard, même après un redémarrage, pour consulter le statut puis le résultat.

### Ce que Quack ne fait pas (mesuré le 2026-12-06, `examples/workbook_kill_probe.rs`)

- La requête d'un client tué **continue** sur le serveur : encore active 390 s après. Mais son résultat n'est destiné à personne.
- `quack_enable_reconnects`, avec le même `client_id`, ne permet pas à un **nouveau processus** de récupérer ce résultat : R2 recalcule tout (7,1 s, comme un client inconnu). Le cache de Quack sert à rejouer un transfert interrompu au sein d'un client vivant.
- `quack_cancel(catalog, connection_id)` est une fonction client. Le serveur peut quand même annuler, en s'attachant à lui-même ; c'est ce que fait déjà `share::Reaper`.

Conclusion : un job déconnecté ne peut pas être une requête Quack qui survit à son client. Il doit être **exécuté par le recorder lui-même**, sur sa propre connexion, et son résultat **matérialisé** côté serveur.

### Ce qui existe déjà et se réutilise

- `adsb-data-engine::workbook` sait exécuter, mettre en file, chronométrer, annuler et limiter dans le temps des jobs sur une connexion clonée d'un `StorageHandle`. C'est `LocalExecutor`, que le recorder peut utiliser tel quel.
- La garde (`workbook::guard`), côté serveur cette fois. Le job tourne avec les droits complets du recorder : la garde y est la seule barrière contre une écriture accidentelle.
- Les tables d'historique (`sql_query_history`) et l'historique des sessions.

## Décisions à prendre (grill avant implémentation)

| Sujet | Proposition |
|---|---|
| Transport | **A (préféré)** : des fonctions SQL enregistrées par le recorder dans son instance, appelées par Quack (`quack_query_by_name`) : `adsb_job_submit(sql, title, owner)`, `adsb_jobs()`, `adsb_job_cancel(id)`, `adsb_job_delete(id)`. Elles réutilisent le port 9494 et le token du partage, sans nouvelle surface réseau. **B (repli)** : des routes HTTP `/v1/jobs` sur le recorder, avec `Authorization: Bearer <share_token>` obligatoire ; mais `/tools` n'a aujourd'hui aucune authentification et n'écoute qu'en local. Le spike décide. |
| Stockage des résultats | Une base DuckDB **séparée** sur le recorder (`<db>.jobs.db`), attachée par le recorder (`workbook_jobs`). Elle contient la table `jobs` (statut) et une table de résultat par job. Le fichier de la base d'enregistrement ne grossit pas, et l'ensemble se supprime d'un bloc. Alternative : des fichiers Parquet, relus via `quack_query_by_name('edge', 'SELECT … FROM read_parquet(…)')`. Le spike décide. |
| Lecture du résultat | Aperçu de 10 000 lignes et export complet, par le même chemin qu'une requête distante : un `SELECT` sur la table de résultat, poussé vers le serveur. |
| Propriétaire | Un libellé `owner` envoyé par le desktop (le `source_id` du client et le titre de l'onglet). Pas d'isolation entre clients, puisque le token donne déjà tous les droits. La liste montre tous les jobs, filtrables par propriétaire. |
| Limites serveur | `detached_max_jobs_running` (1 sur un Pi), `detached_max_seconds` (3 600), `detached_max_result_rows` (1 000 000) ou une limite en octets, `detached_retention_hours` (24), `detached_max_disk_mb` (512). Un job qui dépasse une limite échoue avec un message clair. Le `memory_limit` du partage s'applique, puisque c'est la même instance. |
| Redémarrage du recorder | Les jobs `running` au démarrage deviennent `interrupted` (pas de reprise automatique). Les résultats déjà écrits restent lisibles jusqu'à l'expiration de leur durée de conservation. |
| Concurrence avec l'ingestion | Les jobs tournent sur une connexion clonée, comme une requête du workbook. Une seule à la fois sur un Pi. On mesure que `make verify` et la métrique de persistance restent stables pendant un job lourd. |
| Nettoyeur | Les jobs déconnectés ne passent pas par une connexion Quack : `share_max_query_seconds` ne les touche pas. Leur borne est `detached_max_seconds`. |
| UI | Au lancement, « Run on the server (keep going if I disconnect) ». Un volet **Server jobs** liste statut, durée, lignes et propriétaire, avec Open (aperçu), Export, Cancel et Delete. Rafraîchissement par interrogation toutes les 5 s quand le volet est visible : pas d'événement poussé par Quack. |
| Agent / A2UI | La même API. Un job déconnecté est le bon support pour une analyse longue demandée par l'agent. Rien dans ce lot. |
| Embedded | Sans objet : il n'y a pas de serveur. L'option ne s'affiche qu'en remote. |

## Phase 0 : spike (décide le transport et le stockage)

Tests d'intégration sur un Quack en processus, avec le relais gelable de `tests/workbook_remote.rs`. Questions :
1. Une table function Rust enregistrée sur la connexion du recorder (duckdb-rs, feature `vtab`) est-elle visible et exécutable par `quack_query_by_name` depuis un client ? Sur quelle connexion s'exécute-t-elle ?
2. Une table function peut-elle démarrer un travail asynchrone (un thread qui clone une connexion) et rendre la main tout de suite ? L'exécution continue-t-elle après la déconnexion du client ?
3. Un catalogue attaché par le serveur (`workbook_jobs`) est-il lisible par un client Quack (`edge.workbook_jobs.…`), ou seulement le catalogue par défaut ? Si c'est le second cas : un schéma dans la base principale, ou une lecture par `quack_query_by_name`.
4. Coût d'écriture d'un résultat de 1 M de lignes sur le Pi, en CTAS ou en Parquet (temps, RSS, disque), pendant l'ingestion.
5. La garde, exécutée côté serveur sur le SQL reçu, refuse-t-elle tout ce que refuse la garde du client ? Même module, mais une connexion différente.

Livrable : un compte rendu dans ce fichier, le transport et le stockage choisis, et les tests du spike gardés comme tests de non-régression.

## Phase 1 : moteur (`adsb-data-engine/src/workbook/detached.rs`)

- `DetachedJobs` : le registre persistant (table `jobs` : id, owner, title, sql, state, submitted_at, started_at, finished_at, rows, bytes, error, result_table), une file de jobs, un exécuteur à N workers, et les limites.
- Exécution : garde, puis matérialisation du résultat (`CREATE TABLE … AS`, ou `COPY … TO` Parquet) dans le stockage des jobs, avec le timeout et l'annulation existants.
- Au démarrage, les jobs `running` passent à `interrupted`.
- Un nettoyeur de conservation supprime les résultats expirés et applique le quota disque, en commençant par les plus anciens.
- Tests TDD : cycle de vie, limites (temps, lignes, disque), annulation, redémarrage, conservation, garde.

## Phase 2 : serveur (`adsb-data-server`)

- Exposition par le transport choisi en phase 0. Désactivé par défaut : `detached_jobs = true` doit être explicite.
- Les réglages `detached_*` dans `config.rs`, `render-config.py` et les deux templates. Le template de la flotte : 1 job à la fois, 1 h au plus.
- Métriques `/metrics` : jobs en cours, en attente et terminés par état, octets stockés.
- `DEPLOYMENT.md` : les limites et le coût disque sur un Pi.

## Phase 3 : desktop

- Commandes Tauri : `sql_detach(session_id, sql, title)`, `sql_detached_jobs()`, `sql_detached_cancel(id)`, `sql_detached_delete(id)`. Elles passent par la session distante de l'onglet, et donc par sa connexion Quack.
- L'aperçu et l'export d'un résultat passent par le chemin de jobs existant (`sql_submit` / `sql_export` sur la table de résultat).
- Front : l'option au lancement (remote seulement), le volet Server jobs (interrogation toutes les 5 s quand il est visible), et une notification quand un job suivi se termine.

## Phase 4 : documentation

Section DESIGN.md (mode déconnecté, transport, limites, redémarrage), CLAUDE.md du desktop si un piège apparaît, puis `graphify update .`.

## Vérification

- Bout en bout en remote :
  - lancer un job déconnecté lourd, **tuer le desktop** (`kill -9`), le relancer : le job apparaît, se termine, et son résultat s'ouvre et s'exporte ;
  - redémarrer le recorder pendant un job : il devient `interrupted` ;
  - dépasser chaque limite : message clair, rien de bloqué.
- Pi : `make verify` et la métrique de persistance restent stables pendant un job ; le disque utilisé respecte le quota.

## Taille estimée

À peu près celle des étapes 8 et 9 du workbook réunies, plus le spike. Le risque principal est la phase 0 : si le transport A échoue, B ajoute une surface HTTP authentifiée au recorder.
