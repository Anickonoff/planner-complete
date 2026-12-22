import { createEvent } from "../models/event.model.js";
import { config } from "../config/index.js";
import { toZonedTime } from "date-fns-tz";
import {
  addDays,
  addWeeks,
  isSameDay,
  isSameMonth,
  isSameWeek,
  parseISO,
  startOfDay,
  startOfWeek,
} from "date-fns";

export class EventValidationError extends Error {}

function validateTitle(title) {
  if (typeof title !== "string" || !title.trim()) {
    throw new EventValidationError("Укажите название события");
  }
}

function normalizeDate(value, pastMessage) {
  const text = typeof value === "string" ? value.trim() : "";
  const date = new Date(text);
  // Date can silently roll an invalid ISO calendar date into the next month.
  const calendarDate = text.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  if (Number.isNaN(date.getTime()) ||
      (calendarDate && Number.isNaN(parseISO(calendarDate).getTime()))) {
    throw new EventValidationError("Неверная дата события");
  }
  if (date.getTime() < Date.now()) throw new EventValidationError(pastMessage);
  return date.toISOString();
}

function chronological(a, b) {
  return new Date(a.event.eventDate) - new Date(b.event.eventDate);
}

export class EventsService {
  constructor(repository) {
    this.repository = repository;
  }

  async createEvent(input) {
    validateTitle(input?.title);
    const eventDate = normalizeDate(input.eventDate, "Нельзя создать событие в прошлом");
    const event = createEvent({ ...input, eventDate });

    await this.repository.save((store) => {
      store.events.push(event);
    });

    return event;
  }

  async getStatus() {
    const data = await this.repository.load();
    const events = data.events || [];

    if (events.length === 0) {
      return { count: 0, nextEvent: null };
    }

    const now = Date.now();
    const upcoming = events
      .filter(event => new Date(event.eventDate).getTime() >= now)
      .sort((a, b) => new Date(a.eventDate) - new Date(b.eventDate));

    if (upcoming.length === 0) {
      return { count: events.length, nextEvent: null };
    }

    return {
      count: events.length,
      nextEvent: upcoming[0],
    };
  }

  async getEventById(eventId) {
    const data = await this.repository.load();
    return data.events.find((e) => e.id === eventId) || null;
  }

  async deleteEventById(eventId) {
    let deletedEvent = null;

    await this.repository.save((store) => {
      const index = store.events.findIndex((e) => e.id === eventId);
      if (index === -1) {
        return;
      }
      deletedEvent = store.events[index];
      store.events.splice(index, 1);
    });

    return deletedEvent;
  }
  async getEventsForNextWeek() {
    const data = await this.repository.load();
    const events = data.events || [];

    const nowZoned = toZonedTime(new Date(), config.timeZone);

    const startOfNextWeek = startOfWeek(
      addWeeks(nowZoned, 1),
      { weekStartsOn: 1 }, // понедельник
    );

    return events
      .map((event) => ({
        event,
        zonedDate: toZonedTime(new Date(event.eventDate), config.timeZone),
      }))
      .filter(({ zonedDate }) => isSameWeek(zonedDate, startOfNextWeek, { weekStartsOn: 1 }))
      .sort(chronological)
      .map(({ event }) => event);
  }

  async getEventsForThisWeek() {
    const data = await this.repository.load();
    const events = data.events || [];

    const nowZoned = toZonedTime(new Date(), config.timeZone);
    const startOfThisWeek = startOfWeek(
      nowZoned,
      { weekStartsOn: 1 }, // понедельник
    );

    return events
      .map((event) => ({
        event,
        zonedDate: toZonedTime(new Date(event.eventDate), config.timeZone),
      }))
      .filter(({ zonedDate }) => isSameWeek(zonedDate, startOfThisWeek, { weekStartsOn: 1 }))
      .sort(chronological)
      .map(({ event }) => event);
  }

  async getEventsForThisMonth() {
    const data = await this.repository.load();
    const events = data.events || [];

    const nowZoned = toZonedTime(new Date(), config.timeZone);

    return events
      .map((event) => ({
        event,
        zonedDate: toZonedTime(new Date(event.eventDate), config.timeZone),
      }))
      .filter(({ zonedDate }) => isSameMonth(zonedDate, nowZoned))
      .sort(chronological)
      .map(({ event }) => event);
  }

  async getEventsForToday() {
    const data = await this.repository.load();
    const events = data.events || [];

    const todayZoned = toZonedTime(new Date(), config.timeZone);

    return events
      .map((event) => ({
        event,
        zonedDate: toZonedTime(new Date(event.eventDate), config.timeZone),
      }))
      .filter(({ zonedDate }) => isSameDay(zonedDate, todayZoned))
      .sort(chronological)
      .map(({ event }) => event);
  }

  async getEventsForTomorrow() {
    const data = await this.repository.load();
    const events = data.events || [];

    const todayZoned = toZonedTime(new Date(), config.timeZone);
    const tomorrowZoned = addDays(todayZoned, 1);

    return events
      .map((event) => ({
        event,
        zonedDate: toZonedTime(new Date(event.eventDate), config.timeZone),
      }))
      .filter(({ zonedDate }) => isSameDay(zonedDate, tomorrowZoned))
      .sort(chronological)
      .map(({ event }) => event);
  }

  async getAll() {
    const data = await this.repository.load();
    return data.events;
  }

  async autoCompleteDueEvents(now = new Date()) {
    const nowZoned = toZonedTime(now, config.timeZone);
    let updatedCount = 0;

    await this.repository.save((store) => {
      for (const event of store.events || []) {
        if (event.status !== "planned") {
          continue;
        }

        const date = new Date(event.eventDate);
        const isDue = event.hasTime
          ? date <= now
          : startOfDay(addDays(toZonedTime(date, config.timeZone), 1)) <= nowZoned;

        if (!isDue) {
          continue;
        }

        event.status = "completed";
        updatedCount += 1;
      }
    });

    return updatedCount;
  }

  async updateEvent(id, patch) {
    let updated = null;

    await this.repository.save((store) => {
      const event = store.events.find((e) => e.id === id);
      if (!event) return;

      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw new EventValidationError("Неверные данные события");
      }
      if (Object.hasOwn(patch, "title")) validateTitle(patch.title);
      if (Object.hasOwn(patch, "eventDate")) {
        event.eventDate = normalizeDate(patch.eventDate, "Нельзя установить дату события в прошлом");
      }

      // --- обновление остальных полей ---
      if (patch.title !== undefined) {
        event.title = patch.title;
      }

      if (patch.description !== undefined) {
        event.description = patch.description;
      }

      if (patch.hasTime !== undefined) {
        event.hasTime = patch.hasTime;
      }

      // if (patch.completed !== undefined) {
      //   event.completed = patch.completed;
      // }

      if (patch.status !== undefined) {
        event.status = patch.status;
      }

      updated = event;
    });

    return updated;
  }
}
