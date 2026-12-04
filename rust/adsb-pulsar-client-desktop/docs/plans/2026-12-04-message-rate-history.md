# Débits de messages : courbe en direct + statistiques long terme (survol de la barre de statut)

## Contexte
La barre de statut du bas (`MetricsBar`) n'affiche que les débits **instantanés**
(`hits/s`, `msgs/s`, `pos/s`, `osky/s`). On ne voit ni la tendance ni la variabilité.
Au survol de ce groupe, un popover propose **deux modes, que l'utilisateur choisit explicitement** :

1. **Session (mémoire)**, le mode par défaut : une courbe à 1 point/s sur 1 min, 5 min, 15 min ou 1 h, avec hits/s et msgs/s sur l'axe gauche et pos/s et osky/s sur l'axe droit, chaque axe ayant son échelle.
2. **Historique DB**, sur 6 h, 24 h ou 7 j : des **statistiques** sur les débits par seconde calculées par DuckDB (moyenne, écart type, P50, P95, max), une bande P5–P95 dans le temps, et la **distribution** (histogramme) des débits.

## Ce que l'exploration a montré
- `src/components/MetricsBar.tsx` L82–108 : les spans de débits, avec un `title=` natif. Le composant est monté dans `src/app/page.tsx` L2355, à côté de `metrics = useMetrics()` (L735) et `openSky = useOpenSky()` (L222).
- `src/hooks/useMetrics.ts` : l'événement `adsb:metrics` arrive toutes les 1 s. `MetricsWithRates` porte `hits_per_sec`, `pos_per_sec` et `throughput_msg_per_sec`. `elapsed_secs` repart à zéro quand le feed redémarre.
- `src/hooks/useWindowedRate.ts` : c'est le modèle compatible React Compiler (on calcule pendant le rendu et on persiste dans un effet).
- Recharts 3 est déjà utilisé. Modèles à suivre : `OpenSkyCreditsChart.tsx` (graphique compact), `src/lib/chart-style.ts` (`GRID_STROKE`, `frostedTooltipStyle`, `softCursor`) et les BarCharts de `DBHistoryAnalytics.tsx`.
- Il n'y a aucune lib de popover. Ce sera une div `absolute bottom-full`.
- `get_time_distribution` (`storage.rs:1899`, `tool_service.rs:72`, `commands.rs:633`) ne renvoie que des **comptes** par tranche. Elle ne peut donner ni écart type ni percentiles, il faut donc **une nouvelle requête**, construite sur le même modèle sur les trois couches.
- `raw_messages` n'est rempli que lorsque **REC** est actif (`record_raw`, `bridge.rs:65`). Les hits ne sont jamais stockés, donc ils n'apparaissent qu'en mode Session.
- Le mode distant (Quack) expose des vues qui portent le nom des tables, donc le nouveau SQL fonctionne sans modification (mémoire *Quack remote mode*).

## Mise en œuvre (TDD : un test rouge avant chaque étape)

### A. Rust : `get_rate_stats` (adsb-data-engine → tool_service → commande Tauri)
1. **Types** (`adsb-data-engine/src/types.rs`) :
   - `RateStatsQuery { start_ms, end_ms, num_buckets, metric: RateMetric, histogram_bins }`, avec `RateMetric = RawMessages | Positions | OpenskyStates`.
   - `RateStats { resolution_s, summary: RateSummary, buckets: Vec<RateStatsBucket>, histogram: Vec<HistogramBin> }`.
   - `RateSummary { mean, stddev, p05, p50, p95, max, active_seconds, offline_seconds }` et `RateStatsBucket { bucket_ms, mean, stddev, p05, p50, p95, max }`, le tout en f64 et en messages/s.
