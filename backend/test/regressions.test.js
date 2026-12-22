import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import cron from "node-cron";

const root = await fs.mkdtemp(fileURLToPath(new URL("./fixture-", import.meta.url)));
after(() => fs.rm(root, { recursive: true, force: true }));
Object.assign(process.env, {
  LOG_DIR: root, BACKUP_DIR: root, DATA_FILE_PATH: `${root}/store.json`,
  TG_BOT_TOKEN: "test", TG_PROXY_URL: "", TELEGRAM_ALLOWED_CHAT_ID: "42",
  APP_TIMEZONE: "UTC",
});
let request;
globalThis.testTelegram = (...args) => request(...args);
const hooks = registerHooks({
  load(url, context, next) {
    if (url.endsWith("/telegram.client.js")) {
      return { shortCircuit: true, format: "module", source: "export const telegramRequest = globalThis.testTelegram;" };
    }
    return next(url, context);
  },
});
const { TelegramPolling } = await import("../src/api/telegram/telegram.polling.js");
const { RemindersJob } = await import("../src/jobs/reminders.job.js");
hooks.deregister();
const { config } = await import("../src/config/index.js");
const { logger } = await import("../src/utils/logger.js");
const { ensureDataStore } = await import("../src/utils/data-store.js");
const { EventsService } = await import("../src/services/events.service.js");
const { createEventsRouter } = await import("../src/api/http/events.routes.js");

function fixture(t, now = "2026-01-11T12:00Z", zone = "UTC") {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(now) });
  config.timeZone = zone;
  config.telegram.allowedChatId = 42;
  t.mock.method(logger, "error", () => {});
  t.mock.method(logger, "warn", () => {});
  return `${root}/${t.name}.json`;
}

function memory(events = []) {
  const store = { events };
  return new EventsService({ load: async () => store, save: async fn => fn(store) });
}

test("Monday to Sunday", async t => {
  fixture(t, "2026-01-12T12:00Z");
  const service = memory([11, 18, 25].map(day => ({ eventDate: `2026-01-${day}T12:00Z`, day })));
  assert.deepEqual((await service.getEventsForThisWeek()).map(e => e.day), [18]);
  assert.deepEqual((await service.getEventsForNextWeek()).map(e => e.day), [25]);
});

test("DST fold", async t => {
  fixture(t, "2026-11-01T08:30Z", "America/Los_Angeles");
  const service = memory();
  const input = { title: "PST", eventDate: "2026-11-01T09:15Z", hasTime: true };
  const event = await service.createEvent(input);
  await service.updateEvent(event.id, { eventDate: input.eventDate });
  assert.equal((await service.getStatus()).nextEvent, event);
  const earlier = await service.createEvent({ ...input, eventDate: "2026-11-01T08:45Z" });
  assert.equal((await service.getStatus()).nextEvent, earlier);
  assert.deepEqual(await service.getEventsForToday(), [earlier, event]);
  const day = await service.createEvent({ ...input, hasTime: false, eventDate: "2026-11-01T12:00Z" });
  assert.equal(await service.autoCompleteDueEvents(), 0);
  assert.equal(await service.autoCompleteDueEvents(new Date("2026-11-01T13:00Z")), 2);
  assert.equal(day.status, "planned");
  assert.equal(await service.autoCompleteDueEvents(new Date("2026-11-02T08:00Z")), 1);
});

async function route(service, method, body) {
  const layer = createEventsRouter(service).stack.find(l => l.route.methods[method] &&
    (method !== "get" || l.route.path === body));
  const res = {
    code: 200,
    status(code) { this.code = code; return this; },
    json(value) { this.value = value; },
  };
  await layer.route.stack[0].handle({ params: { id: "x" }, body }, res);
  return res;
}

