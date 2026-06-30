---
description: Konventionen für Build-Arbeitstickets im YouTrack-Projekt distantOrders — Ablage, State-Enum, Sizing, Body-Template mit Pflichtsektionen, Dependency-Verlinkung. Lesen bevor Build-Tickets erstellt oder aktualisiert werden.
---

# Build-Ticket-Konventionen

Regeln für **Implementierungs-Arbeitspakete** ("Build-Tickets") im YouTrack-Projekt
`distantOrders`. Build-Tickets sind eine **neue Kategorie neben** den bestehenden
`[design-idea]` / `[design-question]`-Issues und der KB. Sie beschreiben Code-Arbeit, die der
`build-coordinator` über Subagenten abarbeitet.

> **Scope:** YouTrack ausschließlich Projekt `distantOrders`. Niemals ein anderes Projekt
> referenzieren. Issues anlegen mit Projekt-Key `DIS`; suchen mit `project: distantOrders`.

## Ablage & Identifikation

| Eigenschaft | Wert |
|---|---|
| Projekt | `distantOrders` (Key `DIS`) |
| Summary-Prefix | `[build]` |
| Pflicht-Tag | `build` |
| Epic-Gruppierung | Tag `epic:<slug>` (z.B. `epic:phase1-vertical-slice`) |
| Optional | `priority:*` über das Priority-Feld |

Ein **Epic** ist eine Gruppe zusammengehöriger Build-Tickets mit gemeinsamem `epic:<slug>`-Tag.
Es gibt kein separates Tracking-Issue-Pflichtkonstrukt wie bei GitHub — der `epic:<slug>`-Tag +
die `depends on`-Links definieren das Epic. Optional darf ein `[build][epic]`-Übersichtsticket
angelegt werden.

## State-Enum (kanonisch)

YouTrack akzeptiert beim **Schreiben** nur: **`To do`** / **`In Progress`** / **`Done`**.

> ⚠️ Suchergebnisse zeigen lokalisiert teils "Erledigt" an — beim `update_issue` IMMER `"Done"`
> verwenden, nie `"Erledigt"` (wird sonst mit Enum-Fehler abgelehnt).

Lebenszyklus eines Build-Tickets:
`To do` → (Coordinator wählt es) `In Progress` → (acceptance-check accepted) `Done`.

## Sizing-Regel (harte Regel)

Ein Ticket muss in **einer** isolierten Subagent-Session implementierbar sein.
**Hartes Limit: höchstens 4–5 unabhängige Dateiänderungen pro Ticket.**

"Unabhängig" = logisch trennbare Arbeitseinheit. Triviale Ripple-Edits zählen nicht separat
(z.B. derselbe Import in 3 Dateien = 1 Änderung).

Bei Überschreitung: an natürlichen Nähten splitten (Dependency-Reihenfolge, logische Schicht,
Subsystem-Grenze), jedes Teil-Ticket selbst ≤4–5, Dependencies zwischen ihnen verdrahten.
Vor dem Anlegen den Split dem User vorschlagen und Go abwarten.

## Ticket-Body-Template (Pflichtsektionen)

Jedes Build-Ticket nutzt exakt diese Struktur:

```markdown
## Ziel / Goal
<was nach dem Ticket wahr sein soll — ein Satz Outcome>

## Dateien / Files
- `path/to/file` — was sich ändert        (bekannte Pfade)
- `path/?` — Kandidat, Implementierer prüft (vermutete Pfade)

## Required changes
- <Verhaltens- oder Struktur-Anforderung>
- <weitere>

## Constraints / Don'ts
- Preserve <Verhalten/Schema/Kontrakt>
- Do not <umbenennen/umgehen/duplizieren>

## Acceptance Criteria
- [ ] <beobachtbares Ergebnis> — verify via `npm run typecheck`
- [ ] <beobachtbares Ergebnis> — verify via vitest `<spec-datei>`
- [ ] <beobachtbares Ergebnis> — verify via <manueller Run / Beschreibung>

## Harness & Docs Update
- Harness: <welche .claude-Rule / docs/ai/registry.md aktualisieren — oder "keine">
- KB/Docs: <welcher KB-Artikel DIS-A-* / welcher CLAUDE.md-Abschnitt, und WIE>

## Dependencies
- DIS-<id> <kurzer Grund>           (via link_issues "depends on" verdrahtet)
(Sektion ganz weglassen, wenn keine)

## Risk
Low / Medium / High — kurzer Grund

## Fortschritts-Artefakt
implementation-result.md unter Artifacts/build-runner/<epic-slug>/story-<id>/run-<n>/
```

### Regeln zu den Sektionen

- **Acceptance Criteria — Pflicht.** Jedes Kriterium nennt seine Verifikationsmethode. Bevorzugt:
  TypeScript-Typecheck (`verify via npm run typecheck`, = `tsc --noEmit`), Unit-Test
  (`verify via vitest <spec>`), sonst ein konkret beschriebener manueller Run. **Nie**
  "verify manually" ohne Methode.
- **Harness & Docs Update — Pflicht.** Jedes Ticket legt fest, welcher Doku-/Harness-Teil
  aktualisiert wird und wie. Mindestens "keine" explizit angeben, wenn wirklich nichts berührt
  wird. Der `acceptance-check`-Subagent prüft, dass diese Sektion umgesetzt wurde.
- **Fortschritts-Artefakt — Pflicht.** Verweist auf das `implementation-result.md`, das der
  `story-implementation`-Subagent unter dem Run-Verzeichnis ablegt.
- **Drafting-Stil:** Outcomes, Kontext und Validierung festschreiben — nicht die genaue interne
  Logik, außer bei Verträgen/Schemas/Signaturen/Sequenzierung oder vom User vorgegeben.

## Dependencies verdrahten

Nach dem Anlegen der Tickets die Abhängigkeiten als YouTrack-Links setzen:
`mcp__youtrack__link_issues` mit Relation **"depends on"** (`<abhängiges> depends on <Vorläufer>`).
Der `build-coordinator` liest diese Links, um die Ready-Set-Reihenfolge zu bestimmen.

## Entscheidungslog-Zeiger

Beim Anlegen eines neuen Build-Epics: einen Einzeiler ins Entscheidungslog **DIS-A-18** hängen
(Epic-Slug, Anzahl Tickets, Tag-Query `tag: build tag: {epic:<slug>}` — der `epic:`-Tag enthält
einen Doppelpunkt und MUSS in der Suche in `{ }` stehen, sonst 0 Treffer).

## Verbotene Muster

- Build-Ticket ohne `build`-Tag oder ohne `epic:<slug>`-Tag.
- Summary ohne `[build]`-Prefix.
- Acceptance-Kriterium ohne benannte Verifikationsmethode.
- Fehlende `Harness & Docs Update`-Sektion.
- Ticket > 4–5 unabhängige Dateiänderungen ohne Split.
- Beim `update_issue` State `"Erledigt"` statt `"Done"` schreiben.
