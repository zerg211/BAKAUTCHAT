import { createChatService, createSessionData } from '../dist/src/chat/service.js';
import { extractCriteriaForCategory } from '../dist/src/chat/nlu.js';
import { catalogStore } from '../dist/src/chat/catalog.js';

const service = createChatService(null);
const session = createSessionData();

async function run() {
  await service.handleMessage({ message: 'privet nuzhen generator', session });
  await service.handleMessage({ message: 'dlya dachi nasos holodilnik i 3 lampochki', session });
  await service.handleMessage({ message: 'vse 220, nasos i holodilnik mogut startovat vmeste', session });
  await service.handleMessage({ message: 'model nasosa ne znayu', session });
  await service.handleMessage({ message: 'vsego 2 varianta?', session });
  await service.handleMessage({ message: 'kakoy iz nih vy by vzyali sebe?', session });

  const category = 'generator';
  const rankingCriterion = 'price';
  const patch = extractCriteriaForCategory('po cene hochu podeshevle', category, catalogStore);
  const state = session.categories[category];

  function hasHardFilterPatch(p) {
    const res = {
      brands: !!p.brands?.length,
      fuels: !!p.fuels?.length,
      mentionedModels: !!p.mentionedModels?.length,
      budgetMin: p.budgetMin != null,
      budgetMax: p.budgetMax != null,
      targetPowerKw: p.targetPowerKw != null,
      minPowerKw: p.minPowerKw != null,
      maxPowerKw: p.maxPowerKw != null,
      phases: p.phases != null,
      voltage: p.voltage != null,
      needsUsbOutput: p.needsUsbOutput === true,
      needsInverter: p.needsInverter === true,
      needsAvr: p.needsAvr === true,
      wantsCanopy: p.wantsCanopy === true,
      wantsContainer: p.wantsContainer === true,
    };
    console.log('hasHardFilterPatch details', res);
    return Object.values(res).some(Boolean);
  }

  const reuseCandidatePool =
    category !== 'generator' ||
    rankingCriterion === null ||
    rankingCriterion === 'more_options' ||
    hasHardFilterPatch(patch) ||
    !(state?.candidatePool.length > 0)
      ? false
      : true;

  console.log('candidatePool length', state.candidatePool.length);
  console.log('hasHardFilterPatch', hasHardFilterPatch(patch));
  console.log('reuseCandidatePool', reuseCandidatePool);
  console.log('patch', patch);
}

run();
