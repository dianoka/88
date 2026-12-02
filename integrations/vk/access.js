const crypto = require("crypto");
const { userError } = require("./errors");

const hashCode = code => crypto.createHash("sha256").update(code).digest("hex");

function createLinkCode(db, userId, now = Date.now(), requestedHomeId = null) {
  if (!Number.isSafeInteger(Number(userId)) || Number(userId) < 1) {
    throw userError("Некорректный пользователь сайта.");
  }
  const membership = requestedHomeId === null
    ? db.prepare(`
        SELECT hm.home_id FROM home_members hm JOIN homes h ON h.id=hm.home_id
        WHERE hm.user_id=?
        ORDER BY CASE WHEN h.owner_user_id=hm.user_id THEN 0 ELSE 1 END,hm.joined_at
        LIMIT 1
      `).get(Number(userId))
    : db.prepare("SELECT home_id FROM home_members WHERE user_id=? AND home_id=?")
      .get(Number(userId),Number(requestedHomeId));
  if (!membership) throw userError("У пользователя нет доступа к выбранному дому.");
  const code = crypto.randomBytes(6).toString("hex").toUpperCase();
  const expiresAt = now + 10 * 60 * 1000;
  db.transaction(() => {
    db.prepare("DELETE FROM vk_link_codes WHERE user_id=?").run(userId);
    db.prepare("INSERT INTO vk_link_codes (code_hash,user_id,home_id,expires_at) VALUES (?,?,?,?)")
      .run(hashCode(code),userId,membership.home_id,expiresAt);
  })();
  return { code, expiresAt };
}

function redeemLinkCode(db, vkUserId, rawCode, now = Date.now()) {
  const normalizedCode = typeof rawCode === "string" ? rawCode.trim().toUpperCase() : "";
  if (!Number.isSafeInteger(Number(vkUserId)) || Number(vkUserId) < 1 ||
      !/^[0-9A-F]{12}$/.test(normalizedCode)) {
    throw userError("Проверьте код привязки и отправьте его ещё раз.");
  }
  const codeHash = hashCode(normalizedCode);
  const codeRow = db.prepare(`
    SELECT c.user_id,c.expires_at,u.name,hm.role,hm.home_id,h.name AS home_name
    FROM vk_link_codes c
    JOIN users u ON u.id=c.user_id
    JOIN home_members hm ON hm.user_id=u.id AND hm.home_id=c.home_id
    JOIN homes h ON h.id=hm.home_id
    WHERE c.code_hash=?
    ORDER BY CASE WHEN h.owner_user_id=u.id THEN 0 ELSE 1 END,hm.joined_at
    LIMIT 1
  `).get(codeHash);
  if (!codeRow || codeRow.expires_at <= now) {
    if (codeRow) db.prepare("DELETE FROM vk_link_codes WHERE code_hash=?").run(codeHash);
    throw userError("Код недействителен или истёк. Создайте новый код на сайте.");
  }

  const existingVkLink = db.prepare("SELECT user_id FROM vk_links WHERE vk_user_id=?").get(vkUserId);
  if (existingVkLink && existingVkLink.user_id !== codeRow.user_id) {
    throw userError("Этот VK-аккаунт уже связан с другим аккаунтом сайта.");
  }
  const existingUserLink = db.prepare("SELECT vk_user_id FROM vk_links WHERE user_id=?").get(codeRow.user_id);
  if (existingUserLink && existingUserLink.vk_user_id !== Number(vkUserId)) {
    throw userError("У аккаунта сайта уже есть привязанный VK-аккаунт. Сначала отвяжите его.");
  }

  db.transaction(() => {
    db.prepare("INSERT OR IGNORE INTO vk_links (vk_user_id,user_id,active_home_id) VALUES (?,?,?)")
      .run(Number(vkUserId),codeRow.user_id,codeRow.home_id);
    db.prepare("DELETE FROM vk_link_codes WHERE code_hash=?").run(codeHash);
  })();
  return {
    userId:codeRow.user_id,name:codeRow.name,role:codeRow.role,
    homeId:codeRow.home_id,homeName:codeRow.home_name
  };
}

function unlinkVkAccount(db, vkUserId) {
  const id=Number(vkUserId);
  if(!Number.isSafeInteger(id)||id<1) throw userError("Некорректный VK-аккаунт.");
  return db.transaction(() => {
    const link=db.prepare("SELECT user_id,active_home_id FROM vk_links WHERE vk_user_id=?").get(id);
    if(!link) return null;
    db.prepare("DELETE FROM vk_links WHERE vk_user_id=? AND user_id=?").run(id,link.user_id);
    db.prepare("DELETE FROM vk_link_codes WHERE user_id=?").run(link.user_id);
    db.prepare("DELETE FROM vk_pending_confirmations WHERE vk_user_id=? AND user_id=?")
      .run(id,link.user_id);
    return link;
  })();
}

function getLinkedUser(db, vkUserId) {
  return db.prepare(`
    SELECT u.id,u.name,u.email,hm.role,l.vk_user_id,hm.home_id AS homeId,h.name AS homeName,
      CASE WHEN h.owner_user_id=u.id THEN 1 ELSE 0 END AS isHomeOwner
    FROM vk_links l JOIN users u ON u.id=l.user_id
    JOIN home_members hm ON hm.user_id=u.id
    JOIN homes h ON h.id=hm.home_id
    WHERE l.vk_user_id=?
      AND hm.home_id=CASE
        WHEN EXISTS (SELECT 1 FROM home_members active WHERE active.user_id=u.id AND active.home_id=l.active_home_id)
        THEN l.active_home_id
        ELSE (SELECT personal.id FROM homes personal WHERE personal.owner_user_id=u.id LIMIT 1)
      END
  `).get(Number(vkUserId)) || null;
}

module.exports = { createLinkCode, redeemLinkCode, unlinkVkAccount, getLinkedUser };
