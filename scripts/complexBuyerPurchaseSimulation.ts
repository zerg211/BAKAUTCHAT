/**
 * complexBuyerPurchaseSimulation.ts
 *
 * Симуляция сложного многоуровневого диалога с покупателем.
 * Образ покупателя: Андрей — владелец небольшой строительной бригады (3–5 человек).
 * Ситуация: нужен генератор для объектов, где нет постоянного электроснабжения.
 * Цель: дойти до согласия на покупку.
 *
 * Сложность диалога:
 * — Технические требования размытые (сам точно не знает нужную мощность)
 * — Несколько потребителей одновременно (болгарка, перфоратор, освещение, сварка)
 * — Сомнения: дизель vs бензин, инвертор vs обычный, трёхфазник vs однофаз
 * — Возражения: цена ("слишком дорого"), объём ("он большой, неудобно возить")
 * — Отвлечение на смежные темы (вибропята для другого объекта)
 * — Повторные уточнения, неверные технические предположения
 * — В финале — запрос контакта менеджера и согласие на покупку
 */

import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import OpenAI from "openai";
import { createChatService, createSessionData } from "../src/chat/service.js";
import {
  buildManualTranscriptAuditArtifacts,
  type ManualChatLogTurn,
} from "../src/chat/manualTranscriptAudit.js";
import { normalizeText } from "../src/chat/text.js";

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) {
  throw new Error("OPENAI_API_KEY is required in environment or .env");
}

const client = new OpenAI({ apiKey });
const service = createChatService(client);
const session = createSessionData();

/**
 * Образ покупателя: Светлана, 44 года, владелица продуктового магазина.
 * Нужен генератор как резерв при отключениях света.
 * Бюджет ~60 000 руб. — торгуется.
 */
const buyerPersona = `
Ты играешь роль Светланы — владелицы небольшого продуктового магазина в подмосковном городе.
При отключении электричества (бывает 2-4 часа) нужно чтобы магазин продолжал работать.
Пишешь по-русски, как обычный человек — коротко, иногда с ошибками, без лишних фраз.

**Твои реальные потребности:**
- Нужен резервный генератор. В магазине одновременно работают: кондиционер (сплит), 2 холодильника, компьютер с кассой, свет (8 ламп). Иногда включается микроволновка для сотрудников.
- Хочешь чтобы генератор включался сам при отключении (автозапуск / АВР).
- Важна надёжность — продукты не должны пропасть, касса должна работать.
- Бюджет около 60 000, но можно до 80 000 если реально нужно.
- Желательно тихий — магазин в жилом доме, соседи жалуются на шум.

**Твои заблуждения (которые консультант должен исправить):**
- Думаешь что хватит генератора на 2-3 кВт ("ведь одно устройство максимум 1.5 кВт").
- Не понимаешь разницы между инвертором и обычным генератором.
- Думаешь что автозапуск есть у всех генераторов по умолчанию.

**Твои возражения (поэтапно):**
1. Возражение БЮДЖЕТ: "60 000 максимум, за 100 не готова"
2. Возражение ШУМНОСТЬ: "соседи уже жаловались на другую технику, тихий обязательно"
3. Возражение НАДЁЖНОСТЬ: "китайский видела за 20 000, не хуже же?"
4. Вопрос РАСХОД: "а сколько бензина жрёт, дорого обходится?"
5. Вопрос ОБСЛУЖИВАНИЕ: "где обслуживать если сломается?"
6. В финале — соглашаешься и просишь контакт менеджера

**Стиль:** короткие сообщения 1-2 предложения, живые слова, иногда переспрашиваешь.
Пиши только сообщение Светланы — никакого анализа, никаких пояснений.
`.trim();

/**
 * Стратегия покупателя: на каком ходу вводить какое возражение/тему.
 * Передаём как дополнительную подсказку LLM покупателю.
 */
