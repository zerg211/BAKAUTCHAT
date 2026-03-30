export type CatalogCategory = "generator" | "plate";

export type CatalogItem = {
  id: string;
  category: CatalogCategory;
  name: string;
  brand: string;
  powerKw?: number;
  fuel?: string;
  inverter?: boolean;
  quiet?: boolean;
  portable?: boolean;
  weightKg?: number;
  reversible?: boolean;
  operatingWeightKg?: number;
  useCase: string[];
  shortDescription: string;
  url: string;
};

export const catalog: CatalogItem[] = [
  {
    id: "gen-energo-eu-22i",
    category: "generator",
    name: "Инверторный генератор ENERGO EU 22i",
    brand: "ENERGO",
    powerKw: 2.2,
    fuel: "бензин",
    inverter: true,
    quiet: true,
    portable: true,
    weightKg: 21,
    useCase: ["дом", "дача", "резерв", "выезд", "тихий"],
    shortDescription:
      "Компактный тихий инверторный генератор для дома, дачи и выездного использования.",
    url: "https://bakautprof.ru/catalog/generatory/invertornye-generatory/",
  },
  {
    id: "gen-fubag-ti-2300",
    category: "generator",
    name: "Инверторный генератор Fubag TI 2300",
    brand: "Fubag",
    powerKw: 2.3,
    fuel: "бензин",
    inverter: true,
    quiet: true,
    portable: true,
    weightKg: 23,
    useCase: ["дом", "дача", "резерв", "тихий", "переносной"],
    shortDescription:
      "Инверторный генератор для бытового резерва и переносного применения.",
    url: "https://bakautprof.ru/catalog/generatory/invertornye-generatory/",
  },
  {
    id: "gen-elemax-shx3000",
    category: "generator",
    name: "Бензиновый генератор Elemax SHX 3000",
    brand: "Elemax",
    powerKw: 3,
    fuel: "бензин",
    inverter: false,
    quiet: false,
    portable: true,
    weightKg: 38,
    useCase: ["дом", "дача", "резерв", "простой"],
    shortDescription:
      "Надежный бензиновый генератор для резервного питания дома и дачи.",
    url: "https://bakautprof.ru/catalog/generatory/benzinovye-generatory/",
  },
  {
    id: "gen-tss-sgg-5000",
    category: "generator",
    name: "Бензиновый генератор ТСС SGG 5000",
    brand: "ТСС",
    powerKw: 5,
    fuel: "бензин",
    inverter: false,
    quiet: false,
    portable: false,
    weightKg: 72,
    useCase: ["дом", "стройка", "резерв", "инструмент"],
    shortDescription:
      "Универсальный бензиновый генератор для дома, стройки и инструмента.",
    url: "https://bakautprof.ru/catalog/generatory/benzinovye-generatory/",
  },
  {
    id: "plate-wn-bps1550",
    category: "plate",
    name: "Виброплита Wacker Neuson BPS 1550",
    brand: "Wacker Neuson",
    reversible: false,
    operatingWeightKg: 91,
    useCase: ["песок", "щебень", "плитка", "брусчатка", "уплотнение"],
    shortDescription:
      "Профессиональная прямоходная виброплита для уплотнения песка, щебня и работ с брусчаткой.",
    url: "https://bakautprof.ru/catalog/stroitelnaya-tekhnika/vibroplity/",
  },
  {
    id: "plate-wn-bps2050",
    category: "plate",
    name: "Виброплита Wacker Neuson BPS 2050",
    brand: "Wacker Neuson",
    reversible: false,
    operatingWeightKg: 99,
    useCase: ["песок", "щебень", "брусчатка", "ежедневная работа"],
    shortDescription:
      "Профессиональная виброплита для интенсивной эксплуатации и уплотнения оснований.",
    url: "https://bakautprof.ru/catalog/stroitelnaya-tekhnika/vibroplity/",
  },
  {
    id: "plate-hq-lf80",
    category: "plate",
    name: "Виброплита Husqvarna LF 80",
    brand: "Husqvarna",
    reversible: false,
    operatingWeightKg: 95,
    useCase: ["брусчатка", "песок", "щебень", "профессионально"],
    shortDescription:
      "Профессиональная виброплита для уплотнения грунта и аккуратной работы по брусчатке.",
    url: "https://bakautprof.ru/catalog/stroitelnaya-tekhnika/vibroplity/",
  },
  {
    id: "plate-ammann-apf",
    category: "plate",
    name: "Виброплита Ammann APF",
    brand: "Ammann",
    reversible: false,
    operatingWeightKg: 80,
    useCase: ["плитка", "брусчатка", "ландшафт", "компактно"],
    shortDescription:
      "Компактная виброплита для плиточных и ландшафтных работ.",
    url: "https://bakautprof.ru/catalog/stroitelnaya-tekhnika/vibroplity/",
  },
];