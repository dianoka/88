const { actionKeyboard } = require("./keyboard");
const { userError } = require("./errors");

const label = (value, limit = 26) => String(value || "").replace(/[\r\n]+/g, " ").slice(0, limit);
const parseState = value => {
  try { return JSON.parse(value || "{}"); } catch { return {}; }
};

async function showDevices(user, services) {
  const devices = services.listDevices(user.homeId);
  if (!devices.length) return { text:"Устройства не добавлены.", keyboard:actionKeyboard([]) };

  const rows = [];
  devices.slice(0, 12).forEach(device => {
    if (device.type === "cleaner") {
      rows.push([{
        label:`Пылесос · ${label(device.name)}`,
        command:"cleaner",
        payload:{ deviceId:device.id }
      }]);
    } else if (user.role !== "observer") {
      rows.push([{
        label:`${Number(device.status) ? "Выкл." : "Вкл."} · ${label(device.name)}`,
        command:"device-toggle",
        payload:{ deviceId:device.id }
      }]);
    }
  });
  const lines = devices.map(device => {
    const state = parseState(device.state_json);
    const status = device.type === "cleaner"
      ? state.cleaning ? `убирает: ${state.currentRoute || "маршрут"}` : "на базе"
      : Number(device.status) ? "включено" : "выключено";
    return `• ${device.name} — ${status}`;
  });
  const accessNote = user.role === "observer" ? "\nРоль «Наблюдатель»: доступен только просмотр." : "";
  return {
    text:`Устройства дома:\n${lines.join("\n")}${devices.length > 12 ? "\nПоказаны действия для первых 12 устройств." : ""}${accessNote}`,
    keyboard:actionKeyboard(rows)
  };
}

function showLights(user, services) {
  const lights = services.listDevices(user.homeId).filter(device => device.type === "light");
  if (!lights.length) {
    return { text:"Светильники не добавлены.", keyboard:actionKeyboard([]) };
  }

  const rows = user.role === "observer" ? [] : lights.slice(0, 12).map(device => [{
    label:`${Number(device.status) ? "Выключить" : "Включить"} · ${label(device.name, 30)}`,
    command:"device-toggle",
    payload:{ deviceId:device.id }
  }]);
  const lines = lights.map(device =>
    `• ${device.name} — ${Number(device.status) ? "включён" : "выключен"}`
  );
  const accessNote = user.role === "observer" ? "\nРоль «Наблюдатель»: доступен только просмотр." : "";
  return {
    text:`Светильники дома:\n${lines.join("\n")}${lights.length > 12 ? "\nКнопки доступны для первых 12 светильников." : ""}${accessNote}`,
    keyboard:actionKeyboard(rows)
  };
}

async function handleDeviceCommand(user, payload, services) {
  const deviceId = Number(payload.deviceId);
  if (!Number.isSafeInteger(deviceId) || deviceId < 1) {
    throw userError("Не удалось определить устройство.");
  }
  if (payload.command === "cleaner") {
    const device = services.getDevice(deviceId,user.homeId);
    if (!device || device.type !== "cleaner") throw userError("Робот-пылесос не найден.");
    const state = parseState(device.state_json);
    const routes = Array.isArray(state.routes) ? state.routes : [];
    if (user.role === "observer") {
      return { text:`${device.name}: ${state.cleaning ? `убирает по маршруту «${state.currentRoute}»` : "на базе"}.`, keyboard:actionKeyboard([]) };
    }
    if (!routes.length) return { text:"Для робота ещё не настроены маршруты.", keyboard:actionKeyboard([]) };
    return {
      text:`Выберите маршрут для робота «${device.name}»:`,
      keyboard:actionKeyboard(routes.slice(0, 10).map(route => [{
        label:label(route, 38),
        command:"cleaner-route",
        payload:{ deviceId, route }
      }]))
    };
  }
  if (user.role === "observer") throw userError("Вашей роли доступен только просмотр устройств.");
  if (payload.command === "device-toggle") {
    const device = services.getDevice(deviceId,user.homeId);
    if (!device) throw userError("Устройство не найдено.");
    if (device.type === "lock") {
      return {
        text:`Подтвердите изменение состояния замка «${device.name}».`,
        confirmation:{
          action:"lock_toggle",
          deviceId,
          requestedStatus:Number(device.status) ? 0 : 1
        }
      };
    }
    const updated = services.setDeviceStatus(deviceId, Number(device.status) ? 0 : 1, user);
    const devicesView = await showDevices(user, services);
    return {
      ...devicesView,
      text:`${updated.name}: ${Number(updated.status) ? "включено" : "выключено"}.\n\n${devicesView.text}`
    };
  }
  if (payload.command === "cleaner-route") {
    const updated = services.runCleanerRoute(deviceId, payload.route, user);
    return {
      text:`Робот «${updated.name}» запущен по маршруту «${payload.route}».`,
      ...(await showDevices(user, services))
    };
  }
  throw userError("Неизвестная команда устройства.");
}

module.exports = { showDevices, showLights, handleDeviceCommand };
