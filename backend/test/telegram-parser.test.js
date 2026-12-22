import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTelegramMessage } from "../src/api/telegram/parser.js";
import { config } from "../src/config/index.js";

for (const [date, year] of [
  ["31.02", 2024],
  ["29.02", 2025],
  ["31.04", 2024],
  ["00.12", 2024],
]) {
  test(`отклоняет дату ${date} в ${year} году`, (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date(year, 5, 15, 12) });

    assert.deepEqual(parseTelegramMessage(`${date} Встреча`), {
      error: "Неверная дата",
    });
  });
}

test("принимает 29 февраля високосного года", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2024, 5, 15, 12) });
  const originalTimeZone = config.timeZone;
  t.after(() => {
    config.timeZone = originalTimeZone;
  });
  config.timeZone = "UTC";

  assert.deepEqual(parseTelegramMessage("29.02 9:30 Встреча Обсудить планы"), {
    eventDate: "2024-02-29T09:30:00.000Z",
    title: "Встреча",
    description: "Обсудить планы",
    hasTime: true,
    hasExplicitYear: false,
  });
});

test("предлагает следующий год только в пределах 90 календарных дней", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-20T12:00:00Z") });
  const originalTimeZone = config.timeZone;
  t.after(() => {
    config.timeZone = originalTimeZone;
  });
  config.timeZone = "UTC";

  assert.deepEqual(parseTelegramMessage("15.01 10:00 Врач"), {
    suggestedDate: "15.01.2027",
  });
  assert.deepEqual(parseTelegramMessage("18.02 Встреча"), {
    suggestedDate: "18.02.2027",
  });
  assert.equal(parseTelegramMessage("19.02 Встреча").suggestedDate, undefined);
  assert.equal(parseTelegramMessage("19.11 Встреча").suggestedDate, undefined);
  assert.equal(parseTelegramMessage("25.11 Встреча").suggestedDate, undefined);
});

test("предлагает 29 февраля следующего года только в пределах окна", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-11-30T12:00:00Z") });
  const originalTimeZone = config.timeZone;
  t.after(() => {
    config.timeZone = originalTimeZone;
  });
  config.timeZone = "UTC";

  assert.deepEqual(parseTelegramMessage("29.02 Встреча"), { error: "Неверная дата" });
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  assert.deepEqual(parseTelegramMessage("29.02 Встреча"), { suggestedDate: "29.02.2028" });
  assert.deepEqual(parseTelegramMessage("29.02.2027 Встреча"), { error: "Неверная дата" });
  assert.deepEqual(parseTelegramMessage("30.02 Встреча"), { error: "Неверная дата" });
});

test("использует явно указанный год и проверяет високосные даты", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-20T12:00:00Z") });
  const originalTimeZone = config.timeZone;
  t.after(() => {
    config.timeZone = originalTimeZone;
  });
  config.timeZone = "UTC";

  const event = {
    eventDate: "2027-01-15T10:00:00.000Z",
    title: "Врач",
    description: "Плановый осмотр",
    hasTime: true,
    hasExplicitYear: true,
  };
  assert.deepEqual(parseTelegramMessage("15.1.27 10:00 Врач Плановый осмотр"), event);
  assert.deepEqual(parseTelegramMessage("15.01.2027 10:00 Врач Плановый осмотр"), event);
  assert.equal(parseTelegramMessage("15.01.26 Врач").eventDate, "2026-01-15T00:00:00.000Z");
  assert.equal(parseTelegramMessage("29.02.28 Встреча").eventDate, "2028-02-29T00:00:00.000Z");
  assert.deepEqual(parseTelegramMessage("29.02.2027 Встреча"), { error: "Неверная дата" });
});

test("отклоняет год 0000 и сохраняет ведущие нули в допустимых годах", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("0008-12-15T12:00:00Z") });
  const originalTimeZone = config.timeZone;
  t.after(() => {
    config.timeZone = originalTimeZone;
  });
  config.timeZone = "UTC";

  assert.deepEqual(parseTelegramMessage("29.02.0000 Встреча"), { error: "Неверная дата" });
  assert.equal(parseTelegramMessage("29.02.0004 Встреча").eventDate, "0004-02-29T00:00:00.000Z");
  assert.equal(parseTelegramMessage("15.01.0099 Встреча").eventDate, "0099-01-15T00:00:00.000Z");
  assert.deepEqual(parseTelegramMessage("15.01 Встреча"), { suggestedDate: "15.01.0009" });
});

test("определяет текущий год в часовом поясе приложения", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-01T02:00:00Z") });
  const originalTimeZone = config.timeZone;
  t.after(() => {
    config.timeZone = originalTimeZone;
  });
  config.timeZone = "America/Los_Angeles";

  assert.deepEqual(parseTelegramMessage("1.1 Встреча"), { suggestedDate: "01.01.2027" });
  assert.equal(parseTelegramMessage("31.12 20:00 Встреча").eventDate, "2027-01-01T04:00:00.000Z");
});
