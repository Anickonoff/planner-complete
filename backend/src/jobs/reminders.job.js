import cron from "node-cron";
import { ensureDataStore } from "../utils/data-store.js";
import { logger } from "../utils/logger.js";
import { telegramRequest } from "../api/telegram/telegram.client.js";
import { formatEventDateForUser } from "../utils/date.js";
import { config } from "../config/index.js";
import { toZonedTime } from "date-fns-tz";
import { isSameDay, addDays, format, startOfWeek, addWeeks } from "date-fns";
import { wasReminderSent, markReminderSent } from "../utils/reminderDedup.js";

export class RemindersJob {
  constructor({ dataFile, telegramToken, eventsService }) {
    this.dataFile = dataFile;
    this.telegramToken = telegramToken;
    this.eventsService = eventsService;
    this.tasks = [];
  }

  async loadEvents() {
    return (await ensureDataStore(this.dataFile)).events;
  }

  async send(chatId, text) {
    await telegramRequest(this.telegramToken, "sendMessage", {
      chat_id: chatId,
      text,
    });
  }

  start() {
    const schedule = (expression, action, options) => {
      this.tasks.push(cron.schedule(expression, async () => {
        try {
          await action();
        } catch (error) {
          logger.error("Scheduled job failed", { expression, error });
        }
      }, options));
    };
    if (this.eventsService) {
      schedule("*/5 * * * *", () => this.eventsService.autoCompleteDueEvents());
    }
    schedule("0 9 * * *", () => this.remindTomorrow(), { timezone: config.timeZone });
    schedule("0 9 * * 1", () => this.remindWeek(), { timezone: config.timeZone });
  }

  stop() {
    for (const task of this.tasks) {
      task.stop();
    }
  }

  async deliver(chatId, text, keys) {
    try {
      await this.send(chatId, text);
    } catch (error) {
      logger.error("Reminder delivery failed", { chatId, error });
      return;
    }
    for (const key of keys) await markReminderSent(this.dataFile, key);
  }

  async remindTomorrow() {
    const events = await this.loadEvents();

    const nowZoned = toZonedTime(new Date(), config.timeZone);
    const tomorrowZoned = addDays(nowZoned, 1);
    const reminderDate = format(tomorrowZoned, "yyyy-MM-dd");

    for (const event of events) {
      const eventZoned = toZonedTime(
        new Date(event.eventDate),
        config.timeZone
      );

      if (!isSameDay(eventZoned, tomorrowZoned)) {
        continue;
      }

      const dedupKey = buildDedupKey("tomorrow", event.id, reminderDate);

      if (await wasReminderSent(this.dataFile, dedupKey)) {
        continue;
      }

      const chatId = recipient(event);
      if (chatId === null) continue;
      const dateText = formatEventDateForUser(event, config.timeZone);

      await this.deliver(
        chatId,
        `⏰ Напоминание\n\n` + `Завтра:\n` + `${event.title}\n` + `${dateText}`,
        [dedupKey]
      );
    }
  }

  async remindWeek() {
    const events = await this.loadEvents();
    const nowZoned = toZonedTime(new Date(), config.timeZone);

    // Начало следующей недели (понедельник)
    const startOfNextWeek = startOfWeek(
      addWeeks(nowZoned, 1),
      { weekStartsOn: 1 } // понедельник
    );
    const reminderDate = format(startOfNextWeek, "yyyy-MM-dd");
    const endOfNextWeek = addWeeks(startOfNextWeek, 1);

    const groups = new Map();

    for (const event of events) {
      const eventZoned = toZonedTime(
        new Date(event.eventDate),
        config.timeZone
      );

      if (eventZoned < startOfNextWeek || eventZoned >= endOfNextWeek) {
        continue;
      }

      const dedupKey = buildDedupKey("week", event.id, reminderDate);

      if (await wasReminderSent(this.dataFile, dedupKey)) {
        continue;
      }

      const chatId = recipient(event);
      if (chatId === null) continue;
      if (!groups.has(chatId)) groups.set(chatId, []);
      groups.get(chatId).push({
        event,
        zonedDate: eventZoned,
        dedupKey,
      });
    }

    for (const [chatId, weekEvents] of groups) {
      weekEvents.sort((a, b) => new Date(a.event.eventDate) - new Date(b.event.eventDate));
      const text =
        "📅 События на следующую неделю:\n\n" +
        weekEvents
          .map(({ event }) => {
            const dateText = formatEventDateForUser(event, config.timeZone);
            return `• ${dateText} — ${event.title}\n id: ${event.id}`;
          })
          .join("\n");
      await this.deliver(chatId, text, weekEvents.map(item => item.dedupKey));
    }
  }
}

function recipient(event) {
  const address = typeof event.chatId === "string" ? event.chatId.trim() : event.chatId;
  if (typeof address === "string" && address.startsWith("@")) return address;
  const id = address == null || address === ""
    ? config.telegram.allowedChatId
    : typeof address === "string" && /^-?\d+$/.test(address) ? Number(address) : address;
  if (Number.isSafeInteger(id) && id !== 0) return id;
  logger.warn("Skipping reminder without recipient", { eventId: event.id });
  return null;
}

function buildDedupKey(type, eventId, date) {
  return `${type}:${eventId}:${date}`;
}
