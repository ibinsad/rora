# Roadmap v0.9.4 — candidati (solo documentazione)

Nessuna implementazione qui: ogni voce richiede prova minima e decisione go/no-go prima dell'investimento. Stato v0.9.3: P0 complete, P1 realize #21/#40/#47/#49, differite le cinque P1 sotto.

## P1 differite da v0.9.3

| ID | Problema | Prova richiesta prima | Soglia / go-no-go | Rischio |
|---|---|---|---|---|
| #2 Circuit breaker per job/sessione | Errore ripetuto per sessione blocca tutto il target invece della sola sessione. | Identità stabile di sessione e prova di loop distinti dai retry leciti. | Go solo se loop osservati ≥3 su finestra definita senza falsi positivi da retry. | Falso open blocca traffico legittimo. |
| #18 Context Cliff Guard | Overflow contesto non rilevato prima del dispatch; risposte degradate silenziose. | Evidenza di overflow misurata e stime validate per famiglia di modelli. | Go se stima entro ±10% sul overflow reale osservato. | Stima errata causa rifiuti ingiustificati o overflow non catturato. |
| #31 Webhook anomalie | Nessuna notifica esterna su errori ripetuti; rilevamento solo polling. | Politica egress esplicita, controllo rumore, dati minimizzati. | Go se rumore ≤1 notifica per finestra e payload senza segreti. | Egress indesiderato o leak nel webhook. |
| #32 Scoped API keys per agente | Chiave unica condivisa; niente revoca granulare né attribuzione per agente. | Ciclo di vita, revoca e modello di autorizzazione dedicato (non confondere con scope ledger). | Go se revoca verificata in <60 s e attribuzione corretta nei trace. | Chiave compromessa irrevocabile o attribuzione errata. |
| #35 Pacing RPM/TPM | Burst oltre limiti provider causano 429 a raffica. | Misure di burst, limiti affidabili e confronto con cooldown esistente. | Go se pacing elimina 429 burst senza aumentare p95 oltre soglia concordata. | Throttling inutile se limiti sovrastimati. |

## Fast Failover Deterministico (candidato v0.9.4)

Timeout a 3 stadi `connect`/`ttfb`/`pre_ttft` proporzionale alla dimensione dell'input; breaker selettivo distinguendo errori certi (connection refused, 5xx) dal singolo timeout pre-TTFT; raccolta p50/p95/p99 reali per target e fascia prompt; modalità `shadow` osservativa prima del tuning, abilitata via config hot-reload. Prova minima: trace con stadi misurati su ≥50 richieste per target/fascia. Go se shadow mostra riduzione TTFT p95 senza nuovi errori. Rischio: timeout troppo stretti su prompt grandi.

## P2 candidati

| ID | Problema | Evidenza minima da richiedere |
|---|---|---|
| #3 Tool-call/JSON sanitizer | Tool-call malformati upstream passano al client. | Errori ripetibili; dimostrare assenza di modifiche semantiche degli argomenti. |
| #6 Escalation dichiarativa | Nessun canale per chiedere capacità mancante dichiarata. | Casi non risolti dai profili e prova di non ampliamento privacy/costi. |
| #12 Batching model-aware | Batch VRAM ignorano affinità modello; thrashing. | Tracce di thrashing VRAM e miglioramento senza starvation. |
| #13 Prefix-aware routing | Cache upstream non sfruttata tra richieste simili. | Cache upstream osservabile e beneficio netto isolato per scope. |
| #17 Schema validation/repair | Violazioni schema non rilevate né riparoable. | Violazioni misurate; distinguere validazione da riscrittura o retry. |
| #23 Quality quarantine | Risposte degrade non isolate automaticamente. | Failure oggettivi, falsi positivi e recupero riproducibile. |
| #29 Singleflight | Richieste duplicate simultanee sprecano inferenze. | Duplicati simultanei misurati; cancellazione e isolamento verificabili. |
| #33 Tool firewall | Tool non autorizzati eseguibili se il profilo li elenca. | Policy richieste non coperte dai controlli esistenti e confine di enforcement reale. |
| #37 Report costo/offload | Nessun report costo/offload per profilo. | Fonti attendibili e distinzione tra unità di ammissione e fatturazione. |
| #38 Audit privacy | Log non auditabile per minimizzazione. | Threat model, integrità, minimizzazione e limiti probatori del log. |
| #39 Soft-cap downgrade | Saturazione budget senza degrade controllato. | Saturazione budget reale e consenso alla riduzione di capacità. |
| #44 Prewarming | Cold start del modello visibile all'utente. | Cold start misurato e impatto su VRAM e utenti concorrenti. |
| #46 Replay/shadow | Nessuna replay fixtures per regressioni. | Fixture sanificate, nessun side effect, valore rispetto alla suite. |
| #48 Pool chiavi | Chiave singola per provider cloud. | Necessità operativa legittima, limiti del provider e isolamento credenziali. |
| #50 Service generator/snapshot SQLite | Ripristino service manuale e snapshot non verificato. | Incidenti di ripristino e prova restore coerente WAL su copia. |