# ADR-037 — FE-driven incremental sync trigger

- **Estado**: Aceptado
- **Fecha**: 2026-06-05
- **Decisores**: Owner VAIRIX + Claude Code
- **Relacionado con**: ADR-002 (sync strategy), ADR-004 (ETL
  orchestration), ADR-028 (sync:full + backfill orchestrators)

---

## Contexto

ADR-004 §"Runtime híbrido" definió que el **sync incremental** corre
en **Supabase Edge Functions** disparadas por **cron** (cada 15 min
en horario laboral). Hoy, junio 2026:

- `supabase/functions/` está vacío. La función nunca se desplegó.
- El cron jamás se programó. Lo único que corre el incremental es
  el CLI `pnpm sync:incremental <entity>` ejecutado a mano.
- El owner pidió "saber cuándo fue la última sync con TT y poder
  dispararla desde la UI, sin correr un job", explícitamente
  descartando el camino cron-Edge-Function por costo operativo.

El estado por entidad (`sync_state.last_synced_at`,
`last_run_status`, `last_run_started`) ya existe y es la única
fuente de verdad de frescura. Falta sólo la superficie HTTP que lo
exponga y un mecanismo para disparar el sync sin pasarse del
timeout serverless de Vercel.

Constraint duro: en Vercel, una API route tiene ≤ 60 s (Hobby) o
≤ 300 s (Pro) por invocación. Un sync incremental "full" de toda la
cadena canónica (stages → users → jobs → custom-fields → candidates
→ applications → notes → evaluations → files) puede pasarse de ese
techo si el delta acumulado es grande, especialmente en
`candidates` y `files`.

---

## Decisión

Adoptar un patrón **FE-driven, single-entity por request**:

1. **`GET /api/sync/state`** (admin-only): devuelve la fila de
   `sync_state` por entidad en orden canónico, más
   `lastSyncedAtFloor = min(last_synced_at)` como señal de frescura
   global. RLS bloquea `sync_state` para no-admin, así que el chip
   sólo se muestra a admin.

2. **`POST /api/sync/trigger`** (admin-only): body `{ entity }` con
   `entity ∈ CANONICAL_ENTITY_ORDER`. Cada request corre
   `runIncremental` para **una sola entidad** y retorna
   `{ entity, recordsSynced, runStartedAt, rowErrors }`. Lock busy
   ⇒ 409 `{ error: 'lock_busy', lastRunStartedAt }`. Fatal ⇒ 500.

3. **FE (`SyncStatus` en `header.tsx`)**: el botón "Sincronizar"
   itera `CANONICAL_ENTITY_ORDER` y dispara un POST por entidad en
   serie, refrescando estado entre llamadas. Mientras un run está
   activo (botón presionado o cualquier `last_run_status='running'`),
   el componente polea `/api/sync/state` cada 5 s para mantener el
   chip vivo.

4. **Sin webhooks, sin cron, sin Edge Functions**. El disparador es
   exclusivamente humano hasta que la operación lo requiera.

### Por qué single-entity por request, no "sync all" server-side

Cabe distinguir dos diseños de "sync all":

- **A — server-side iteration**: una sola API route itera todas las
  entidades dentro del mismo handler. Riesgo: timeout cuando una
  entidad pesada (candidates, files) consume la mayor parte del
  budget y la cadena queda parcialmente sincronizada sin que el FE
  pueda recuperar grácilmente.
- **B — FE-driven iteration** (elegida): cada entidad es un request
  acotado. Si una entidad supera el timeout, el lock + cursor por
  entidad (ADR-027) hacen que el próximo click retome desde donde
  quedó. El FE puede mostrar progreso entidad por entidad.

B trae más round-trips (hoy 9), pero cada uno cabe holgado y el
estado parcial es siempre consistente.

### Por qué admin-only

`sync_state` tiene RLS admin-only (`20260417205211_rls_sync_state.sql`,
ADR-003 §5). Recruiters ya no tienen visibilidad del estado de
ingesta — el chip sólo se monta cuando `role='admin'` en
`header.tsx`, y el endpoint también enforza 403 como segunda
barrera.

### Service-role en el handler

`POST /api/sync/trigger` arma un cliente de Supabase con
`SUPABASE_SECRET_KEY` para correr los upserts del sync (los syncers
escriben en tablas con RLS estricta). Es el mismo patrón que el CLI
`pnpm sync:incremental`. Justificado bajo CLAUDE.md §Auth y RLS:
"Cliente Supabase con service role key SOLO en ETL y worker de
embeddings"; esta route es trigger de ETL.

La autenticación del caller usa el cliente RLS-scoped
(`createClient` de `@/lib/supabase/server`) — admin gate aplicado
**antes** de instanciar el cliente service-role.

---

## Alternativas consideradas

### A) Cron + Supabase Edge Function (ADR-004 §"Runtime híbrido")

- **Pros**: hands-off, latencia ≤ 15 min, no requiere FE.
- **Contras**: porteo Node→Deno del módulo `src/lib/sync/*`, cuya
  superficie cambia seguido (ADR-027, ADR-028); requiere disciplina
  para mantener paridad; el owner explícitamente pidió "sin job".
- **Postergada**. Reevaluar si el sync manual se vuelve carga
  operativa diaria o si aparece un SLA de frescura < 1 h.

### B) Server-side iteration en una sola API route

- **Pros**: una sola llamada del FE.
- **Contras**: riesgo concreto de timeout en `candidates` o `files`
  con delta grande; estado parcial difícil de comunicar.
- **Descartada**.

### C) Vercel Cron Jobs

- **Pros**: nativo.
- **Contras**: máximo 60s por invocación en Hobby; misma trampa que
  (B). Plan Pro habilita 300 s pero hereda los mismos contras.
- **Descartada**.

---

## Consecuencias

### Positivas

- Cero infraestructura nueva: route handlers Next.js + un cliente
  componente. `runIncremental`, `acquireLock`, syncers se reusan
  verbatim del CLI.
- Estado de frescura visible al admin en todas las páginas, sin
  navegar a un admin panel.
- Reentrada segura: el lock + `last_cursor` por entidad protegen
  contra dobles clicks y permiten retomar tras timeout.

### Negativas

- El sync ya no es hands-off: depende de un humano apretando el
  botón. Si el admin no entra en días, los datos quedan stale.
- Cada "sync all" hace N round-trips (N=9 hoy) en vez de uno. Costo
  irrelevante a este volumen.
- Sigue sin haber alerta proactiva por staleness. Mitigación: el
  chip lo muestra inline, y el plan de reevaluación lo cubre.

---

## Criterios de reevaluación

- Si el sync manual deja de cumplir el SLA implícito (por ejemplo,
  los recruiters reportan candidatos faltantes que existen hace
  > 1 día en Teamtailor) → retomar ADR-004 Opción A (cron + Edge).
- Si una entidad cualquiera **supera consistentemente** el timeout
  serverless (lo veremos por `runStartedAt` ≫ `last_run_finished`
  o por 504s en logs) → chunking server-side dentro de esa entidad,
  o migración a Edge Function sólo para esa entidad.
- Si llega un segundo admin operando en paralelo y el lock empieza
  a romper el flujo → ya hay protección via lock + stale timeout,
  no requiere cambio.
