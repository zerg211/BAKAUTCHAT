import { normalizeText } from './src/chat/text.ts';
import { resolveCatalogFactReply } from './src/chat/facts.ts';
import { catalogStore } from './src/chat/catalog.ts';
import { createSessionData } from './src/chat/service.ts';

const msg = 'какой расход у sgg 2400si?';
const session = createSessionData();
console.log('normalized', normalizeText(msg));
resolveCatalogFactReply({ message: msg, category: 'generator', session, store: catalogStore, client: null }).then((res) => {
  console.log(res);
});
