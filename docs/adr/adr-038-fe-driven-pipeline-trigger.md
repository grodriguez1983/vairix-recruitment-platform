# ADR-038 — FE-driven post-sync processing pipeline trigger

- **Estado**: Aceptado
- **Fecha**: 2026-06-05
- **Decisores**: Owner VAIRIX + Claude Code
- **Relacionado con**: ADR-037 (FE-driven sync trigger), ADR-002 §"Detalles",
  ADR-006 (CV parsing), ADR-012 (extraction), ADR-005 (embeddings worker)

---

## Contexto

ADR-037 puso el sync de Teamtailor bajo un botón en el header (sin
cron, sin Edge Functions, single-entity por request). Inmediatamente
después emergió la pregunta inevitable: el sync trae un candidate y
su CV al bucket, pero el candidate queda en **"pending parse"** hasta
que un humano corra a mano `pnpm parse:cvs`. Lo mismo con
`pnpm extract:cvs` y los `embed:*`.

La cadena completa post-sync es:

1. `parse` — extrae texto de PDFs/DOCX del bucket `candidate-cvs` →
   `files.parsed_text`.
2. `extract` — pasa el texto por LLM → `candidate_extractions`,
   `candidate_experiences`, `experience_skills`.
3. `embed-cv` — embeddings del `parsed_text`.
4. `embed-profiles` — embeddings del perfil consolidado.
5. `embed-notes` — embeddings de notes.
6. `embed-evaluations` — embeddings de evaluations.

Todas son scripts CLI hoy. Owner pidió "hacer todo esto desde la web
como hicimos sync".

Constraints:

- Vercel timeout 60–300 s por request — los stages no rinden uniforme:
  parse es rápido (~100–500 ms/CV), extract usa LLM (~3–10 s/CV), embed
  está al medio (~1–2 s/row).
- Stages 2–6 **cuestan plata** (LLM + embeddings API). Sync era gratis
  (sólo cuota TT).
- No hay `sync_state`-equivalent para estos stages — cada uno lo deriva
  hoy de su tabla (parse: `files.parsed_text IS NULL`, etc.).

---

## Decisión

Adoptar el mismo patrón **FE-driven, single-batch por request** de
ADR-037, escalado a stages del pipeline:

1. **Tabla nueva `pipeline_state`** — un row por stage con la misma
   forma que `sync_state`: lock + `last_run_status` + `last_synced_at` +
   `records_processed` + `stale_timeout_minutes`. Vivienda separada
   para no contaminar la semántica de `sync_state` (sync_state =
   ingesta TT; pipeline_state = procesamiento post-sync). RLS admin-only
   por paridad con `sync_state` (ADR-003 §5).

2. **`POST /api/pipeline/run`** body `{ stage, batchSize? }` — admin-only.
   Adquiere el lock, corre **un solo batch** del stage, libera el lock,
   devuelve `{ stage, processed, errored, remaining }`. Single-batch
   garantiza que cada request cabe en el timeout serverless. La FE
   itera con POSTs sucesivos hasta `remaining=0`.

3. **`GET /api/pipeline/state`** — admin-only. Devuelve por stage:
   pending count (calculado on-the-fly por SQL contra la tabla
   destino), última corrida, costo estimado (`pending × costPerRecordUsd`),
   y un flag `implemented` que distingue stages con runner real vs
   stub.

4. **Página `/admin/pipeline`** — tabla con una fila por stage:
   `Stage | Pending | Cost est. | Last run | Progress | Action`.
   - Botón **Run** por stage: captura `pending_at_start`, itera POSTs,
     dibuja barra de progreso `processed / pending_at_start`.
   - Botón **Run all pending** arriba: itera stages implementados con
     `pending > 0` en orden canónico, drena cada uno antes de pasar al
     siguiente.
   - Stages no implementados se renderizan con badge "coming soon" y
     botón deshabilitado.

5. **Confirmación de costo** (`window.confirm`) antes de cualquier
   stage con `costPerRecordUsd > 0`. Para "Run all" sumamos los costos
   de los stages elegibles y pedimos una sola confirmación.

6. **Integración con el chip del header (ADR-037)**: al terminar el
   sync, refrescamos `/api/pipeline/state` y, si
   `totalPendingImplemented > 0`, renderizamos un badge link
   `N pending → /admin/pipeline` discreto al lado del botón Sync.
   Permite el handoff natural sync → procesamiento sin obligar a
   navegar.

### Por qué single-batch por request (no streaming)

- Stages como `extract` con batch=10 entran cómodos en 60 s; con
  batch=50 quedan al límite. Single-batch + iteración en FE deja el
  tamaño del batch como knob simple sin requerir SSE/WebSocket.
- Si una request supera el timeout, el lock + las queries de pending
  on-the-fly hacen reentrada trivial — el próximo POST simplemente
  re-pregunta cuántos quedan.