2. **SQL** (`storage.rs`, `get_rate_stats_sync`), en une requête à CTE :
   - comptes par **unité de résolution** (`timestamp_ms // 1000`) ;
   - **complétés à zéro** avec `generate_series` sur la plage, sinon les secondes muettes disparaissent et gonflent la moyenne et les percentiles ;
   - **exclusion des coupures** : une suite de zéros d'au moins 60 s est considérée comme le récepteur ou le feed hors ligne. On repère ces suites par îlots avec des fonctions fenêtre, on les exclut des statistiques et on les compte dans `offline_seconds` ;
   - agrégats `avg`, `stddev_samp`, `quantile_cont(x, [0.05, 0.5, 0.95])` et `max`, par tranche et sur toute la plage ;
   - histogramme : `histogram_bins` (24 par défaut) classes de largeur égale entre 0 et le P99, la dernière classe recevant tout ce qui dépasse.
   - **Résolution** : 1 s pour `raw_messages` et `positions`, 60 s pour `opensky_states`. Les polls OpenSky ne tombent que toutes les 20 à 60 s, donc un débit par seconde n'aurait pas de sens ; la valeur est quand même ramenée en /s. La résolution est renvoyée dans `resolution_s` pour que l'UI l'affiche.
3. `async fn get_rate_stats`, avec `spawn_blocking` comme `get_time_distribution` (`storage.rs:3770`).
4. `adsb-data-server/src/tool_service.rs` : `get_rate_stats`, calqué sur la L72.
5. `src-tauri/src/commands.rs` : la commande `get_rate_stats`, à enregistrer dans `lib.rs` (`invoke_handler`, près de la L203).
6. **Tests Rust** (à côté de `test_time_distribution_*`, `storage.rs:5656`) : remplissage à zéro (1 message toutes les 2 s donne une moyenne de 0,5 et pas de 1), exclusion d'une coupure de 120 s, percentiles sur une distribution connue, bornes de l'histogramme, plage vide, résolution OpenSky.

### B. TS : logique pure, `src/lib/rate-history.ts`
- `RateSample = { t, hits, msgs, pos, osky: number | null }`.
- `appendSample(buf, s, capacity = 3600)` ajoute un échantillon. `isFeedRestart(prevElapsed, nextElapsed)` détecte un redémarrage : on insère alors un point `null` pour couper la ligne.
- `sliceWindow(buf, now, windowMs)` et `downsample(samples, maxPoints = 300)`.
- `toBandRows(stats)` produit `{ t, mean, p50, band: [p05, p95] }` pour une `Area` Recharts à plage. `formatRate(x)` met en forme les valeurs du tableau.
- Les types `RateStats*` vont dans `src/lib/types.ts`, et `getRateStats(query)` dans `src/lib/commands.ts`.

### C. Hooks
- `src/hooks/useRateHistory.ts(metrics, oskyRate)` ajoute un échantillon à chaque tick `adsb:metrics`, détecté par le changement d'`elapsed_secs`. Il est appelé dans `page.tsx`, donc l'historique se remplit même quand le popover est fermé.
- `src/hooks/useDbRateStats.ts(enabled, rangeMs)` lance **seulement** quand le mode `Historique DB` est choisi et que le popover est ouvert. Il fait trois `getRateStats` en parallèle (msgs, pos, osky) et rafraîchit toutes les 60 s. Il expose `loading`, `error` et « stockage indisponible ».

