# SQL Workbook — requêtes libres sur DuckDB, avec pushdown Quack

## Context

Le desktop n'expose aujourd'hui que des requêtes figées (`query_bbox`, `get_rate_stats`…). On ajoute une capacité de **requête libre** : des sessions DuckDB à état, une par onglet, où l'on saisit du SQL à la main. Chaque requête s'exécute en **asynchrone**, avec un suivi du statut et du temps, une annulation, un aperçu du résultat et un **téléchargement**. L'étape suivante, hors de ce lot, fera générer l'affichage par l'agent via **A2UI au-dessus d'AG-UI**. L'API est donc construite autour de jobs adressables par `job_id`, avec un schéma typé séparé des lignes.

Principe directeur : **exécuter là où vivent les données**.
- **Embedded** : la connexion est clonée localement (`try_clone`).
- **Remote** : la requête est poussée vers le serveur par le *pushdown* Quack de DuckDB 2.0. Une bascule par requête permet de l'exécuter en local à la place.

La même API de jobs sert les deux modes.

### Décisions (grill)

| Sujet | Décision |
|---|---|
| Session | connexion dédiée avec état, une par onglet, 4 au maximum ; TEMP et SET survivent entre requêtes |
| Garde | côté client : liste blanche de types d'instruction + liste noire de fonctions. Pas de garde côté daemon pour l'instant : le token Quack reste en lecture et écriture, limite documentée |
| Volumétrie | aperçu plafonné à 10 000 lignes (N+1 lues, pas de COUNT) ; l'export est écrit par Rust dans un fichier choisi via une boîte de dialogue |
| Async | `job_id` + événements de statut et de durée, annulation, sessions concurrentes, file FIFO par session, timeout de 5 min par défaut, 5 derniers jobs terminés gardés en mémoire par session |
| Export | CSV, Parquet, Avro, Arrow |
| UI | nouveau panneau « SQL » ancrable ou flottant, un onglet par session, CodeMirror 6, `DataGrid` existant |
| Historique | tables DuckDB locales « authored » + requêtes nommées |
| Redémarrage | onglets et texte restaurés, connexions neuves, bandeau « état de session réinitialisé » |
| Protection du Pi | `memory_limit` sous `MemoryMax`, plafond de connexions Quack, timeout → `quack_cancel`, bascule serveur/local |
| Agent | rien dans ce lot ; la logique vit dans `adsb-data-engine` pour être réutilisée |
| Ordre | **Phase 0 = migration DuckDB 2.0.1, branche et PR séparées**, avant le workbook |

### Faits vérifiés

