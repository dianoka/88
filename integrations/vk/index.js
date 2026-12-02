const { VK } = require("vk-io");
const { secretMatches } = require("./config");
const { registerMessageHandlers } = require("./message-handler");
const { startOutboxWorker } = require("./outbox");

function createVkIntegration(app, config, db, services) {
  const vk = new VK({ token:config.groupAccessToken });
  registerMessageHandlers(vk, { db, services });

  app.post("/api/vk/callback", (req, res) => {
    const update = req.body;
    if (!update || typeof update !== "object" || Array.isArray(update) ||
        Number(update.group_id) !== config.groupId) {
      return res.status(403).type("text/plain").send("forbidden");
    }

    if (update.type === "confirmation") {
      return res.type("text/plain").send(config.confirmationToken);
    }

    if (!secretMatches(update.secret, config.callbackSecret)) {
      return res.status(403).type("text/plain").send("forbidden");
    }

    if (typeof update.event_id !== "string" || update.event_id.length < 1 || update.event_id.length > 128) {
      return res.status(400).type("text/plain").send("invalid event");
    }

    try {
      const inserted = db.prepare(`
        INSERT OR IGNORE INTO vk_callback_events (event_id,status)
        VALUES (?,'processing')
      `).run(update.event_id);
      if (!inserted.changes) return res.type("text/plain").send("ok");

      if (inserted.lastInsertRowid % 100 === 0) {
        db.prepare("DELETE FROM vk_callback_events WHERE received_at < datetime('now','-30 days')").run();
      }
      res.type("text/plain").send("ok");
      void vk.updates.handleWebhookUpdate(update).then(() => {
        db.prepare(`
          UPDATE vk_callback_events SET status='processed',finished_at=CURRENT_TIMESTAMP
          WHERE event_id=? AND status='processing'
        `).run(update.event_id);
      }).catch(error => {
        const code = Number.isInteger(error?.code) ? String(error.code) : "VK_UPDATE_ERROR";
        try {
          db.prepare(`
            UPDATE vk_callback_events
            SET status='failed',error_code=?,finished_at=CURRENT_TIMESTAMP
            WHERE event_id=? AND status='processing'
          `).run(code.slice(0, 40), update.event_id);
        } catch (persistenceError) {
          console.error("VK callback error state could not be persisted", {
            code:Number.isInteger(persistenceError?.code) ? persistenceError.code : "VK_CALLBACK_DB_ERROR"
          });
        }
        console.error("VK callback update failed", { code });
      });
    } catch (error) {
      console.error("VK callback persistence failed", {
        code:Number.isInteger(error?.code) ? error.code : "VK_CALLBACK_DB_ERROR"
      });
      return res.status(503).type("text/plain").send("temporarily unavailable");
    }
  });

  return { vk, stopOutboxWorker:startOutboxWorker(db, vk) };
}

module.exports = { createVkIntegration };