### D. UI
- `src/components/RateHistoryPopover.tsx` : il s'ouvre sur `onMouseEnter`/`onFocus` et se ferme après 200 ms sur `onMouseLeave`, pour laisser la souris entrer dans le popover. `Escape` le ferme. Il a `role="dialog"` et mesure environ 560×300.
- En tête du popover, un **contrôle segmenté explicite** `Session (mémoire)` | `Historique DB`, suivi des plages du mode actif. Le mode et les plages sont persistés avec `useLocalStorage("adsb-rate-history-source")` et `"adsb-rate-history-range-<source>"`. Le bouton DB est désactivé, avec un `title` explicatif, si le stockage est indisponible.
- `src/components/RateHistoryChart.tsx` (mode Session) : un `LineChart` à deux axes, `yAxisId="lines"` à gauche (hits en ambre, msgs en cyan) et `yAxisId="pos"` à droite (pos en vert, osky en violet `#a78bfa`). Il utilise `connectNulls={false}`, coupe les animations et a une légende cliquable.
- `src/components/RateStatsPanel.tsx` (mode DB) :
  - **un tableau récapitulatif** avec les séries en lignes (msgs, pos, osky) et les colonnes moyenne, σ, P50, P95, max et couverture (% de temps actif hors coupures) ;
  - **la bande dans le temps** pour la série choisie (onglets msgs, pos, osky) : une `Area` P5–P95 translucide, une ligne pour la moyenne et une ligne pointillée pour P50 ;
  - **la distribution** : un `BarChart` qui est l'histogramme des débits par seconde de la série choisie, avec des `ReferenceLine` pour la moyenne et P95 ;
  - un sous-titre explicite sur la source, du type « DuckDB · débits par seconde, zéros inclus, coupures ≥ 60 s exclues · osky à la minute · msgs = messages enregistrés (REC) ».
- `MetricsBar.tsx` regroupe les quatre spans dans `<RateHistoryPopover>`. Nouvelles props optionnelles `rateHistory?` et `oskyActive?` : sans elles, le comportement est inchangé.
- `page.tsx` câble `useRateHistory(metrics, openSky.service.status ? openSky.messageRate?.perSec ?? null : null)`.
- `docs/DESIGN.md` reçoit une section « Message rate history & statistics » qui documente le choix des zéros, le seuil de coupure et les résolutions.

## Tests TS
- `src/lib/__tests__/rate-history.test.ts` : capacité, coupure au redémarrage, fenêtre, sous-échantillonnage, `toBandRows`.
- `src/hooks/__tests__/useRateHistory.test.ts` avec `emitMockEvent("adsb:metrics", …)`. `useDbRateStats.test.ts` avec `mockInvokeResponse("get_rate_stats", …)` : aucun appel tant que le mode est désactivé, puis les cas d'erreur.
- `src/components/__tests__/RateStatsPanel.test.tsx` et `RateHistoryChart.test.tsx` : on reprend le mock Recharts d'`OpenSkyCreditsChart.test.tsx` (taille fixe, animations coupées). On vérifie les valeurs du tableau, les deux axes, les onglets de série et le sous-titre.
- `RateHistoryPopover.test.tsx` et `MetricsBar.test.tsx` : ouverture au survol, fermeture différée (fake timers), le popover reste ouvert quand la souris y entre, Escape le ferme, le mode Session ne fait **aucun** `invoke`, le clic sur `Historique DB` en fait un, et le bouton DB est désactivé sans stockage.

## Vérification
- `cd rust && cargo test --workspace && cargo clippy --workspace -- -D warnings && cargo fmt --all --check`
- `cd rust/adsb-pulsar-client-desktop && npm test && npm run lint && npx tsc --noEmit`
- Bout en bout :
  - `make up-desktop`, puis survoler les débits : la courbe Session doit se remplir.
  - Avec REC actif, passer en `Historique DB` sur 24 h : comparer la moyenne affichée avec un `SELECT count(*)/secondes` fait à la main sur `raw_messages`.
  - `make up-load` (environ 10 k lignes/s) : contrôler les échelles et que l'overlay perf (Ctrl+Alt+P) ne montre pas de chute de fps quand le popover est ouvert. Chronométrer la requête 7 j, qui peut aller jusqu'à 604 800 secondes générées par métrique ; si elle prend plus d'environ 1 s, passer à une résolution de 10 s au-delà de 24 h.
- `graphify update .`

## Branche / commits
Nouvelle branche `feature/message-rate-history`, un commit par cycle red-green (Rust d'abord, puis TS), sans trailer Co-Authored-By et sans push.
