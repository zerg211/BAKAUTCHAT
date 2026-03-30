import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { resetApplianceKnowledgeCache } from "../src/chat/applianceKnowledge.js";
import { createChatService, createSessionData } from "../src/chat/service.js";
import { normalizeText } from "../src/chat/text.js";

const knowledgePath = path.resolve(process.cwd(), "data", "applianceKnowledge.json");

function htmlResponse(body: string, contentType = "text/html"): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": contentType,
    },
  });
}

function buildDuckDuckGoHtml(): string {
  return `
    <html>
      <body>
        <div class="results">
          <div class="result">
            <div class="result__title">
              <a class="result__a" href="https://daewoo-power.example/pumps/daewoo-dgp-4000">DAEWOO DGP 4000</a>
            </div>
            <div class="result__snippet">
              Насос DAEWOO DGP 4000. Потребляемая мощность 1300 Вт. Напряжение 220 В.
            </div>
          </div>
        </div>
      </body>
    </html>
  `;
}

function buildVendorPumpHtml(): string {
  return `
    <html>
      <head>
        <title>DAEWOO DGP 4000</title>
      </head>
      <body>
        <h1>Насос DAEWOO DGP 4000</h1>
        <table>
          <tr><th>Потребляемая мощность</th><td>1300 Вт</td></tr>
          <tr><th>Напряжение</th><td>220 В</td></tr>
          <tr><th>Высота подачи</th><td>50 м</td></tr>
          <tr><th>Производительность</th><td>4200 л/ч</td></tr>
        </table>
      </body>
    </html>
  `;
}

function buildBakautProductHtml(url: string): string {
  return `
    <html>
      <head>
        <meta property="og:image" content="https://bakautprof.ru/mock-image.jpg" />
        <title>${url}</title>
      </head>
      <body>
        <h1>Карточка товара</h1>
        <img src="https://bakautprof.ru/mock-image.jpg" />
      </body>
    </html>
  `;
}

function createLiveLookupFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);

    if (url.startsWith("https://html.duckduckgo.com/html/?q=")) {
      return htmlResponse(buildDuckDuckGoHtml());
    }

    if (url === "https://daewoo-power.example/pumps/daewoo-dgp-4000") {
      return htmlResponse(buildVendorPumpHtml());
    }

    if (url.startsWith("https://bakautprof.ru/")) {
      return htmlResponse(buildBakautProductHtml(url));
    }

    throw new Error(`Unexpected URL in live lookup QA: ${url}`);
  }) as typeof fetch;
}

async function runSequence() {
  const service = createChatService(null);
  const session = createSessionData();

  await service.handleMessage({ message: "nuzhen generator", session });
  await service.handleMessage({ message: "dlya dachi nasos holodilnik i 2 lampochki", session });
  await service.handleMessage({ message: "vse 220, nasos i holodilnik mogut startovat vmeste", session });
  const result = await service.handleMessage({ message: "Daewoo DGP 4000", session });

  return { result, session };
}

const original = await readFile(knowledgePath, "utf8").catch(() => '{\n  "appliances": {}\n}\n');
const originalFetch = globalThis.fetch;

try {
  await writeFile(knowledgePath, '{\n  "appliances": {}\n}\n', "utf8");
  await resetApplianceKnowledgeCache();
  globalThis.fetch = createLiveLookupFetch();

  const firstRun = await runSequence();
  const firstReply = normalizeText(firstRun.result.reply);
  assert.ok(firstReply.includes("1300"), "live lookup reply must mention vendor-confirmed running watts");
  assert.ok(
    firstReply.includes("daewoo-power.example") || firstReply.includes("zhivomu istochniku"),
    "reply must reflect live-source lookup",
  );
  assert.equal(firstRun.session.categories.generator?.criteria.pumpDetailsConfirmed, true);
  assert.ok(
    (firstRun.session.categories.generator?.criteria.estimatedPeakKw || 0) >= 4,
    "live lookup must recalculate generator peak load",
  );

  const persistedAfterFirstRun = JSON.parse(await readFile(knowledgePath, "utf8")) as {
    appliances: Record<
      string,
      {
        source?: string;
        sourceUrl?: string;
        runningWatts?: number;
        startupWatts?: number;
      }
    >;
  };

  const persistedEntry = Object.values(persistedAfterFirstRun.appliances).find((entry) =>
    String(entry.sourceUrl || "").includes("daewoo-power.example"),
  );
  assert.ok(persistedEntry, "live lookup must persist the vendor-backed appliance knowledge");
  assert.equal(persistedEntry?.source, "live_web");
  assert.equal(persistedEntry?.runningWatts, 1300);

  await resetApplianceKnowledgeCache();
  globalThis.fetch = (async () => {
    throw new Error("network disabled on persisted live lookup reuse");
  }) as typeof fetch;

  const secondRun = await runSequence();
  const secondReply = normalizeText(secondRun.result.reply);
  assert.ok(secondReply.includes("sohranennym dannym"), "second run must reuse persisted live lookup data");
  assert.ok(secondReply.includes("1300"), "persisted live lookup data must still affect the reply");
} finally {
  globalThis.fetch = originalFetch;
  await writeFile(knowledgePath, original, "utf8");
  await resetApplianceKnowledgeCache();
}

console.log("Appliance live lookup QA passed.");