test("validation and normalization", async t => {
  fixture(t);
  const valid = { title: "ok", eventDate: "2026-04-04T13:00:00+03:00" };
  const events = [{ id: "x", ...valid }];
  const service = memory(events);
  for (const body of [{ title: "ok" }, { eventDate: valid.eventDate }]) {
    assert.equal((await route(service, "post", body)).code, 400);
  }
  for (const patch of [
    ...[null, "", false, "bad", "2025-01-01", "2026-02-30"].map(eventDate => ({ eventDate })),
    ...[null, "", "  ", 42].map(title => ({ title })),
  ]) {
    assert.equal((await route(service, "post", { ...valid, ...patch })).code, 400);
    assert.equal((await route(service, "put", patch)).code, 400);
    assert.deepEqual(events, [{ id: "x", ...valid }]);
  }
  for (const method of ["post", "put"]) {
    const result = await route(service, method, valid);
    assert.equal(result.value.event.eventDate, "2026-04-04T10:00:00.000Z");
  }
  assert.equal((await route(service, "put", { title: "new" })).value.event.title, "new");
});

test("HTTP errors", async t => {
  fixture(t);
  const fail = async () => { throw Error("private"); };
  const service = new EventsService({ load: fail, save: fail });
  const valid = { title: "ok", eventDate: "2099-01-01" };
  for (const [method, body] of [["get", "/"], ["get", "/:id"], ["post", valid], ["put", valid], ["delete"]]) {
    const result = await route(service, method, body);
    assert.equal(result.code, 500);
    assert.doesNotMatch(JSON.stringify(result.value), /private/);
    if (method !== "post" && body !== "/") assert.equal((await route(memory(), method, body)).code, 404);
  }
});

test("restore", async t => {
  const dataFile = fixture(t);
  const events = [{ id: "saved" }];
  config.backupDir = `${root}/restore`;
  await fs.mkdir(config.backupDir);
  await fs.writeFile(`${config.backupDir}/events-test.json`, JSON.stringify({ events }));
  for (const raw of ["", "  \n", "null", "[]", "false"]) {
    await fs.writeFile(dataFile, raw);
    assert.deepEqual((await ensureDataStore(dataFile)).events, events);
    assert.equal(JSON.parse(await fs.readFile(dataFile)).meta.telegramOffset, 0);
  }
  await fs.writeFile(dataFile, "{");
  assert.deepEqual(await new RemindersJob({ dataFile }).loadEvents(), events);
});

test("cron", async t => {
  fixture(t, undefined, "America/Los_Angeles");
  const schedule = t.mock.method(cron, "schedule", () => ({}));
  const fail = async () => { throw Error("synthetic"); };
  const job = new RemindersJob({ eventsService: { autoCompleteDueEvents: fail } });
  job.loadEvents = fail;
  job.start();
  assert.equal(schedule.mock.callCount(), 3);
  for (const { arguments: [spec, callback, options] } of schedule.mock.calls) {
    if (spec.startsWith("0 9")) assert.equal(options.timezone, config.timeZone);
    await callback();
  }
  assert.equal(logger.error.mock.callCount(), 3);
});

test("weekly digest DST fall-back", async t => {
  const dataFile = fixture(t, "2026-10-19T16:00:00Z", "America/Los_Angeles");
  const events = [
    { id: "e2", title: "Second", chatId: 7, hasTime: true, eventDate: "2026-11-01T09:15:00Z" },
    { id: "e1", title: "First", chatId: 7, hasTime: true, eventDate: "2026-11-01T08:30:00Z" },
  ];
  await fs.writeFile(dataFile, JSON.stringify({ events }));
  const job = new RemindersJob({ dataFile });
  const calls = [];
  job.send = async (chatId, text) => calls.push({ chatId, text });
  await job.remindWeek();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].chatId, 7);
  assert.deepEqual(calls[0].text.match(/id: e\d/g), ["id: e1", "id: e2"]);
});

for (const method of ["remindTomorrow", "remindWeek"]) {
  for (const fallback of [42, null, NaN, 0]) {
    test(`${method} ${fallback}`, async t => {
      const dataFile = fixture(t);
      config.telegram.allowedChatId = fallback;
      const events = [7, undefined, -8, 42].map((chatId, i) => ({
        id: `${i}`, chatId, title: `Title${i}`, eventDate: "2026-01-12T14:00Z",
      }));
      await fs.writeFile(dataFile, JSON.stringify({ events }));
      const job = new RemindersJob({ dataFile });
      const calls = [];
      job.send = async (id, text) => {
        calls.push([id, text.match(/Title\d/g)]);
        if (id === 7) throw Error("send");
      };
      await job[method]();
      const expected = [[7, ["Title0"]], [-8, ["Title2"]], [42, ["Title3"]]];
      if (fallback) {
        if (method === "remindWeek") expected[2][1].unshift("Title1");
        else expected.push([42, ["Title1"]]);
      } else assert.ok(logger.warn.mock.callCount());
      assert.deepEqual(calls.sort(), expected.sort());
      assert.equal(logger.error.mock.callCount(), 1);
      const keys = Object.keys((await ensureDataStore(dataFile)).meta.sentReminders);
      assert.deepEqual(keys.map(k => k.split(":")[1]).sort(), fallback ? ["1", "2", "3"] : ["2", "3"]);
    });
  }
}

