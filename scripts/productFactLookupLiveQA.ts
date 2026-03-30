import assert from "node:assert/strict";
import { catalogStore } from "../src/chat/catalog.js";
import { fetchProductPageSnapshot } from "../src/chat/productPage.js";
import { resolveExplicitItem } from "../src/chat/references.js";
import { normalizeText } from "../src/chat/text.js";

const item = resolveExplicitItem(normalizeText("sunreka 4000is"), "general", catalogStore);
assert.ok(item, "SUNREKA G4000iS must resolve from the local catalog before live verification");

const snapshot = await fetchProductPageSnapshot(item!.url);
assert.ok(snapshot, "live product page snapshot must be available for site verification");

const fuelSpec = snapshot!.specs.find((spec) => normalizeText(spec.label).includes("rashod topliva"));
assert.ok(fuelSpec, "live site snapshot must expose the fuel-consumption spec");
assert.match(fuelSpec!.value, /2[.,]32/, "live site parser must keep the concrete SUNREKA fuel-consumption value");

console.log("Live product fact lookup QA passed.");
