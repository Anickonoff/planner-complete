import express from "express";
import { EventValidationError } from "../../services/events.service.js";

function handle(action) {
  return async (req, res) => {
    try {
      await action(req, res);
    } catch (error) {
      if (error instanceof EventValidationError) {
        return res.status(400).json({ error: error.message });
      }
      res.status(500).json({ error: "Internal server error" });
    }
  };
}

export function createEventsRouter(eventsService) {
  const router = express.Router();

  router.get("/", handle(async (req, res) => {
    const events = await eventsService.getAll();
    res.json({ events });
  }));

  router.get("/:id", handle(async (req, res) => {
    const event = await eventsService.getEventById(req.params.id);
    if (!event) {
      return res.status(404).json({ error: "Not found" });
    }
    res.json({ event });
  }));

  router.post("/", handle(async (req, res) => {
    const event = await eventsService.createEvent(req.body);
    res.status(201).json({ event });
  }));

  router.put("/:id", handle(async (req, res) => {
    const event = await eventsService.updateEvent(req.params.id, req.body);
    if (!event) {
      return res.status(404).json({ error: "Not found" });
    }
    res.json({ event });
  }));

  router.delete("/:id", handle(async (req, res) => {
    const deleted = await eventsService.deleteEventById(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: "Not found" });
    }
    res.json({ ok: true });
  }));

  return router;
}