function polling(t, texts, failReply = false) {
  const dataFile = fixture(t);
  config.backupDir = `${root}/polling`;
  const updates = texts.map((text, i) => ({
    update_id: i + 1, message: { text, chat: { id: text === "ignored" ? 9 : 42 } },
  }));
  const replies = [];
  request = async (_, method, payload) => {
    if (method === "getUpdates") return updates.filter(u => u.update_id >= payload.offset);
    replies.push(payload);
    if (failReply) throw Error("reply");
  };
  const options = { dataFile, allowedChatId: config.telegram.allowedChatId };
  return { bot: new TelegramPolling(options), options, replies };
}

test("filter", async t => {
  const source = await fs.readFile(new URL("../src/server.js", import.meta.url), "utf8");
  assert.match(source, /new TelegramPolling\(\{[^}]*allowedChatId:\s*config\.telegram\.allowedChatId/);
  const { bot, replies } = polling(t, ["/help", "ignored", null]);
  await bot.pollOnce();
  assert.deepEqual(replies.map(r => r.chat_id), [42]);
  assert.equal((await ensureDataStore(bot.dataFile)).meta.telegramOffset, 4);
});

test("reply failure and restart", async t => {
  const { bot, options, replies } = polling(t, ["12.01.2026 First", "13.01.2026 Second"], true);
  await bot.pollOnce();
  const restarted = new TelegramPolling(options);
  await restarted.loadOffset();
  assert.equal(restarted.offset, 3);
  await restarted.pollOnce();
  assert.deepEqual((await restarted.eventsService.getAll()).map(e => e.title), ["First", "Second"]);
  assert.equal(replies.length, 2);
  assert.equal(logger.error.mock.callCount(), 2);
});

test("execution failure", async t => {
  const { bot } = polling(t, ["bad", "01.01.2026 Past", "12.01.2026 First", "/help"]);
  bot.eventsService.repository.save = async () => { throw Error("storage"); };
  await bot.pollOnce();
  assert.equal(bot.offset, 3);
  assert.equal((await ensureDataStore(bot.dataFile)).meta.telegramOffset, 3);
});

test("command execution failure", async t => {
  const { bot, replies } = polling(t, ["/delete x", "/confirm x", "/help"]);
  bot.eventsService = memory([{ id: "x", title: "test", eventDate: "2026-01-12" }]);
  bot.eventsService.repository.save = async () => { throw Error("storage"); };
  await bot.pollOnce();
  const { meta } = await ensureDataStore(bot.dataFile);
  assert.equal(meta.telegramOffset, 2);
  assert.equal(bot.offset, 2);
  assert.equal(meta.pendingDeletes.x.chatId, 42);
  assert.equal(replies.length, 1);
});

test("delete and confirm boundaries", async t => {
  const { bot, replies } = polling(t, ["/deleteMore x", "/delete x y", "/delete x", "/confirmation x", "/confirm x y", "/confirm x", "/help"], true);
  const event = { id: "x", title: "test", eventDate: "2026-01-12" };
  bot.eventsService = memory([event]);
  const changes = [];
  const original = request;
  request = async (...args) => {
    if (args[1] === "sendMessage") {
      const store = await ensureDataStore(bot.dataFile);
      changes.push([Boolean(store.meta.pendingDeletes.x), !!await bot.eventsService.getEventById("x")]);
    }
    return original(...args);
  };
  await bot.pollOnce();
  assert.deepEqual(changes, [[false,true],[false,true],[true,true],[true,true],[true,true],[false,false],[false,false]]);
  assert.match(replies[5].text, /удалено/);
  assert.equal((await ensureDataStore(bot.dataFile)).meta.telegramOffset, 8);
});
