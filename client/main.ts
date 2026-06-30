// client/main.ts
// Vue-App-Bootstrap. Mountet die Root-Komponente App.vue in den #app-Knoten von index.html.
//
// `client/` importiert NIE `server/sim` (CLAUDE.md / ADR-016).

import { createApp } from 'vue';
import App from './App.vue';

createApp(App).mount('#app');
