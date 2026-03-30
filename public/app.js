const form = document.getElementById("chat-form");
const input = document.getElementById("message-input");
const messages = document.getElementById("messages");
const sendButton = document.getElementById("send-button");
const newChatButton = document.getElementById("new-chat-button");

function createSessionId() {
  return crypto.randomUUID();
}

function getOrCreateSessionId() {
  let sessionId = localStorage.getItem("bakaut_session_id");

  if (!sessionId) {
    sessionId = createSessionId();
    localStorage.setItem("bakaut_session_id", sessionId);
  }

  return sessionId;
}

let sessionId = getOrCreateSessionId();
let idleFollowUpTimer = null;
const IDLE_FOLLOW_UP_MS = 45000;

function clearIdleFollowUpTimer() {
  if (idleFollowUpTimer) {
    clearTimeout(idleFollowUpTimer);
    idleFollowUpTimer = null;
  }
}

async function requestIdleFollowUp() {
  clearIdleFollowUpTimer();

  if (input.value.trim()) {
    return;
  }

  try {
    const response = await fetch("/api/chat/follow-up", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionId, minIdleMs: IDLE_FOLLOW_UP_MS }),
    });
    const data = await response.json();

    if (!response.ok || !data.reply) {
      return;
    }

    addMessage(
      {
        text: data.reply,
        images: data.images || [],
        products: data.products || [],
      },
      "assistant",
    );
  } catch (_error) {
    // Silent: idle follow-up is best-effort and must not break the main chat flow.
  }
}

function scheduleIdleFollowUp() {
  clearIdleFollowUpTimer();

  if (input.value.trim()) {
    return;
  }

  idleFollowUpTimer = setTimeout(requestIdleFollowUp, IDLE_FOLLOW_UP_MS);
}

function cleanAssistantText(text) {
  if (!text) return "";

  return text
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/`{1,3}(.*?)`{1,3}/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function renderImages(container, images) {
  if (!Array.isArray(images) || images.length === 0) {
    return;
  }

  const gallery = document.createElement("div");
  gallery.className = "message-gallery";

  images.forEach((image) => {
    if (!image?.url) {
      return;
    }

    const card = document.createElement(image.itemUrl ? "a" : "div");
    card.className = "message-image-card";

    if (image.itemUrl) {
      card.href = image.itemUrl;
      card.target = "_blank";
      card.rel = "noopener noreferrer";
    }

    const img = document.createElement("img");
    img.className = "message-image";
    img.src = image.url;
    img.alt = image.alt || image.itemName || "Фото товара";
    img.loading = "lazy";

    const caption = document.createElement("div");
    caption.className = "message-image-caption";
    caption.textContent = image.itemName || image.alt || "Товар";

    card.appendChild(img);
    card.appendChild(caption);
    gallery.appendChild(card);
  });

  if (gallery.childElementCount > 0) {
    container.appendChild(gallery);
  }
}

function renderProducts(container, products) {
  if (!Array.isArray(products) || products.length === 0) {
    return;
  }

  const grid = document.createElement("div");
  grid.className = "product-grid";

  products.forEach((product) => {
    if (!product?.itemUrl) {
      return;
    }

    const card = document.createElement("a");
    card.className = "product-card";
    card.href = product.itemUrl;
    card.target = "_blank";
    card.rel = "noopener noreferrer";

    if (product.imageUrl) {
      const img = document.createElement("img");
      img.className = "product-card-image";
      img.src = product.imageUrl;
      img.alt = product.itemName || "Товар";
      img.loading = "lazy";
      card.appendChild(img);
    }

    const body = document.createElement("div");
    body.className = "product-card-body";

    const title = document.createElement("div");
    title.className = "product-card-title";
    title.textContent = product.itemName || "Товар";

    const price = document.createElement("div");
    price.className = "product-card-price";
    price.textContent = product.priceText || "Цена уточняется";

    const facts = document.createElement("div");
    facts.className = "product-card-facts";
    facts.textContent = Array.isArray(product.facts) ? product.facts.filter(Boolean).join(" • ") : "";

    const benefit = document.createElement("div");
    benefit.className = "product-card-benefit";
    benefit.textContent = product.benefit || "";

    body.appendChild(title);
    body.appendChild(price);
    if (facts.textContent) {
      body.appendChild(facts);
    }
    if (benefit.textContent) {
      body.appendChild(benefit);
    }

    card.appendChild(body);
    grid.appendChild(card);
  });

  if (grid.childElementCount > 0) {
    container.appendChild(grid);
  }
}

function addMessage(content, role) {
  const payload =
    typeof content === "string"
      ? {
          text: content,
          images: [],
          products: [],
        }
      : {
          text: content?.text || "",
          images: Array.isArray(content?.images) ? content.images : [],
          products: Array.isArray(content?.products) ? content.products : [],
        };

  const div = document.createElement("div");
  div.className = `message ${role}`;

  if (payload.text) {
    const text = document.createElement("div");
    text.className = "message-text";
    text.textContent = role === "assistant" ? cleanAssistantText(payload.text) : payload.text;
    div.appendChild(text);
  }

  if (role === "assistant") {
    renderProducts(div, payload.products);
    renderImages(div, payload.images);
  }

  messages.appendChild(div);
  messages.scrollTop = messages.scrollHeight;
  return div;
}

function resetChat() {
  clearIdleFollowUpTimer();
  localStorage.removeItem("bakaut_session_id");
  sessionId = getOrCreateSessionId();

  messages.innerHTML = "";
  addMessage("Здравствуйте! Я онлайн-консультант БАКАУТ. Чем могу помочь?", "assistant");
}

newChatButton.addEventListener("click", () => {
  resetChat();
});

input.addEventListener("input", () => {
  clearIdleFollowUpTimer();

  if (!input.value.trim()) {
    scheduleIdleFollowUp();
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const message = input.value.trim();

  if (!message) {
    return;
  }

  addMessage(message, "user");
  clearIdleFollowUpTimer();
  input.value = "";
  input.disabled = true;
  sendButton.disabled = true;

  const thinkingMessage = addMessage("Секунду, подбираю ответ...", "assistant");

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ message, sessionId }),
    });

    const data = await response.json();
    thinkingMessage.remove();

    if (!response.ok) {
      throw new Error(`${data.error || "Ошибка запроса"}${data.details ? ` (${data.details})` : ""}`);
    }

    addMessage(
      {
        text: data.reply || "Пустой ответ от сервера.",
        images: data.images || [],
        products: data.products || [],
      },
      "assistant",
    );
    scheduleIdleFollowUp();
  } catch (error) {
    thinkingMessage.remove();
    addMessage(`Ошибка: ${error.message || "Не удалось получить ответ от сервера."}`, "assistant");
  } finally {
    input.disabled = false;
    sendButton.disabled = false;
    input.focus();
  }
});
