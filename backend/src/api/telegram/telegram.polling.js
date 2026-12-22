import { telegramRequest } from "./telegram.client.js";
import { parseTelegramMessage } from "./parser.js";
import { metrics } from "../../utils/metrics.js";
import { EventsService, EventValidationError } from "../../services/events.service.js";
import { EventsRepository } from "../../repositories/events.repository.js";
import { formatEventDateForUser } from "../../utils/date.js";
import { config } from "../../config/index.js";
import { logger } from "../../utils/logger.js";
import { handleTelegramCommand, sendReply } from "./telegram.commands.js";
import { ensureDataStore, updateDataStore } from "../../utils/data-store.js";

export class TelegramPolling {
  constructor({ token, dataFile, interval, allowedChatId = null }) {
    this.token = token;
    this.dataFile = dataFile;
    this.interval = interval;
    this.allowedChatId = allowedChatId;
    this.offset = 0;
    this.running = false;
    this.timer = null;
    this.eventsService = new EventsService(new EventsRepository(this.dataFile));
  }

  async loadOffset() {
    const json = await ensureDataStore(this.dataFile);
    this.offset = json.meta?.telegramOffset || 0;
    metrics.setTelegramOffset(this.offset);
  }

  async saveOffset() {
    await updateDataStore(this.dataFile, (json) => {
      json.meta.telegramOffset = this.offset;
    });
    metrics.setTelegramOffset(this.offset);
  }

  async pollOnce() {
    try {
      const updates = await telegramRequest(this.token, "getUpdates", {
        timeout: 30,
        offset: this.offset,
      });

      for (const update of updates) {
        metrics.incTelegramUpdates();
        await this.processMessage(update.message);
        this.offset = update.update_id + 1;
        await this.saveOffset();
      }
    } catch (err) {
      metrics.incTelegramErrors();
      logger.error("Telegram polling error", {
        error: err,
      });
    }
  }

  async processMessage(msg) {
    if (!msg?.text) return;
    const chatId = msg.chat.id;
    if (this.allowedChatId !== null && chatId !== this.allowedChatId) return;

    const text = msg.text.trim();
    if (text.startsWith("/")) {
      const handled = await handleTelegramCommand({
        text, chatId, token: this.token, eventsService: this.eventsService, dataFile: this.dataFile,
      });
      if (handled) return;
    }

    const reply = text => sendReply(this.token, { chat_id: chatId, text });
    const parsed = parseTelegramMessage(msg.text);
    if (parsed.error || parsed.suggestedDate) {
      return reply(parsed.suggestedDate
        ? `Имели в виду ${parsed.suggestedDate}? Укажите эту дату в начале сообщения и отправьте его снова.`
        : `Ошибка: ${parsed.error}`);
    }

    const { hasExplicitYear, ...eventInput } = parsed;
    let event;
    try {
      event = await this.eventsService.createEvent({ ...eventInput, chatId });
    } catch (err) {
      if (!(err instanceof EventValidationError)) throw err;
      if (err.message === "Нельзя создать событие в прошлом") {
        return reply(hasExplicitYear
          ? "⚠️ Нельзя создать событие в прошлом. Проверьте дату."
          : "⚠️ Нельзя создать событие в прошлом. Проверьте дату или укажите год явно.");
      }
      return reply(`Ошибка: ${err.message}`);
    }

    const dateText = formatEventDateForUser(event, config.timeZone);
    return reply(`📌 Событие создано\n\n${event.title}\n${dateText}`);
  }

  async start() {
    if (this.running) return;
    this.running = true;
    logger.info("Telegram polling started");

    await this.loadOffset();

    const loop = async () => {
      if (!this.running) return;
      await this.pollOnce();
      this.timer = setTimeout(loop, this.interval);
    };

    loop();
  }

  async stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    await this.saveOffset();
  }
}
