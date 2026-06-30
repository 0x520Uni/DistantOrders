// client/render/PrimitiveBackend.ts
// Primitiv-Render-Backend (DIS-66/T14) — EINE Implementierung des RenderBackend-Vertrags
// (DIS-65, KB-Artikel DIS-A-46). Zeichnet die abstrakten VisualEntities mit reinen
// Pixi-Graphics-Primitiven nach den DIS-A-46-Rezepten:
//   Form = Klasse (§1/§4), Farbe = Besitzer als Tint (§0/§3), Asteroid neutral-grau (§1),
//   benannte Layer hinten→vorn (§7), Effekt-Events partikel-fähig (§5).
//
// WICHTIG (CLAUDE.md / ADR-016): `client/` importiert NIE `server/sim`. Diese Datei kennt
// ausschließlich Pixi + das RenderBackend-Interface + palette/layers. Keine Sim-/Netz-Logik —
// damit bleibt ein zweites Backend (Sprite/Partikel) ohne Eingriff in Sim/Room/State möglich.
//
// Der Interface-Vertrag aus DIS-65 (sync/emitFx/destroy, VisualEntity-/FxEvent-Felder) wird
// hier NICHT verändert, nur implementiert.

import { Container, Graphics } from 'pixi.js';
import type { RenderBackend, VisualEntity, FxEvent, EntityKind } from './RenderBackend.js';
import { LAYER_ORDER, type LayerName } from './layers.js';
import {
  WORLD_PALETTE,
  colorForOwner,
  appearanceForBucket,
  desaturateHex,
  type AgeAppearance,
} from './palette.js';

/** Rein logische Form-/Größen-Rezepte pro Klasse (DIS-A-46 §4), bewusst datenförmig + testbar. */
export interface ShapeRecipe {
  /** Grundform der Klasse. */
  shape: 'circle' | 'triangle' | 'dot' | 'polygon';
  /** Charakteristischer Radius in Welt-Einheiten (Größe = Maßstabstier, §1). */
  radius: number;
}

/**
 * Form + Größe für eine Einheitenklasse (DIS-A-46 §1/§4): Station = Kreis, combatShip = Dreieck,
 * miningDrone = Punkt, asteroid = (unregelmäßiges) Polygon. Rein logisch — ohne Pixi —, damit
 * die Form-pro-Klasse-Abbildung isoliert (vitest) prüfbar ist.
 */
export function shapeForKind(kind: EntityKind): ShapeRecipe {
  switch (kind) {
    case 'station':
      return { shape: 'circle', radius: 22 };
    case 'combatShip':
      return { shape: 'triangle', radius: 10 };
    case 'miningDrone':
      return { shape: 'dot', radius: 3 };
    case 'asteroid':
      return { shape: 'polygon', radius: 14 };
  }
}

/**
 * In welchen benannten Layer der Korpus einer Klasse gehört (DIS-A-46 §7):
 * Asteroiden in `asteroids`, alle Einheiten in `unitBody`. Der Spieler-Hue-Akzent landet
 * zusätzlich auf `unitHue` (eine Schicht davor). Rein logisch + testbar.
 */
export function bodyLayerForKind(kind: EntityKind): LayerName {
  return kind === 'asteroid' ? 'asteroids' : 'unitBody';
}

/** Welcher benannte Layer ein Effekt-Event bedient (DIS-A-46 §5/§7). */
export function fxLayerForKind(kind: FxEvent['kind']): LayerName {
  switch (kind) {
    case 'mining':
      return 'miningLines';
    case 'comms':
      return 'sensorPulses';
    case 'thrust':
      return 'thrustParticles';
    case 'combatHit':
      return 'combatFx';
  }
}

/** Hex-Farbstring (`#rrggbb`) → 24-bit-Zahl für Pixi-`tint`/`fill`. Rein, testbar. */
export function hexToNumber(hex: string): number {
  return parseInt(hex.replace('#', ''), 16);
}

/** Beschränkt einen Wert auf [0..1]. */
export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Effektive Korpus-Deckkraft eines Visuals: Bucket-Grunddeckkraft × Contact-Timeout-Fade
 * (beide aus D3/DIS-83 am VisualEntity). Rein/testbar — bündelt das Alpha-Mapping, das
 * `updateVisual` auf Korpus + Hue-Lichtpunkt anwendet (DIS-A-46 §6).
 */
export function ageAlpha(look: AgeAppearance, fade: number): number {
  return look.baseAlpha * clamp01(fade);
}

/**
 * Deterministische, von der Entity-Id abgeleitete „unregelmäßige" Polygon-Punkte für Asteroiden
 * (DIS-A-46 §4 — unregelmäßiges graues Polygon). KEIN `Math.random` (nur Anzeige, aber stabil pro
 * Entity, damit ein Asteroid nicht je Frame zappelt). Liefert ein flaches [x0,y0,x1,y1,…]-Array
 * relativ zum Mittelpunkt.
 */