function getBuyerHint(turn: number): string {
  if (turn === 2) return "Уточни что в магазине: кондиционер (сплит), 2 холодильника, компьютер с кассой, свет. Спроси хватит ли 3 кВт.";
  if (turn === 3) return "Скажи что нужен автозапуск — чтобы сам включался при отключении света.";
  if (turn === 4) return "Ответь что всё работает одновременно. Скажи бюджет 60 000 максимум.";
  if (turn === 5) return "Возрази по шуму: соседи уже жаловались, нужен обязательно тихий.";
  if (turn === 6) return "Спроси — видела китайский за 20 000, чем хуже? Может такой взять?";
  if (turn === 7) return "Спроси про расход бензина — дорого ли обходится держать такой резерв?";
  if (turn === 8) return "Спроси про обслуживание — если сломается, куда везти и как быстро починят?";
  if (turn === 9) return "Переспроси — а автозапуск точно будет? И как он подключается к магазину?";
  if (turn === 10) return "Спроси можно ли в рассрочку. И попроси показать конкретную модель с ценой.";
  if (turn === 11) return "Скажи — ладно, вроде убедили. Уточни характеристики рекомендованной модели — вес, мощность, шум.";
  if (turn >= 12) return "Скажи что устраивает. Попроси контакт менеджера чтобы оформить покупку.";
  return "Продолжай диалог естественно, задай уточняющий вопрос или отреагируй на ответ консультанта.";
}

function buildDialogueHistory(history: Array<{ role: "user" | "assistant"; content: string }>): string {
  return history
    .map((entry) => `${entry.role === "user" ? "Светлана (покупатель)" : "Консультант"}: ${entry.content}`)
    .join("\n\n");
}

async function generateBuyerMessage(
  history: Array<{ role: "user" | "assistant"; content: string }>,
  turnHint: string,
): Promise<string> {
  const historyText = buildDialogueHistory(history);

  const response = await client.responses.create({
    model: "gpt-5.4-mini",
    input: [
      {
        role: "system",
        content: buyerPersona,
      },
      {
        role: "user",
        content: [
          "Диалог до этого момента:",
          historyText,
          "",
          `Подсказка для следующего хода: ${turnHint}`,
          "",
          "Напиши следующее сообщение Светланы. Только само сообщение, без пояснений и анализа.",
        ].join("\n"),
      },
    ] as any,
    max_output_tokens: 200,
  });

  return (response.output_text || "").trim();
}

const DIVIDER = "─".repeat(80);

function printTurn(turn: number, role: "buyer" | "assistant", text: string) {
  const label = role === "buyer" ? `🧑  Светлана [${turn}]` : `🤖  Консультант [${turn}]`;
  console.log(`\n${DIVIDER}`);
  console.log(label);
  console.log(DIVIDER);
  console.log(text);
}