- **Code.** `StorageHandle` (`adsb-data-engine/src/storage.rs:113`) ne détient qu'**une seule** connexion, derrière un `std::sync::Mutex` partagé avec `insert_batch`. La crate duckdb expose `try_clone()`, `interrupt_handle()` et `stream_arrow`. Le type d'instruction préparée n'est pas public. `write_arrow_ipc` (storage.rs:82) produit une `tauri::ipc::Response`. Les tables « authored » restent locales même en mode remote.
- **DuckDB 2.0 / 2.0.1.** Version LTS sortie le 21 oct. 2026 ; duckdb-rs `1.20001.0` embarque la 2.0.1.
  - Le *RemotePushdownOptimizer* (duckdb-quack PR #161, issue #154 « fixed in 2.0 ») pousse vers le serveur **toute** requête qui ne référence que le catalogue distant, JOIN compris.
  - Toujours ouvert (#259) : une requête qui mélange catalogue local et distant, ou qui désactive le pushdown, retombe sur « Multiple streaming scans ».
  - Disponibles : `quack_cancel(catalog, connection_id)` et `quack_connection_id(catalog)`.
  - Un `ATTACH` garde un état côté serveur entre les appels.
  - Réglages serveur : `quack_server_max_connections` et `quack_server_stream_buffer_bytes`.

## Branches et ordre de fusion

C'est l'utilisateur qui fusionne et qui pousse. Claude se contente de commiter.

0. **Avant la fusion** : recopier ce plan, qui contient maintenant cette section et le nouveau nom de branche, dans `rust/adsb-pulsar-client-desktop/docs/plans/2026-12-05-sql-workbook.md`, puis le commiter sur `feature/duckdb_sql_workbook`.
1. **`feature/duckdb_sql_workbook` → `main`.** La branche ne contient qu'un commit, ce plan (`5e74e24`), et elle est à jour avec `main`. Cette fusion, uniquement documentaire et sans risque, met le plan sur `main` : la phase 0 pourra s'y référer.
2. **`feature/duckdb_v2_migration`**, créée depuis le `main` à jour, reçoit la phase 0. Elle passe par sa propre PR et doit être fusionnée avant toute la suite.
3. **Workbook (phases 1 à 4)** : la branche est recréée depuis `main` après la fusion de la phase 0. Après un *squash merge*, l'ancienne `feature/duckdb_sql_workbook` paraîtrait non fusionnée ; on la supprime et on la recrée.

Nettoyage possible : `feature/duckdb_quack` (locale et distante) a déjà été fusionnée par squash dans la PR #18 (`553834d`). Elle peut être supprimée.

## Phase 0 — Migration DuckDB 2.0.1 (branche `feature/duckdb_v2_migration`, PR séparée)

1. **Montée de version.** `duckdb = "=1.20001.0"`, et `arrow` aligné sur la version majeure dont dépend duckdb (voir `adsb-data-engine/Cargo.toml`). Le commentaire du pin est mis à jour.
2. **Remise au vert.** `cargo test --workspace`, clippy et fmt doivent passer. Points à surveiller :
   - les régressions du nouveau parseur PEG dans le SQL figé ;
   - l'ouverture des fichiers `.db` existants (format de stockage) ;
   - `share.rs` (`quack_serve`, ATTACH) et `receivers.rs` (`quack_query_by_name`).
3. **Compatibilité des données actuelles. Point bloquant : on ne fusionne pas sans un résultat vert.**
   - **Sauvegarde d'abord.** Faire un `CHECKPOINT` avec le binaire 1.5.5, pour qu'il ne reste aucun WAL à rejouer par la 2.0. Copier ensuite `adsb_history.db` et `adsb_local.db` de chaque stack desktop (`<app-data>/<stack>/`), ainsi que le fichier du recorder sur le Pi. On travaille **uniquement sur des copies**.
   - **Lecture.** Ouvrir chaque copie avec 2.0.1 et comparer avec les chiffres relevés en 1.5.5 : nombre de lignes par table (`OBSERVED_TABLES` + tables authored) et agrégats témoins (min/max de `timestamp_ms`, nombre de `hex_ident` distincts, somme d'un contrôle).
   - **Requêtes existantes.** Exécuter sur ces copies les fonctions du moteur : `get_stats`, `query_bbox`, `get_trajectory`, `get_rate_stats`, flights, receivers (périodes SCD2), scénarios (`waypoints_json` restitué à l'identique).
   - **Écriture et retour arrière.** Vérifier si la 2.0.1 réécrit le fichier dans un format de stockage que la 1.5.5 ne relit plus (`duckdb_databases()` ou `PRAGMA storage_info` avant et après un `insert_batch` + `CHECKPOINT`, puis tentative de réouverture en 1.5.5). Si la migration est sans retour, le documenter et faire de la sauvegarde une étape explicite du déploiement, desktop et Pi. Évaluer si `storage_compatibility_version` permet de garder un format relisible pendant la transition.
   - **Fonctions de fichiers.** `import_database` / `preview` sur un `.db` produit en 1.5.5 (les utilisateurs importent d'anciens fichiers), et `export_database` relu par 2.0.1.
   - **Chemins non-Rust.** Le webapp, spark et les notebooks qui lisent ces fichiers ou s'attachent en Quack avec leur propre version de DuckDB. Lister lesquels deviennent incompatibles.
   - **Livrable.** Un test d'intégration avec une fixture `.db` générée en 1.5.5 et versionnée (petite), plus un compte rendu dans la PR : tables, comptes, verdict de retour arrière.
4. **Compatibilité client/serveur.** Le desktop 2.0.1 doit s'attacher à un `adsb-data-server` 2.0.1. Le recorder et le desktop se migrent ensemble. On reconstruit avec `make server-arm64` (`SERVER_JOBS=2`).
5. **Spike : tests d'intégration** sur un Quack en processus (modèle des tests share existants). Ils deviennent des tests de non-régression :
   - JOIN `positions × flights` sur un catalogue attaché : réussit, et `EXPLAIN` montre un seul nœud *Quack Query By Name* ;
   - un catalogue `USE edge` donne le pushdown pour les noms non qualifiés ;
   - les vues locales `positions → edge.positions` : le pushdown traverse-t-il une vue ? (impact sur le mode remote actuel) ;
   - une requête mixte locale/distante produit l'erreur attendue ;
   - `SET disabled_optimizers='remote_pushdown'` force l'exécution locale ;
   - `quack_connection_id` + `quack_cancel` arrêtent une requête serveur longue ;
   - une table TEMP persiste entre deux requêtes sur le même ATTACH ;
   - `json_serialize_sql` se comporte comme avant (SELECT seulement) ;
   - `COPY (requête distante) TO fichier` fonctionne ou non.
6. **Documentation.** Mettre à jour le CLAUDE.md du desktop (la note « Quack can't join two remote tables », désormais caduque pour les requêtes 100 % distantes) et DESIGN.md. Cette PR peut aussi simplifier d'éventuels contournements de type « copier chaque tranche en local ».

Les résultats du spike ajustent les points marqués *[spike]* ci-dessous.

## Phase 1 — Moteur : `adsb-data-engine/src/workbook/`

### 1.1 `guard.rs` — `validate(conn, sql) -> Result<Validated, GuardError>`
- Une seule instruction par job. Le front envoie la sélection ou l'instruction sous le curseur.
- **Préfixes reconnus** par un petit lexer qui ignore commentaires et chaînes :
  - `EXPLAIN [ANALYZE]`, `DESCRIBE`, `SHOW`, `SUMMARIZE` ;
  - `CREATE [OR REPLACE] TEMP|TEMPORARY TABLE|VIEW <ident> AS`, avec un nom non qualifié.
- Le SELECT interne passe par `SELECT json_serialize_sql(?)`. Un retour `error` signifie que ce n'est pas un SELECT : la requête est refusée avec le message de DuckDB.
- On parcourt ensuite l'AST JSON pour appliquer la **liste noire** : `quack_*`, `query`, `query_table`, `write_*`, et les fonctions de réglage global.
- `PRAGMA` passe par une liste blanche en lecture seule, réécrite en `pragma_*`.
- **Tests table-driven** : acceptés / refusés, dont `quack_query_by_name('edge','DELETE …')`, `DELETE`, `ATTACH`, `COPY`, `INSTALL`, `SET GLOBAL`, plusieurs instructions, `CREATE TABLE` non TEMP, et un mot-clé caché dans un commentaire ou une chaîne.

### 1.2 Exécuteurs — trait `SessionExecutor`
- **`LocalExecutor` (embedded).**
  - `StorageHandle::clone_connection_sync()` est nouveau : il prend le verrou brièvement puis appelle `try_clone()`.
  - Mémoire partagée avec l'ingestion, acceptée : la protection repose sur le timeout, Stop et le plafond de 4 sessions.
- **`RemoteExecutor` (remote).**
  - Chaque session a **sa propre instance DuckDB en mémoire**, isolée du `StorageHandle` principal, avec son propre `memory_limit` côté desktop.
  - Elle exécute `ATTACH '<uri>' AS edge (TYPE quack, TOKEN …)` puis `USE edge`. Les noms non qualifiés désignent alors les tables distantes, et le pushdown s'applique *[spike]*.
  - Une connexion Quack par session donne un `quack_connection_id` propre à la session, ce qui permet d'annuler finement.
  - Les TEMP vivent dans le catalogue temporaire local. Les mélanger avec des tables distantes donne l'erreur « mixed » : on affiche un message clair qui propose de matérialiser en local d'abord.
  - **Bascule par requête** `execution: Server | Local` : `Local` applique `SET disabled_optimizers='remote_pushdown'` le temps du job *[spike]*.
  - **Aperçu** : la requête validée est réécrite en `SELECT * FROM (<q>) LIMIT N+1` pour les SELECT et WITH. La limite part ainsi au serveur, le Pi n'envoie que N+1 lignes et ne garde pas 256 Mo en buffer.
- Chaque session a **un thread OS dédié**. Il consomme un `mpsc` de jobs, ce qui donne une file FIFO, et chronomètre avec `Instant` (`queue_ms`, `exec_ms`).
- **Annulation et timeout.**
  - En local, `interrupt()`.
  - En remote, `interrupt()` + `quack_cancel('edge', quack_connection_id('edge'))`, appelés depuis une connexion de contrôle de la même instance.
  - Un watchdog déclenche la même séquence au timeout ; l'état final est alors `TimedOut`.
  - Un job encore en file et annulé est simplement sauté.

### 1.3 `manager.rs` — `WorkbookManager`
- **Sessions** : 4 au maximum (`TooManySessions` au-delà).
- **Jobs** : `JobRecord { job_id, session_id, kind: Query|Export{format,path}, execution, sql, state: Queued|Running|Succeeded|Failed|Cancelled|TimedOut, submitted_at, started_at, finished_at, queue_ms, exec_ms, row_count, truncated, columns:[{name,type}], error, arrow_ipc }`.
- **Rétention** : les 5 derniers jobs terminés par session.
- **Événements** : `on_event: Arc<dyn Fn(JobEvent)+Send+Sync>`, découplé de Tauri, pour une réutilisation par l'agent.
- **`shutdown()`** interrompt et annule tout, ferme les threads, détache et drop les connexions.
- Un état terminal écrit une ligne d'historique via le `StorageHandle` principal (table locale).

### 1.4 Export
Un export est un job comme un autre : mis en file, chronométré, annulable, et validé par la même garde.

| Format | Embedded | Remote |
|---|---|---|
| CSV, Parquet | `COPY (<sql>) TO '<chemin échappé>' (FORMAT …)` | idem si le spike le valide ; sinon `stream_arrow` → writers Rust (`arrow` feature `csv`, crate `parquet` alignée) |
| Arrow | `stream_arrow` → `arrow::ipc::writer::FileWriter` | idem |
| Avro | `COPY … (FORMAT avro)` si DuckDB 2.0.1 sait l'écrire, sinon crate `arrow-avro` alignée | idem |

En remote, `stream_arrow` reste poussé vers le serveur : seul le résultat transite.

### 1.5 Schéma et types
- Nouvelles tables dans `SCHEMA_AUTHORED_SQL` (storage.rs:433) :
  - `sql_query_history(id, session_title, sql, kind, execution, state, submitted_at, queue_ms, exec_ms, row_count, truncated, error)` ;
  - `sql_saved_queries(id, name, sql, created_at, updated_at)`.
- `workbook_schema(session)` interroge `duckdb_columns()` sur la session et alimente l'autocomplétion. En remote, cela passe par `edge`.
- Types et réexports dans `types.rs` / `lib.rs`, sur le modèle de rate_stats (commit 286f89a).

## Phase 2 — Protection du serveur (`adsb-data-server`)

- Nouveaux réglages `[share]` dans **le template** `adsb-stack-template.toml` *et* dans `render-config.py` / `config.rs` :
  - `memory_limit` : par défaut sous le `MemoryMax=512M` du service, par exemple `384MB`. DuckDB échoue alors proprement au lieu d'être tué par l'OOM killer ;
  - `max_connections` → `quack_server_max_connections`, petit par défaut (par exemple 8) ;
  - `stream_buffer_bytes` → `quack_server_stream_buffer_bytes`, réduit.
- Appliqués à l'ouverture de l'instance du daemon (`SET GLOBAL …`) avant `quack_serve`.
- Tests sur la couche de configuration (`config.rs`), et vérification que les réglages sont bien actifs (`current_setting`).

## Phase 3 — Tauri : `src-tauri/src/`

- `state.rs` : `AppState.workbook: Arc<tokio::Mutex<Option<WorkbookManager>>>`, créé à l'ouverture de la première session. Il choisit `LocalExecutor` ou `RemoteExecutor` selon `StorageMode`, et réutilise `RemoteConfig` (URI, token, `disable_ssl`).
- Commandes (`commands.rs`, enregistrées dans `lib.rs`) :
  - sessions : `sql_open_session(title)`, `sql_close_session`, `sql_list_sessions` ;
  - jobs : `sql_submit(session_id, sql, execution?, max_rows?, timeout_ms?) -> JobInfo`, `sql_cancel`, `sql_job`, `sql_job_result_arrow -> Response` ;
  - export : `sql_export(session_id, sql, format, path, execution?)` ;
  - schéma et historique : `sql_schema`, `sql_history`, `sql_history_delete`, `sql_saved_list/upsert/delete`.
- Événements : `adsb:sql-job` (`JobEvent`) et `adsb:sql-sessions-reset`.
- **Démontage obligatoire** : `release_storage`, `swap_database` et `set_storage_mode` (commands.rs:953/1024/1431) appellent `workbook.shutdown()` *avant* de fermer la base, car les connexions clonées tiennent le fichier.
- `"Storage not available"` est réutilisé. Aucune nouvelle capability : c'est Rust qui écrit les fichiers, et `save()` existe déjà.

## Phase 4 — Frontend : `adsb-pulsar-client-desktop/src/`

- **Dépendances** : `@codemirror/{state,view,commands,lang-sql,autocomplete}` avec un petit wrapper maison. Pas de prettier.
- **lib** :
  - `lib/types.ts` : miroirs des types Rust ;
  - `lib/commands.ts` : wrappers fins ;
  - `lib/arrow-utils.ts` : `arrowToDynamicTable(buf) -> {columns:{name,type}[], rows}`.
- **Hooks** :
  - `useSqlSessions` : onglets `{id,title,text,execution}` dans `useLocalStorage('adsb-sql-tabs')`, réouverture au montage, bandeau de réinitialisation ;
  - `useSqlJobs` : écoute `adsb:sql-job` en lisant les handlers via une ref (piège stale closure), chrono live côté client, récupération de l'Arrow à la fin du job ;
  - `useSqlHistory`.
- **`components/sql-workbook/`** :
  - `SqlEditor` : Cmd/Ctrl+Enter exécute la sélection ou l'instruction courante ; complétion à partir du schéma ;
  - `SqlJobBar` : statut, attente, chrono, lignes, badge « tronqué », Stop, menu Export, et en remote seulement la bascule **Serveur / Local** ;
  - `SqlResultGrid` : `DataGrid` avec colonnes dynamiques, sur le modèle de `db-history/flightColumns.tsx` ;
  - `SqlHistoryList` ;
  - `SqlWorkbookContent` : onglets et jobs récents.
- **`app/page.tsx`** : clés `adsb-sql-*`, bouton dans l'en-tête, rendu ancré et rendu flottant.

**Refactor à approuver.** `DBHistoryPanel` code le titre en dur (:153, :270). Je propose d'ajouter une prop `title` et de réutiliser ce composant pour le panneau SQL, plutôt que d'en copier les 311 lignes. Le comportement de DB History ne change pas. Je signale sans le corriger un bug existant : le DB History flottant ne reçoit pas `onAddToAnalysis`.

## Ordre TDD (un cycle rouge → vert → refactor par commit, branche `feature/duckdb_sql_workbook` recréée depuis `main` une fois la phase 0 fusionnée)

1. Garde
2. `clone_connection_sync` + `LocalExecutor` (FIFO, troncature, schéma, durées)
3. `RemoteExecutor` sur un Quack en processus (pushdown d'un JOIN, `LIMIT` réécrit, bascule Local, erreur mixte)
4. Annulation et timeout, en local et en remote (`quack_cancel`)
5. Manager : maximum 4 sessions, éviction, `shutdown`, événements
6. Historique et requêtes nommées
7. Exports, relus avec `read_csv`, `read_parquet` ou les lecteurs Arrow et Avro
8. Réglages serveur (phase 2)
9. Commandes Tauri et démontage
10. Front : décodeur, wrappers, hooks, composants
11. Docs : `adsb-pulsar-client-desktop/docs/plans/2026-12-05-sql-workbook.md` écrit **avant** l'implémentation (règle de `rust/CLAUDE.md`), section DESIGN.md (garde, exécuteurs, pushdown, démontage, préparation A2UI, limite « token en écriture »), puis `graphify update .`

## Vérification

- **Rust** (`rust/`) : `cargo test --workspace && cargo clippy --workspace -- -D warnings && cargo fmt --all --check`.
- **Front** : `npm test && npm run lint`, puis `npx tsc --noEmit`, en comparant au nombre d'erreurs de référence (~55).
- **Bout en bout embedded** (`make up-desktop`) :
  - TEMP dans un onglet, invisible dans l'autre ;
  - requête lente + Stop, la suivante attend en file, le chrono avance ;
  - `SELECT * FROM positions` → badge « tronqué » ;
  - export Parquet relu avec `duckdb` ;
  - `DELETE` et `quack_query_by_name(...)` refusés ;
  - `make verify` et la métrique `persist` restent stables pendant une requête lourde.
- **Bout en bout remote** (topologie 3 de QUICKSTART, daemon 2.0.1) :
  - JOIN `positions × flights` réussi, `EXPLAIN` montrant le pushdown ;
  - Stop sur une requête lourde : `quack_active_connections()` côté serveur montre qu'elle s'est arrêtée ;
  - une requête dépassant `memory_limit` échoue proprement et le recorder continue d'enregistrer (`make verify`) ;
  - la bascule Local fonctionne sur une requête qui n'interroge qu'une table.