export function asteroidPolygon(id: number, radius: number, sides = 7): number[] {
  const pts: number[] = [];
  for (let i = 0; i < sides; i++) {
    const ang = (i / sides) * Math.PI * 2;
    // pseudo-stabiler Jitter aus der id (rein deterministisch, kein PRNG-State nötig).
    const jitter = 0.6 + 0.4 * Math.abs(Math.sin(id * 12.9898 + i * 78.233));
    const r = radius * jitter;
    pts.push(Math.cos(ang) * r, Math.sin(ang) * r);
  }
  return pts;
}

/** Intern gehaltenes Visual je VisualEntity.id (für das Diffing in `sync`). */
interface VisualRecord {
  /** Korpus (Form = Klasse), Tint = Besitzer. */
  body: Graphics;
  /** Spieler-Hue-Akzent (Lichtpunkt/Ring), eigener Layer `unitHue` — bei Asteroid `null`. */
  hue: Graphics | null;
  kind: EntityKind;
}

/**
 * Primitiv-Backend: hält eine Pixi-Container-Hierarchie aus benannten Layern und gleicht je
 * `sync`-Aufruf die gezeichnete Szene gegen die Entitätsliste ab (create/update/remove).
 *
 * Konsument hängt `root` (root-Container) in seine Pixi-Stage. Das Backend besitzt NUR die von
 * ihm erzeugten Pixi-Objekte und gibt sie in `destroy()` vollständig frei.
 */
export class PrimitiveBackend implements RenderBackend {
  /** Root-Container des Backends; in die Pixi-Stage zu hängen. */
  readonly root: Container;

  /** Benannte Layer-Container, in Zeichenreihenfolge (LAYER_ORDER, hinten→vorn). */
  private readonly layers: Map<LayerName, Container> = new Map();

  /** Aktive Visuals je VisualEntity.id. */
  private readonly visuals: Map<number, VisualRecord> = new Map();

  /** Aktive transiente Effekte (für Lifecycle/Cleanup). */
  private readonly effects: { gfx: Graphics; layer: LayerName }[] = [];

  constructor() {
    this.root = new Container();
    // Layer in LAYER_ORDER anlegen → addChild-Reihenfolge = Zeichenreihenfolge (hinten→vorn).
    for (const name of LAYER_ORDER) {
      const c = new Container();
      c.label = name;
      this.layers.set(name, c);
      this.root.addChild(c);
    }
  }

  /** Gleicht die gezeichnete Szene auf die übergebene Entitätsliste ab (Diff je `id`). */
  sync(entities: VisualEntity[]): void {
    const seen = new Set<number>();

    for (const e of entities) {
      seen.add(e.id);
      let rec = this.visuals.get(e.id);
      if (!rec || rec.kind !== e.kind) {
        // neu oder Klasse gewechselt → altes Visual entsorgen, frisches erzeugen.
        if (rec) this.disposeVisual(e.id, rec);
        rec = this.createVisual(e);
        this.visuals.set(e.id, rec);
      }
      this.updateVisual(rec, e);
    }

    // entfernte Entitäten räumen.
    for (const [id, rec] of this.visuals) {
      if (!seen.has(id)) this.disposeVisual(id, rec);
    }
  }

  /** Stößt einen transienten, partikel-fähigen Effekt an (DIS-A-46 §5). */
  emitFx(fx: FxEvent): void {
    const layerName = fxLayerForKind(fx.kind);
    const layer = this.layers.get(layerName)!;
    const gfx = new Graphics();

    switch (fx.kind) {
      case 'mining': {
        // gestrichelte Linie Drohne↔Asteroid (Material-Ocker, §5).
        const to = fx.to ?? fx.at;
        gfx.moveTo(fx.at.x, fx.at.y).lineTo(to.x, to.y);
        gfx.stroke({ color: hexToNumber(WORLD_PALETTE.resourceOcher), width: 1, alpha: 0.7 });
        break;
      }
      case 'comms': {
        // blasser expandierender Ring/Pulse (entsättigtes Pale-Cyan, §2/§5).
        gfx.circle(fx.at.x, fx.at.y, 6);
        gfx.stroke({ color: hexToNumber(WORLD_PALETTE.sensorFx), width: 1, alpha: 0.4 });
        break;
      }
      case 'thrust': {
        // kleine additive Punktspur (Partikel-Keim) hinter Schiffen, §5.
        gfx.circle(fx.at.x, fx.at.y, 2);
        gfx.fill({ color: hexToNumber(WORLD_PALETTE.mid), alpha: 0.8 });
        break;
      }
      case 'combatHit': {
        // transienter additiver Blitz Weiß→Orange + Funkenkeim (§2/§5).
        gfx.circle(fx.at.x, fx.at.y, 5);
        gfx.fill({ color: hexToNumber(WORLD_PALETTE.combatFlashStart), alpha: 0.9 });
        gfx.circle(fx.at.x, fx.at.y, 9);
        gfx.stroke({ color: hexToNumber(WORLD_PALETTE.combatFlashEnd), width: 2, alpha: 0.6 });
        break;
      }
    }

    layer.addChild(gfx);
    this.effects.push({ gfx, layer: layerName });
  }