async function main() {
  console.log(`\n${"═".repeat(80)}`);
  console.log("  ТЕСТ: Сложный диалог покупателя → согласие на покупку");
  console.log("  Образ: Светлана, продуктовый магазин, резервный генератор с автозапуском");
  console.log(`${"═".repeat(80)}\n`);

  const history: Array<{ role: "user" | "assistant"; content: string }> = [];
  const logTurns: ManualChatLogTurn[] = [];

  // Первое сообщение покупателя — вход в диалог
  const initialMessage = "Здравствуйте, у меня магазин продуктовый, нужен генератор на случай отключения света. Чтобы работал пока свет не дадут.";

  history.push({ role: "user", content: initialMessage });
  printTurn(1, "buyer", initialMessage);

  const firstResult = await service.handleMessage({ message: initialMessage, session });
  printTurn(1, "assistant", firstResult.reply);
  history.push({ role: "assistant", content: firstResult.reply });

  logTurns.push({
    createdAt: new Date().toISOString(),
    sessionId: "complex_buyer_purchase_simulation",
    turn: 1,
    userMessage: initialMessage,
    assistantReply: firstResult.reply,
    category: firstResult.category,
    intent: firstResult.intent,
    stage: session.structured.stage,
    nextBestAction: session.structured.nextBestAction,
    stickyCategory: session.stickyCategory,
    structured: session.structured,
    products: firstResult.products || [],
    images: firstResult.images || [],
  });

  // Продолжаем диалог: максимум 16 ходов покупателя
  const maxBuyerTurns = 16;
  let buyerTurn = 1;

  while (buyerTurn < maxBuyerTurns) {
    buyerTurn++;

    const hint = getBuyerHint(buyerTurn);
    const buyerMessage = await generateBuyerMessage(history, hint);
    const normalized = normalizeText(buyerMessage);

    if (!normalized) {
      console.warn(`[!] Покупатель вернул пустое сообщение на ходу ${buyerTurn}, пропускаем.`);
      continue;
    }

    history.push({ role: "user", content: buyerMessage });
    printTurn(buyerTurn, "buyer", buyerMessage);

    const result = await service.handleMessage({ message: buyerMessage, session });
    printTurn(buyerTurn, "assistant", result.reply);
    history.push({ role: "assistant", content: result.reply });

    logTurns.push({
      createdAt: new Date().toISOString(),
      sessionId: "complex_buyer_purchase_simulation",
      turn: buyerTurn,
      userMessage: buyerMessage,
      assistantReply: result.reply,
      category: result.category,
      intent: result.intent,
      stage: session.structured.stage,
      nextBestAction: session.structured.nextBestAction,
      stickyCategory: session.stickyCategory,
      structured: session.structured,
      products: result.products || [],
      images: result.images || [],
    });

    // Проверяем — покупатель согласился?
    const lowerBuyer = buyerMessage.toLowerCase();
    const lowerAssistant = result.reply.toLowerCase();
    const buyerAgreed =
      (lowerBuyer.includes("контакт") || lowerBuyer.includes("менеджер") || lowerBuyer.includes("оформи") || lowerBuyer.includes("беру")) &&
      (lowerAssistant.includes("8-800") || lowerAssistant.includes("менеджер") || lowerAssistant.includes("свяжем") || lowerAssistant.includes("оформ"));

    if (buyerAgreed && buyerTurn >= 12) {
      console.log(`\n${"═".repeat(80)}`);
      console.log("  ✅  ПОКУПАТЕЛЬ СОГЛАСИЛСЯ НА ПОКУПКУ");
      console.log(`${"═".repeat(80)}`);
      break;
    }
  }

  // Сохраняем результаты
  const artifacts = buildManualTranscriptAuditArtifacts(logTurns);
  const sessionResult = artifacts.sessionResults[0];

  const outputDir = path.join(process.cwd(), "datasets");
  await fs.mkdir(outputDir, { recursive: true });

  const transcriptPath = path.join(outputDir, "complex_buyer_purchase_transcript.jsonl");
  const auditPath = path.join(outputDir, "complex_buyer_purchase_audit.json");

  await fs.writeFile(
    transcriptPath,
    logTurns.map((row) => JSON.stringify(row)).join("\n") + "\n",
    "utf-8",
  );
  await fs.writeFile(auditPath, JSON.stringify(sessionResult, null, 2), "utf-8");

  console.log(`\n${"═".repeat(80)}`);
  console.log("  ИТОГИ ТЕСТА");
  console.log(`${"═".repeat(80)}`);
  console.log(`  Ходов покупателя:    ${buyerTurn}`);
  console.log(`  Финальный intent:    ${sessionResult?.finalIntent ?? "—"}`);
  console.log(`  Финальный stage:     ${sessionResult?.finalStage ?? "—"}`);
  console.log(`  Финальный domain:    ${sessionResult?.finalDomain ?? "—"}`);
  console.log(`  Статус сессии:       ${sessionResult?.status ?? "—"}`);
  console.log(`  Средний score:       ${sessionResult?.averageScore ?? "—"}`);
  console.log(`  Всего issues:        ${sessionResult?.totalIssueCount ?? "—"}`);
  console.log(`  Высокий severity:    ${sessionResult?.highSeverityIssueCount ?? "—"}`);
  console.log(`  Средний severity:    ${sessionResult?.mediumSeverityIssueCount ?? "—"}`);
  console.log(`  Низкий severity:     ${sessionResult?.lowSeverityIssueCount ?? "—"}`);
  if (sessionResult?.summary?.length) {
    console.log(`\n  Audit summary:`);
    for (const line of sessionResult.summary) {
      console.log(`    • ${line}`);
    }
  }
  console.log(`\n  Транскрипт: ${transcriptPath}`);
  console.log(`  Аудит:      ${auditPath}`);
  console.log(`${"═".repeat(80)}\n`);
}

main().catch((error) => {
  console.error("Симуляция завершилась ошибкой:", error);
  process.exit(1);
});
