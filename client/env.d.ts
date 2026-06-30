// client/env.d.ts
// Ambient-Typen für den Client-Build. Lässt TypeScript `*.vue`-Single-File-Components als
// Vue-Komponenten auflösen (sonst scheitert `import App from './App.vue'` im Typecheck).

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;
  export default component;
}

// Vite-injizierte Build-Umgebung (`import.meta.env`). Nur die hier genutzten Felder typisiert.
interface ImportMetaEnv {
  /** true im Vite-Dev-Server, false im Prod-Build. */
  readonly DEV: boolean;
  /** Optionaler Override des Colyseus-Endpoints im Dev (z.B. anderer Port/Host). */
  readonly VITE_COLYSEUS_URL?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
