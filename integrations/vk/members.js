const { mainMenuKeyboard } = require("./keyboard");
const { enqueueMessage } = require("./outbox");

function enqueueHomeOwnerMemberNotification(db, { homeId, activityId, memberName, role }) {
  const owner = db.prepare(`
    SELECT h.name AS home_name,l.vk_user_id
    FROM homes h
    JOIN vk_links l ON l.user_id=h.owner_user_id
    WHERE h.id=?
  `).get(homeId);
  if (!owner) return false;

  const roleName = role === "observer" ? "Наблюдатель" : "Пользователь";
  const message = `В дом «${owner.home_name}» добавлен новый пользователь «${memberName}» (роль: ${roleName}).\n\nПользователи не могут удалять участников. Если нужно отозвать доступ, откройте сайт → «Участники дома» → «Удалить доступ».`;
  enqueueMessage(
    db,
    owner.vk_user_id,
    `home-member-added:${homeId}:${activityId}`,
    message,
    mainMenuKeyboard(true),
    homeId
  );
  return true;
}

module.exports = { enqueueHomeOwnerMemberNotification };
