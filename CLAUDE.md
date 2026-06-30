# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**Distant Orders** is a space RTS game built from scratch. The core mechanic is *information delay*: player knowledge is always delayed by communication travel time through a network of stations and ships — not a traditional fog-of-war but a weighted message-latency model.

**Status:** Pre-implementation. Design documentation lives in the YouTrack KB (see below). The local `planning/` directory has been removed — YouTrack is the single source of truth.

## Agent Working Rules

- Treat this repo as the new project root. The original prototype outside this folder is reference only — do not copy its code directly.
- Core identity: Station-centered command, delayed information, autonomous drones, multi-resource economy, settler expansion, automatic combat.
- **YouTrack:** All YouTrack MCP operations MUST target the `distantOrders` project exclusively. Never read from, write to, or reference any other YouTrack project. When searching or creating issues, always scope to `project: distantOrders`.

## Planned Tech Stack

Decided in prior sessions (not yet in decision-log):
- **UI layer:** Vue
- **Rendering:** Pixi.js
- **Multiplayer/rooms:** Colyseus
- **Simulation:** Pure TypeScript, server-only, 60 Hz fixed tick

## Architecture (Planned Modules)

The simulation runs exclusively on the server. Key modules:

| Module | Purpose |
|---|---|
| Simulation | 60 Hz fixed-tick game loop |
| Message queue | Delayed commands/reports keyed by scheduled arrival time |
| Report/Intel system | Builds delayed player knowledge from network-routed reports |
| Local sensor state | Per-unit real-time sensor lists (separate from player intel) |
| Delayed intel timeline | Smooth replay view of past state reconstructed from reports |
| Units & orders | Stations, drones, ships; fleet/squad orders |
| Economy & production | 5 resource types, drone production modules |
| Station upgrades | Budget-limited; categories: Economy, Production, Defense, Command, Intel |
| Match setup & victory | Flexible 1–8 players, teams or FFA, modular win conditions |
| Spectator views | Player View (delayed) and Observer View (no delay) |
| AI player interface | Pluggable AI slot using same interface as human players |
| Map generation | Circular map with asteroid fields |

## Core Mechanic: Communication Latency

Messages are **scheduled queue entries with an arrival time**, not objects that physically move each frame.

- On send: compute shortest path through the communication network, schedule only the *next hop*.
- On hop arrival: recompute onward path to destination; if the next hop node is destroyed before arrival, the message is lost.
- Station↔Station: base factor `1`. Ship communication: factor `2` (initial approximation).
- Commands carry a send-timestamp/version so late-arriving old commands cannot overwrite newer ones.
- Every command needs Ack/Nack; Ack/Nack UI is silent by default, shows a subtle warning only on rejection or loss.
- Max hop count prevents circular routing.

## Sensor vs. Intel Separation

- Each unit maintains a **local sensor list** updated in real time by the simulation; used for autopilot, combat, and fleet logic.
- **Player intel** is only what has arrived at the active station via the message queue — always delayed.
- Reports are event-driven (new contact, contact loss, state change) plus periodic snapshots for correction.
- The UI renders distant battles as a *delayed replay timeline* built from incoming reports with interpolation — no hard jumps.

## Unit Groups & Fleet Model

Three unit groups: **Stations**, **Drones**, **Ships**.

- **Drones** (Mining, Scout, Transport): fully autonomous, not directly steerable. Controlled via station rules and priorities only. Default behavior starts immediately.
- **Ships/Fleets**: wait for a player order. Four fleet orders: Area Patrol, Reserve, Piracy/Raid, Regional Attack.
- **Pool model:** Each fleet is in exactly one pool.
  - *Global Pool* — player gives direct orders; commands travel with full latency from active station.
  - *Station Pool* — fleet is delegated to a station; faster local response, follows station logic.

## Active Station & Station Switching

- Players command through one **active station**. Commands originate there; reports return there.
- Switching stations takes as long as a message would travel to the target station.
- During the switch a command lock applies — a deliberate, risky commitment.
- If the target station is destroyed before the switch command arrives, the switch fails silently; the old station remains active and the player receives a delayed error notification.

## Wissens- und Ideenmanagement

Alle Planungsdokumentation lebt in der **YouTrack Knowledge Base** des Projekts `distantOrders`
(Instanz: 0x520.youtrack.cloud, Projekt-Key: `DIS`). Das `planning/`-Verzeichnis wurde am 2026-06-25 entfernt.

### KB-Struktur (YouTrack Articles)

| Bereich | Artikel-IDs | Inhalt |
|---------|-------------|--------|
| Vision & Identität | DIS-A-1, DIS-A-7–9 | Konzept, Spielgefühl, Core Loop |
| Spieldesign | DIS-A-2, DIS-A-10–11 | Match-Setup, Visueller Stil |
| Systeme & Mechaniken | DIS-A-3, DIS-A-12–15 | **Informationsverzögerung** ★ (DIS-A-12), Station & Kommando (DIS-A-13), Einheiten & Kampf (DIS-A-14), Wirtschaft (DIS-A-15) |
| Welt & Karte | DIS-A-16 | Karte, Expansion, Asteroidenfelder |
| Technische Architektur | DIS-A-4, DIS-A-17 | Architektur-Überblick (DIS-A-17) |
| ADRs | DIS-A-6, DIS-A-20–28 | ADR-001 Tech-Stack … ADR-009 Drohnen |
| Produktion | DIS-A-5, DIS-A-18–19 | Entscheidungslog (DIS-A-18, autoritativ), Roadmap (DIS-A-19) |

