---
description: Coding- und Validierungsregeln für die pure-TypeScript Sim von distantOrders (server-only, 60 Hz fixed tick). Auto-load beim Bearbeiten von src/**. Implementierungs-Subagenten lesen diese Datei vor dem Code.
paths:
  - "src/**"
  - "server/**"
  - "*.ts"
---

# TypeScript-Sim — Coding & Validation

Regeln für die Implementierung der Simulation. Verbindlich für `story-implementation` und
`acceptance-check`. Grundlage: ADR-015 (Sim-Kern, KB-Artikel DIS-A-47) und der Tech-Stack-ADR.

## Tech-Stack

- **UI:** Vue · **Rendering:** Pixi.js · **Multiplayer/Rooms:** Colyseus
- **Simulation:** pure TypeScript, **server-only**, **60 Hz fixed tick**.
- Die Sim hat **keine** Browser-/DOM-/Pixi-Abhängigkeiten — sie läuft headless auf dem Server und
  ist isoliert testbar.

## Kernregeln (aus ADR-015)

- **Weltzustand:** schlichte, serialisierbare Entity-Records in `Map<EntityId, Entity>`
  (Integer-IDs). Kein ECS-Framework. Beispiel: `station_7 = { hp: 1000, lager: {...}, pos: {x,y} }`.
- **Systeme** sind möglichst pure Funktionen `(state, dt) => state` bzw. mutieren den State
  kontrolliert in fester Pipeline-Reihenfolge.
- **Integer-Tick = kanonische Uhr.** Alle Dauern in Ticks, nicht in Sekunden. 60 Ticks = 1 s.
- **Sim-State ≠ Netz-State.** Interner Sim-State wird über eine Projektionskette zum
  Colyseus-Schema (in MVP 1:1; Phase 2 fügt die Verzögerung in der Projektion ein). Sim-Records
  nicht direkt als Netzwerk-Schema verwenden.
- **Determinismus:** nur für Replay/Debug nötig (Seed + Befehlslog, server-only — keine
  Sync-Determinismus-Pflicht, Float erlaubt). **Niemals `Math.random()`** — ausschließlich den
  seeded PRNG des Matches (Seed aus Match-ID) verwenden.
- **Tick-Pipeline (8 Schritte):** 1 Befehle einspielen → 2 Einheiten/Orders → 3 Bewegung →
  4 Kampf → 5 Wirtschaft/Mining → 6 Nachrichtenqueue → 7 Sensoren/Reports [Phase 2] → 8 Siegcheck.

## Implementierungs-Regeln

1. Änderungen **strikt** auf die Acceptance Criteria des Tickets begrenzen.
2. Keinen unrelated Code aufräumen.
3. Laufzeitverhalten erhalten, außer das Ticket ändert es explizit.
4. Reflektierte/serialisierte Namen nicht umbenennen (Entity-Felder, Enum-Werte, Command-Typen,
   Resource-Keys), außer das Ticket verlangt es.
5. Bestehende Helfer/Module wiederverwenden statt parallele Pfade zu schaffen.

## Determinismus-Leitplanken (verbindlich)

Damit ein Match aus *Seed + Befehlslog* reproduzierbar bleibt (ADR-015 D) und Phase-2-Replay
nicht subtil desynct:

1. **PRNG als Daten, nie Closure.** Der Zufallszustand lebt als serialisierbares `RngState`
   (`{ seed, cursor }`) im `WorldState`, NICHT als `rng: () => number`. Zufall nur über
   `nextRandom(w.rng)`. Eine Funktion im State bricht Snapshot/Reconnect (ADR-014) und
   Replay-Resume.
2. **`Map` immer direkt iterieren.** `entities: Map<EntityId, Entity>` hat stabile
   Insertion-Order — darauf verlassen. **Nie** über Objekt-Key-Order oder `Set`-Reihenfolge
   iterieren, wenn das Ergebnis die Sim beeinflusst.
3. **Kein `sort` ohne totalen Tie-Break.** Jede Sortierung/Auswahl (z.B. „nächstes Ziel")
   braucht einen deterministischen End-Tie-Break — bevorzugt die `EntityId` (kleinste gewinnt),
   nicht die zufällige Vergleichsstabilität der Engine.
4. **Kein `Math.random()`, kein `Date.now()` im Sim-/Seed-Pfad.** Reset-Seeds sind eine
   deterministische Folge (z.B. `baseSeed + matchIndex`).

## Validierung

Verifikations-Kommandos, die in Acceptance Criteria referenziert werden:

| Check | Kommando | Bedeutung |
|---|---|---|
| Typecheck | `npm run typecheck` | `tsc --noEmit` — kompiliert/typt sauber |
| Unit-Tests | `npm test` | Vitest-Suite |
| Gezielter Test | `npx vitest run <spec>` | einzelne Spec-Datei |
| Build | `npm run build` | (falls vom Ticket verlangt) |
| E2E-Tests | `npm run test:e2e` | Playwright-Suite (`e2e/`): webServer baut + startet Prod-Server, Assertions via `window.__matchState` |

Im `implementation-result.md` jeden gelaufenen Check mit Ergebnis listen; nicht gelaufene Checks
unter "Manual checks not run" mit Grund. Solange Setup-Tickets `package.json`/`tsconfig`/`vitest`
noch nicht erstellt haben, nennt das jeweilige Ticket seine Verifikation explizit (z.B. nur
Datei-Existenz/Inhalt) — keine erfundenen grünen Checks.
