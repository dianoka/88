const { mainMenuKeyboard } = require("./keyboard");

function enqueueActivity(db, activityId, message, source, homeId) {
  if (source === "vk") return;
  const notification = String(message).slice(0, 800);
  const notificationText = `${notification}\n\nЧто дальше? Выберите действие ниже.`;
  const links = db.prepare("SELECT vk_user_id FROM vk_links WHERE active_home_id=?").all(homeId);
  links.forEach(link => {
    const previous = db.prepare(`
      SELECT message,status,created_at FROM vk_outbox
      WHERE vk_user_id=? AND home_id=? ORDER BY id DESC LIMIT 1
    `).get(link.vk_user_id,homeId);
    if (previous?.message === notificationText && previous.status !== "failed" &&
        db.prepare("SELECT 1 FROM vk_outbox WHERE vk_user_id=? AND home_id=? AND message=? AND created_at>=datetime('now','-30 seconds') LIMIT 1")
          .get(link.vk_user_id,homeId,notificationText)) return;
    enqueueMessage(
      db,
      link.vk_user_id,
      `activity:${activityId}:vk:${link.vk_user_id}`,
      notificationText,
      mainMenuKeyboard(),
      homeId
    );
  });
}

function enqueueMessage(db, vkUserId, dedupeKey, message, keyboard, homeId = null) {
  db.prepare(`
    INSERT OR IGNORE INTO vk_outbox (vk_user_id,home_id,dedupe_key,message,keyboard)
    VALUES (?,?,?,?,?)
  `).run(
    Number(vkUserId),
    homeId,
    String(dedupeKey).slice(0, 180),
    String(message).slice(0, 900),
    keyboard ? (typeof keyboard === "string" ? keyboard : keyboard.toString()) : null
  );
}

async function deliverPending(db, vk, options = {}) {
  const now = options.now ?? Date.now();
  const batchSize = options.batchSize ?? 20;
  const rows = db.prepare(`
    SELECT id,vk_user_id,message,keyboard,attempts
    FROM vk_outbox
    WHERE status='pending' AND next_attempt_at<=?
    ORDER BY id LIMIT ?
  `).all(now, batchSize);

  for (const row of rows) {
    try {
      await vk.api.messages.send({
        peer_id:row.vk_user_id,
        random_id:row.id,
        message:row.message,
        ...(row.keyboard ? { keyboard:row.keyboard } : {})
      });
      db.prepare(`
        UPDATE vk_outbox SET status='sent',sent_at=CURRENT_TIMESTAMP,last_error_code=NULL
        WHERE id=? AND status='pending'
      `).run(row.id);
    } catch (error) {
      const attempts = row.attempts + 1;
      const status = attempts >= 8 ? "failed" : "pending";
      const delay = Math.min(30000 * (2 ** Math.min(attempts - 1, 7)), 3600000);
      const code = Number.isInteger(error?.code) ? String(error.code) : "VK_API_ERROR";
      db.prepare(`
        UPDATE vk_outbox
        SET status=?,attempts=?,next_attempt_at=?,last_error_code=?
        WHERE id=? AND status='pending'
      `).run(status, attempts, now + delay, code.slice(0, 40), row.id);
      console.error("VK notification delivery failed", { code });
    }
  }
  return rows.length;
}

function startOutboxWorker(db, vk, options = {}) {
  const intervalMs = options.intervalMs ?? 5000;
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await deliverPending(db, vk);
    } catch (error) {
      console.error("VK notification queue failed", {
        code:Number.isInteger(error?.code) ? error.code : "VK_OUTBOX_ERROR"
      });
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { enqueueActivity, enqueueMessage, deliverPending, startOutboxWorker };
