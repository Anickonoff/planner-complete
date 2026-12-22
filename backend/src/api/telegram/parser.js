import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { config } from "../../config/index.js";

const NEXT_YEAR_WINDOW_DAYS = 90;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function parseTelegramMessage(text) {
  if (!text) {
    return { error: "Пустое сообщение" };
  }

  // Формат: ДД.ММ[.ГГ или .ГГГГ] [ЧЧ:ММ] Название [Описание]
  const parts = text.trim().split(/\s+/);
  const dateMatch = parts[0]?.match(/^(\d{1,2})\.(\d{1,2})(?:\.(\d{2}|\d{4}))?$/);

  if (!dateMatch) {
    return {
      error: "Неверный формат даты. Используй ДД.ММ, ДД.ММ.ГГ или ДД.ММ.ГГГГ",
    };
  }

  const day = dateMatch[1].padStart(2, "0");
  const month = dateMatch[2].padStart(2, "0");
  const explicitYear = dateMatch[3];

  let cursor = 1;
  let hours = 0;
  let minutes = 0;
  let hasTime = false;

  const timeMatch = parts[cursor]?.match(/^(\d{1,2}):(\d{2})$/);
  if (timeMatch) {
    hours = Number(timeMatch[1]);
    minutes = Number(timeMatch[2]);
    hasTime = true;

    if (hours > 23 || minutes > 59) {
      return { error: "Неверное время" };
    }

    cursor++;
  }

  const title = parts[cursor];
  if (!title) {
    return { error: "Не указано название события" };
  }

  const description = parts.slice(cursor + 1).join(" ");
  const today = formatInTimeZone(new Date(), config.timeZone, "yyyy-MM-dd");
  const currentYear = today.slice(0, 4);
  const year =
    explicitYear?.length === 2 ? `20${explicitYear}` : (explicitYear ?? currentYear);
  const date = `${year}-${month}-${day}`;

  if (!explicitYear && date < today && currentYear !== "9999") {
    const nextYear = String(Number(currentYear) + 1).padStart(4, "0");
    const nextDate = new Date(`${nextYear}-${month}-${day}`);
    // Сравниваем календарные дни без поправок на переходы летнего времени.
    const daysUntilNextDate = (nextDate.getTime() - Date.parse(today)) / MS_PER_DAY;
    if (
      daysUntilNextDate > 0 &&
      daysUntilNextDate <= NEXT_YEAR_WINDOW_DAYS &&
      nextDate.getUTCDate() === Number(day)
    ) {
      return { suggestedDate: `${day}.${month}.${nextYear}` };
    }
  }

  if (year === "0000" || new Date(date).getUTCDate() !== Number(day)) {
    return { error: "Неверная дата" };
  }

  const time = `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
  const utcDate = fromZonedTime(`${date}T${time}:00`, config.timeZone);

  return {
    eventDate: utcDate.toISOString(),
    title,
    description,
    hasTime,
    hasExplicitYear: Boolean(explicitYear),
  };
}