### Por qué barra de progreso local (no persistida)

- El denominador es `pending_at_start` capturado al click. Si el
  usuario refresca la página mientras un stage corre, la barra
  reinicia — pero el back-end no perdió nada (queda en `running` con
  el lock activo). Cubre el 95% del UX sin requerir persistir
  `current_processed` por stage.
- Una segunda iteración del UX podría leer un `processed_so_far`
  intermedio escrito por el runner cada batch; queda como follow-up.

### Por qué admin-only

- RLS de `pipeline_state` admin-only (paridad con `sync_state`,
  ADR-003 §5).
- Stages 2–6 disparan gasto real (LLM tokens). Confirmaciones
  individuales + role gate evitan el botón accidental.
- El chip y la página se montan condicionados a `role==='admin'` en
  `header.tsx`; el endpoint también enforza 403.

### Phased delivery (por qué sólo `parse` en este commit)

Hacer los 6 stages en una sola sesión expandía el cambio a ~800
líneas + 6 workers a wirear. Decidimos:

- **Esta sesión**: infra completa + `parse` end-to-end (incluido el
  layout final de la página con stages futuros marcados como
  "coming soon").
- **Siguientes**: agregar `runBatch` por stage en `run-stage.ts` +
  pending counter en `pending.ts` + flippear `implemented:true` en
  `stages.ts`. Cada uno es ~30 líneas + tests del query.

Esto mantiene la pieza compleja (lock, FE iteration, progress bar,
cost modal, header integration) construida y testeada de una vez,
mientras dejamos los wrappers de workers como cambios incrementales
de bajo riesgo.

---

## Alternativas consideradas

### A) Server-side iteration en una sola API route (run-all server-side)

- **Pros**: una sola llamada del FE para todo.
- **Contras**: hereda el problema de timeout que ADR-037 ya rechazó
  para sync — `extract` con 100 CVs son ~500 s y revienta cualquier
  plan de Vercel. Estado parcial difícil de comunicar.
- **Descartada** (mismo razonamiento que ADR-037 §"Alternativas B").

### B) Reusar `sync_state` para los stages

- **Pros**: no se agrega tabla.
- **Contras**: mezcla concerns ("entity de TT" vs "stage de pipeline")
  en una tabla, ensucia el dominio. La duplicación de `lock.ts` es
  ~100 líneas — costo aceptable.
- **Descartada**.

### C) Edge Function + cron (paridad con la opción que ADR-037 desestimó)

- **Pros**: hands-off, sync continuo del backlog.
- **Contras**: el owner no quiere correr jobs; además, los stages 2–6
  cuestan plata y prefieren ser disparados consciente. Cron automático
  podría burnear LLM budget de noche sin intención.
- **Descartada en Fase 1**. Reevaluar si surge un caso de uso de
  procesamiento continuo (ej. agente externo que llena el bucket fuera
  del sync).

### D) Persistir progreso por batch en `pipeline_state` para barras

robustas a refresh

- **Pros**: la barra sobrevive a recargas de página.
- **Contras**: requiere escrituras mid-run que complican el lock
  release (status='running' con `records_processed` parcial); 5 % del
  UX por bastante más código.
- **Postergada** — el FE-local denominator alcanza para el 95 % de
  los casos. Se puede agregar sin breaking change.

---

## Consecuencias

### Positivas

- El admin puede llevar un candidate de "pending parse" a fully
  processed sin abrir terminal.
- El handoff sync → pipeline está conectado vía el badge del header
  — el flujo natural post-sync es visible sin navegar.
- Same shape que sync (ADR-037): admin sabe operar uno = sabe operar
  el otro.
- Cero infraestructura nueva (sin Edge Functions, sin cron, sin queue).

### Negativas

- Phase 1 sólo entrega `parse`. Stages 2–6 quedan visibles pero
  greyed-out hasta su próximo commit — UX informativa pero no
  procesable todavía.
- Barra de progreso no sobrevive refresh (mitigable, ver Alternativa D).
- Confirmaciones de costo via `window.confirm` son toscas — funcionan
  pero un modal Tailwind sería más prolijo. Postergado.
- Sin alertas proactivas si el backlog crece sin que el admin entre.
  Mitigación: el badge del header al menos lo muestra en cuanto el
  admin sí entra.

---

## Criterios de reevaluación

- Si los stages 2–6 quedan pending por > 2 días seguidos: o un
  recordatorio proactivo (email, Slack), o el cron de Alternativa C.
- Si extract/embed empiezan a saturar el timeout incluso con
  `batchSize=10`: chunking server-side dentro del worker o migración
  a Edge Function sólo para ese stage.
- Si emerge un costo recurrente significativo (LLM budget): rate-cap
  por stage o agendar las corridas con confirmación de presupuesto
  mensual.
