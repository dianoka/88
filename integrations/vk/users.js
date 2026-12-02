const { actionKeyboard } = require("./keyboard");
const { userError } = require("./errors");

function showUsers(user, services) {
  if (user.role !== "admin") throw userError("Управление пользователями доступно только администраторам.");
  const users = services.listUsers(user.homeId);
  if (!users.length) return { text:"Пользователи не найдены.", keyboard:actionKeyboard([]) };
  const lines = users.map(item =>
    `• ${item.name} — ${item.role === "observer" ? "только просмотр" : "управление"}${item.vk_user_id ? ", VK связан" : ", VK не связан"}`
  );
  const rows = users
    .filter(item => item.id !== user.id && item.role !== "admin" && !item.is_owner)
    .slice(0, 10)
    .map(item => [{
      label:`${item.role === "observer" ? "Разрешить" : "Ограничить"} · ${String(item.name).slice(0, 26)}`,
      command:"user-role",
      payload:{ userId:item.id }
    }]);
  return {
    text:`Пользователи:\n${lines.join("\n")}\n\nКнопки меняют доступ между управлением и режимом просмотра. Для привязки VK пользователь должен создать код в настройках своего аккаунта.`,
    keyboard:actionKeyboard(rows)
  };
}

module.exports = { showUsers };
