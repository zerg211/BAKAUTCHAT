import { createChatService, createSessionData } from "../dist/src/chat/service.js";

const service = createChatService(null);

const scenarioGroups = [
  {
    title: "Generator sales flow",
    messages: [
      "pomogite podobrat generator",
      "dlya dachi tam budet nasos i 3 lampochki i nado chtob ot usb zaryazhalsya",
      "skolko potrebliaet lampochka",
    ],
  },
  {
    title: "Generator clarify without load guess",
    messages: [
      "nuzhen generator",
      "dlya garazha",
      "budet holodilnik mikrovolnovka i 2 lampochki",
    ],
  },
  {
    title: "Catalog facts",
    messages: [
      "na kakom toplive rabotaet vibroplita mp 15",
      "skolko vesit mp 15",
      "na kakom benzine rabotaet eta plita",
    ],
  },
  {
    title: "Cutters",
    messages: [
      "chem shvonarezchik otlichaetsya ot benzoreza",
      "nuzhen benzorez po betonu glubina reza okolo 120 mm",
      "kakoy disk u husqvarna k 770 14",
    ],
  },
  {
    title: "Off-topic redirect",
    messages: [
      "kak prigotovit lazanyu",
      "kakoe maslo zalivat v benzinovyy generator",
    ],
  },
];

for (const group of scenarioGroups) {
  const session = createSessionData();

  console.log(`\n=== ${group.title} ===`);

  for (const message of group.messages) {
    const result = await service.handleMessage({ message, session });

    console.log(`\nUSER: ${message}`);
    console.log(`BOT: ${result.reply}`);
    console.log(`META: category=${result.category}, intent=${result.intent}`);
  }
}
