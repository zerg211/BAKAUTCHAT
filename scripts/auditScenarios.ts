import { createChatService, createSessionData } from "../src/chat/service.js";

const service = createChatService(null);

const scenarios = [
  {
    title: "1. Garage clarify then recommend",
    messages: ["zdravstvuyte", "nuzhen generator", "dlya garazha", "budet holodilnik mikrovolnovka i 2 lampochki"],
  },
  {
    title: "2. Dacha load -> why inverter -> close",
    messages: [
      "nuzhen generator",
      "dlya dachi nasos holodilnik i 3 lampochki",
      "vse 220, nasos i holodilnik mogut startovat vmeste",
      "pochemu invertornye",
      "horosho gotov kupit",
    ],
  },
  {
    title: "3. Reserve home scenario from QA doc",
    messages: [
      "nuzhen generator dlya chastnogo doma kak rezerv",
      "gazovyy kotel cirkulyacionnyy nasos holodilnik osveshchenie router, inogda skvazhinnyy nasos, inogda mikrovolnovka ili chaynik",
      "vse 220 v, kotel svet router i holodilnik mogut byt odnovremenno, skvazhinnyy nasos i mikrovolnovka otdelno, avtozapusk zhelatelen",
      "vazhnee pod rezerv",
    ],
  },
  {
    title: "4. Budget objection",
    messages: [
      "nuzhen generator dlya dachi",
      "nasos i 4 lampochki",
      "vse 220, nasos mozhet startovat vmeste so svetom",
      "pokazhi podeshevle",
    ],
  },
  {
    title: "5. USB requirement and scarcity",
    messages: [
      "nuzhen generator",
      "dlya dachi nasos i 2 lampochki",
      "vse 220, nasos startuet vmeste so svetom",
      "nuzhno chtoby byl usb",
      "odin tolko variant",
    ],
  },
  {
    title: "6. Comparison by ordinal",
    messages: [
      "nuzhen generator",
      "dlya dachi nasos holodilnik i 2 lampochki",
      "vse 220, nasos i holodilnik mogut startovat vmeste",
      "chem pervyy luchshe vtorogo",
    ],
  },
  {
    title: "7. Vibroplate sales flow",
    messages: ["nuzhna vibroplita", "dlya bruschatki", "pokazhi foto etoy plity"],
  },
  {
    title: "8. Cutter consultation and selection",
    messages: ["chem shvonarezchik otlichaetsya ot benzoreza", "nuzhen benzorez po betonu glubina reza 120 mm"],
  },
  {
    title: "9. Product facts by model",
    messages: ["na kakom toplive rabotaet vibroplita mp 15", "na kakom benzine rabotaet eta plita", "skolko vesit mp 15"],
  },
  {
    title: "10. Offtopic redirect and recovery",
    messages: ["kak prigotovit lazanyu", "ladno togda podberite generator dlya dachi i holodilnika"],
  },
  {
    title: "11. Generator stress questions",
    messages: [
      "nuzhen generator dlya doma kak rezerv",
      "kotel holodilnik svet i router",
      "vse 220, kotel i holodilnik mogut rabotat vmeste, avtozapusk ne obyazatelen",
      "dlya kotla obyazatelno nuzhen invertornyy",
      "avr reshaet vse",
      "chem opasny puskovye toki",
      "mozhno li potom dobavit avtozapusk",
    ],
  },
];

for (const scenario of scenarios) {
  const session = createSessionData();

  console.log(`\n=== ${scenario.title} ===`);

  for (const message of scenario.messages) {
    const result = await service.handleMessage({ message, session });
    const products = result.products?.map((card) => card.itemName).join(" | ") || "-";
    const images = result.images?.map((image) => image.itemName).join(" | ") || "-";
    const structured = `${session.structured.domain}/${session.structured.intent}/${session.structured.stage}/${session.structured.selectedPrompt}/${session.structured.nextBestAction}`;

    console.log(`\nUSER: ${message}`);
    console.log(`META: category=${result.category} intent=${result.intent} products=${result.products?.length || 0} images=${result.images?.length || 0}`);
    console.log(`STATE: ${structured}`);
    console.log(`PRODUCTS: ${products}`);
    console.log(`IMAGES: ${images}`);
    console.log(`BOT: ${result.reply}`);
  }
}