KB lesen mit: `mcp__youtrack__get_article`, `mcp__youtrack__search_articles`

### Ideen- und Entscheidungsfluss

```
Neue Idee / offene Frage
        │
        ▼
YouTrack Issue anlegen  (summary mit [design-idea] oder [design-question])
        │
        ▼  (nach Entscheidung)
Entscheidungslog-Artikel aktualisieren (DIS-A-18)  →  Issue schließen
        │
        ▼  (wenn technisch-architekturell)
ADR anlegen oder vorhandenes ADR aktualisieren (unter DIS-A-6)
```

### Was der Agent wann tut

| Situation | Aktion |
|-----------|--------|
| Vor Implementierung eines Systems | Relevante KB-Artikel lesen (z.B. DIS-A-12 für Informationsverzögerung) |
| Neue Designidee entsteht | `mcp__youtrack__create_issue` mit `[design-idea]` im Summary |
| Offene Frage auftaucht | `mcp__youtrack__create_issue` mit `[design-question]` im Summary |
| User trifft Entscheidung | Entscheidungslog DIS-A-18 updaten + Issue schließen (`State: Done`) |
| Technische Architekturentscheidung | ADR-Artikel anlegen als Kind von DIS-A-6 |
| System-Designdokument ändern | KB-Artikel updaten, **nie** `planning/`-Datei anfassen |
| Balancing-Frage | Issue mit `[balancing]` im Summary, Priority Minor |

### MCP-Tools für KB-Zugriff

- `mcp__youtrack__search_articles` — Artikel suchen
- `mcp__youtrack__get_article` — Artikel lesen
- `mcp__youtrack__update_article` — Artikel schreiben/ergänzen
- `mcp__youtrack__create_article` — neuen Artikel anlegen (parentArticle für Hierarchie)
- `mcp__youtrack__create_issue` — Ideen/Fragen/Balancing als Issue
- `mcp__youtrack__update_issue` — Issue-Status ändern (State: Done wenn entschieden)

## Build-Harness (Plan → Build)

Implementierungsarbeit läuft über ein leichtgewichtiges zweistufiges Harness — einen
**Planungs-Agenten** und einen **Build-Coordinator** mit zwei Subagenten. Es ist ein reduzierter
Nachbau eines schweren Epic-Runner-Loops, angepasst auf YouTrack + die pure-TS-Sim.

```
Wir planen → User gibt Go → work-planner legt [build]-Tickets an → build-coordinator baut sie ab
```

### Plan-Phase
- Agent **`work-planner`** (`.claude/agents/work-planner.md`). Trigger: "plane Build-Tickets für X".
- Bricht ein Feature/Epic in **Build-Tickets** herunter (Sizing-Regel ≤4–5 Dateiänderungen),
  schlägt einen Split vor und **wartet auf Go**, bevor etwas entsteht.
- Legt dann YouTrack-Issues an: Summary `[build] …`, Tags `build` + `epic:<slug>`, `State: "To do"`,
  Abhängigkeiten als `depends on`-Links, plus Zeiger ins Entscheidungslog DIS-A-18.
- Schreibt **nie** Code.

### Build-Phase
- Agent **`build-coordinator`** (`.claude/agents/build-coordinator.md`). Trigger: "build epic <slug>".
- Arbeitet **sequentiell**: nimmt immer genau **ein** freies (nicht-blockiertes) Ticket, dispatcht
  es an die Subagenten **story-implementation** → **acceptance-check**, setzt es bei Erfolg in
  YouTrack auf `Done`, dann das nächste. Retry bei Ablehnung (max 3), sonst User-Eskalation.
- **Nur der Coordinator** schreibt Issue-Status; Subagenten sind read-only auf Issues.
- State + Fortschritts-Artefakte unter `Artifacts/build-runner/<slug>/` (gitignored).

### Ticket-Pflicht & Regeln
- Jedes Ticket nennt **Acceptance Criteria** (mit Verifikation: `npm run typecheck` / vitest),
  eine **Harness & Docs Update**-Sektion (was/wie aktualisiert wird) und ein **Fortschritts-Artefakt**.
- Konventionen: `.claude/rules/work-tickets.md`. Coding/Validierung: `.claude/rules/typescript-sim.md`.
- Index der Agenten/Rules: `docs/ai/registry.md`. Menschliche How-To-Anleitung: KB-Artikel
  "How-To: Entwicklungs-Workflow" (unter DIS-A-5).
- **State-Enum beim Schreiben:** `"To do"` / `"In Progress"` / `"Done"` — nie `"Erledigt"`.

## Development Phases

| Phase | Goal |
|---|---|
| 1 | Playable match: circular map, 1 station/player, unit movement, asteroid mining, station-destruction victory |
| 2 | Core identity: delayed reports, stale enemy positions, command latency, station switching, spectator views |
| 3 | Full RTS loop: production, station upgrades, multiple unit types, auto-combat, settlers, multi-station victory |
| 4 | Multiplayer hardening, AI interface, balance passes |
