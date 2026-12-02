const { actionKeyboard } = require("./keyboard");
const { userError } = require("./errors");

const label = value => String(value || "").replace(/[\r\n]+/g, " ").slice(0, 24);

function needsConfirmation(scenario) {
  return scenario.actions.some(action =>
    action.type === "security_arm" ||
    action.type === "all_off"
  );
}

function showScenarios(user, services) {
  const scenarios = services.listScenarios(user);
  if (!scenarios.length) return { text:"Нет доступных сценариев.", keyboard:actionKeyboard([]) };
  const lines = scenarios.map(scenario =>
    `• ${scenario.name} — ${Number(scenario.active) ? "включён" : "выключен"}`
  );
  const rows = scenarios.slice(0, 10).map(scenario => [{
    label:`Подробнее · ${label(scenario.name)}`,
    command:"scenario-details",
    payload:{ scenarioId:scenario.id }
  }]);
  return {
    text:`Сценарии:\n${lines.join("\n")}${scenarios.length > 10 ? "\nПоказаны кнопки для первых 10 сценариев." : ""}`,
    keyboard:actionKeyboard(rows)
  };
}

function getScenarioDetails(user, scenarioId, services) {
  const scenario = services.getScenario(scenarioId, user);
  if (!scenario) throw userError("Сценарий не найден или недоступен.");
  const conditionNames = {
    time:"По времени", motion_detected:"Обнаружено движение",
    door_open:"Дверь открыта", door_closed:"Дверь закрыта",
    temperature_above:"Температура выше порога",
    temperature_below:"Температура ниже порога", brightness_above:"Яркость лампы выше порога",
    speaker_phrase:"Фраза на колонке",
    manual:"Ручной запуск"
  };
  const actionNames = {
    light_on:"Включить лампу", light_off:"Выключить лампу", brightness:"Изменить яркость",
    light_mode:"Изменить режим света", light_color:"Изменить цвет лампы", thermostat_set:"Установить температуру",
    speaker_music:"Включить музыку",
    security_arm:"Включить дверь и камеру (охрану)", motion_notification:"Уведомление о движении",
    door_notification:"Уведомление о двери", all_off:"Выключить все устройства",
    devices_on:"Включить устройства", cleaner_start:"Запустить робот-пылесос",
    notify:"Отправить уведомление", delay:"Задержка"
  };
  const conditionLabel = item => {
    const device = item.deviceId ? services.getDevice(item.deviceId,user.homeId) : null;
    const suffix = device ? ` · ${device.name}` : item.time ? ` · ${item.time}` :
      item.threshold !== undefined ? ` · ${item.threshold}` : "";
    return `${conditionNames[item.type] || item.type}${suffix}`;
  };
  const actionLabel = item => {
    const device = item.deviceId ? services.getDevice(item.deviceId,user.homeId) : null;
    const suffix = item.route ? ` · ${item.route}` : device ? ` · ${device.name}` :
      item.temperature !== undefined ? ` · ${item.temperature}°C` :
      item.seconds !== undefined ? ` · ${item.seconds} сек.` : "";
    return `${actionNames[item.type] || item.type}${suffix}`;
  };
  const conditions = scenario.conditions.map(conditionLabel).join(", ") || "не заданы";
  const actions = scenario.actions.map(actionLabel).join(", ") || "не заданы";
  const canManage = user.role === "admin" || Number(scenario.owner_user_id) === Number(user.id);
  const buttons = [];
  if (canManage) buttons.push({
    label:Number(scenario.active) ? "Выключить" : "Включить",
    command:"scenario-toggle",
    payload:{ scenarioId:scenario.id }
  });
  if (user.role !== "observer") buttons.push({
    label:"Запустить",
    command:"scenario-run",
    payload:{ scenarioId:scenario.id }
  });
  return {
    scenario,
    text:`${scenario.name}\n${scenario.description}\n\nУсловия: ${conditions}\nДействия: ${actions}\nСостояние: ${Number(scenario.active) ? "включён" : "выключен"}`,
    keyboard:actionKeyboard(buttons.length ? [buttons] : [])
  };
}

module.exports = { showScenarios, getScenarioDetails, needsConfirmation };