  /** Räumt alle vom Backend erzeugten Pixi-Objekte sauber frei. */
  destroy(): void {
    for (const [id, rec] of this.visuals) this.disposeVisual(id, rec);
    this.visuals.clear();

    for (const { gfx } of this.effects) {
      gfx.parent?.removeChild(gfx);
      gfx.destroy();
    }
    this.effects.length = 0;

    this.layers.clear();
    // root.destroy gibt die Layer-Container (children) mit frei.
    this.root.destroy({ children: true });
  }

  // ---- intern -------------------------------------------------------------

  /** Erzeugt Korpus (Form=Klasse) + optionalen Spieler-Hue-Akzent und hängt sie in die Layer. */
  private createVisual(e: VisualEntity): VisualRecord {
    const body = new Graphics();
    this.layers.get(bodyLayerForKind(e.kind))!.addChild(body);

    let hue: Graphics | null = null;
    if (e.kind !== 'asteroid') {
      // Spieler-Hue-Lichtpunkt liegt auf der eigenen Schicht VOR dem Korpus (§7: unitHue).
      hue = new Graphics();
      this.layers.get('unitHue')!.addChild(hue);
    }

    return { body, hue, kind: e.kind };
  }

  /** Aktualisiert Geometrie/Tint/Pose eines Visuals gegen die aktuelle Entity. */
  private updateVisual(rec: VisualRecord, e: VisualEntity): void {
    const recipe = shapeForKind(e.kind);
    // Age-Darstellung kommt FERTIG aus D3 (DIS-83) am VisualEntity: ageBucket steuert
    // Entsättigung/Geist, fade den Contact-Timeout-Alpha. KEINE Klassifikation hier —
    // PrimitiveBackend liest nur die Bucket-/Fade-Daten und zeichnet (DIS-A-46 §6).
    const look = appearanceForBucket(e.ageBucket);
    // Tint = Besitzer, nach Bucket entsättigt; Asteroid (owner==null) → neutral-grau.
    const tint = hexToNumber(desaturateHex(colorForOwner(e.owner), look.saturation));
    // Sichtbarkeit = Bucket-Grunddeckkraft × Contact-Timeout-Fade (mobile faden aus;
    // statische Einheiten liefern fade=1 → nur Alterung, kein Verschwinden).
    const alpha = ageAlpha(look, e.fade);

    // Korpus neu zeichnen (Pixi-8 Graphics: clear → redraw).
    const b = rec.body;
    b.clear();
    // „Geist"-Variante (sehr alt): nur Outline, kein gefüllter Korpus (DIS-A-46 §6).
    const ghost = look.ghost;
    switch (recipe.shape) {
      case 'circle':
        b.circle(0, 0, recipe.radius);
        if (!ghost) b.fill({ color: hexToNumber(WORLD_PALETTE.structureBody) });
        b.stroke({ color: tint, width: 2 });
        break;
      case 'triangle': {
        // Keil mit Spitze in +x (Heading via rotation aus `rot`).
        const r = recipe.radius;
        b.poly([r, 0, -r * 0.8, r * 0.7, -r * 0.8, -r * 0.7]);
        if (!ghost) b.fill({ color: hexToNumber(WORLD_PALETTE.structureBody) });
        b.stroke({ color: tint, width: 1.5 });
        break;
      }
      case 'dot':
        // Punkt hat keinen eigenen Outline-Korpus → Geist zeichnet ihn als dünnen Ring.
        b.circle(0, 0, recipe.radius);
        if (ghost) b.stroke({ color: tint, width: 1 });
        else b.fill({ color: tint });
        break;
      case 'polygon':
        // Asteroid: unregelmäßiges, neutral-graues Polygon (Tint = NEUTRAL über colorForOwner).
        b.poly(asteroidPolygon(e.id, recipe.radius));
        if (!ghost) b.fill({ color: tint });
        b.stroke({ color: hexToNumber(WORLD_PALETTE.inkEdge), width: 1, alpha: 0.4 });
        break;
    }
    b.position.set(e.pos.x, e.pos.y);
    b.rotation = e.rot;
    b.alpha = alpha;

    // Spieler-Hue-Akzent (Lichtpunkt) — nur Einheiten; im Geist-Zustand entfällt der
    // gefüllte Lichtpunkt (nur die Outline-Silhouette bleibt).
    if (rec.hue) {
      const h = rec.hue;
      h.clear();
      if (!ghost) {
        h.circle(0, 0, Math.max(2, recipe.radius * 0.35));
        h.fill({ color: tint, alpha: 0.95 });
      }
      h.position.set(e.pos.x, e.pos.y);
      h.alpha = alpha;
    }
  }

  /** Entfernt + zerstört die Pixi-Objekte eines Visuals und vergisst es. */
  private disposeVisual(id: number, rec: VisualRecord): void {
    rec.body.parent?.removeChild(rec.body);
    rec.body.destroy();
    if (rec.hue) {
      rec.hue.parent?.removeChild(rec.hue);
      rec.hue.destroy();
    }
    this.visuals.delete(id);
  }
}
