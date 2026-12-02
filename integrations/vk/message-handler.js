const crypto = require("crypto");
const { redeemLinkCode, unlinkVkAccount, getLinkedUser } = require("./access");
const { showDevices, showLights, handleDeviceCommand } = require("./devices");
const { showScenarios, getScenarioDetails, needsConfirmation } = require("./scenarios");
const { showUsers } = require("./users");
const { actionKeyboard, confirmationKeyboard, mainMenuKeyboard } = require("./keyboard");
const { enqueueMessage, deliverPending } = require("./outbox");
const { userError } = require("./errors");

function readPayload(context) {
  const raw = context.messagePayload;
  if (raw && typeof raw === "object") return raw;
  if (typeof raw === "string") {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  return {};
}

function normalizeText(text) {
  return String(text || "")
    .trim()
    .toLocaleLowerCase("ru")
    .replace(/ё/g, "е")
    .replace(/[.!?…]+$/g, "")
    .replace(/\s+/g, " ");
}

function commandFromText(text) {
  const value = normalizeText(text);
  if (["меню", "начать", "старт", "начало", "menu", "start"].includes(value)) return "menu";
  if (["устройства", "устройство", "devices", "покажи все устройства", "покажи устройства"].includes(value)) return "devices";
  if (["свет", "включи свет", "включить свет", "покажи светильники"].includes(value)) return "lights";
  if (value.includes("температур")) return "temperature";
  if (value.includes("датчик")) return "sensors";
  if (value.includes("событ")) return "events";
  if (/^запусти(?:ть)?\s+.+\s+сценарий$/.test(value)) return "scenario-request";
  if (["сценарии", "сценарий", "scenarios"].includes(value)) return "scenarios";
  if (["статус", "статус дома", "status"].includes(value)) return "status";
  if (["пользователи", "доступ", "users"].includes(value)) return "users";
  return "";
}

function helpMessage(user) {
  const examples = [
    "• «Покажи все устройства»",
    "• «Какая температура дома?»",
    "• «Покажи состояние датчиков»",
    "• «Какие события произошли дома?»"
  ];
  if (user.role !== "observer") {
    examples.splice(1, 0, "• «Включи свет»");
    examples.splice(3, 0, "• «Запусти вечерний сценарий»");
  }
  examples.push("• Чтобы отвязать VK, напишите «отвязать».");
  return `Я помогу управлять умным домом. Можно написать:\n${examples.join("\n")}\n\nИли нажмите кнопку нужного раздела ниже.`;
}

function welcomeMessage(user) {
  return `Отлично! Ваш аккаунт Crocket Home успешно синхронизирован с VK. Теперь вы можете управлять умным домом прямо здесь.\n\n${helpMessage(user)}`;
}

function parseDeviceState(device) {
  try { return JSON.parse(device.state_json || "{}"); } catch { return {}; }
}

function temperatureResponse(user, services) {
  const thermostats = services.listDevices(user.homeId).filter(device => device.type === "thermostat");
  if (!thermostats.length) {
    return { text:"Термостат не добавлен, поэтому показаний температуры пока нет.", keyboard:mainMenuKeyboard() };
  }
  const lines = thermostats.map(device => {
    const state = parseDeviceState(device);
    const raw = state.temperature ?? device.value;
    const temperature = typeof raw === "number" ? raw : Number.parseFloat(String(raw || ""));
    const value = Number.isFinite(temperature) ? `${temperature}°C` : "показание не задано";
    return `• ${device.name}${device.room ? ` · ${device.room}` : ""}: ${value}`;
  });
  return {
    text:`Температура по данным термостата:\n${lines.join("\n")}`,
    keyboard:mainMenuKeyboard()
  };
}

function sensorsResponse(user, services) {
  const sensorTypes = new Set(["sensor", "motion", "door", "smoke", "leak", "water"]);
  const sensors = services.listDevices(user.homeId).filter(device => sensorTypes.has(device.type));
  if (!sensors.length) {
    return { text:"Датчики не добавлены.", keyboard:mainMenuKeyboard() };
  }
  const lines = sensors.map(device => {
    const state = parseDeviceState(device);
    const readings = [];
    if (state.temperature !== undefined) readings.push(`${state.temperature}°C`);
    if (state.illuminance !== undefined) readings.push(`${state.illuminance} lx`);
    if (!readings.length && device.value) readings.push(device.value);
    const status = Number(device.status) ? "активен" : "не активен";
    return `• ${device.name}: ${status}${readings.length ? ` · ${readings.join(", ")}` : ""}`;
  });
  return { text:`Состояние датчиков:\n${lines.join("\n")}`, keyboard:mainMenuKeyboard() };
}

function eventsResponse(user, services) {
  const events = services.listRecentEvents(user.homeId);
  const lines = events.map(event => `• ${event.created_at} — ${event.message}`);
  return {
    text:`Последние события дома:\n${lines.join("\n") || "Событий пока нет."}`,
    keyboard:mainMenuKeyboard()
  };
}

function queueReply(db, context, userId, text, keyboard, homeId = null) {
  const messageId = Number(context.id) || 0;
  enqueueMessage(
    db,
    context.peerId,
    `reply:${context.senderId}:${messageId}`,
    text,
    keyboard,
    homeId
  );
}

function createPendingConfirmation(db, context, user, action, values = {}) {
  const confirmationId = crypto.randomBytes(16).toString("hex");
  const expiresAt = Date.now() + 2 * 60 * 1000;
  db.transaction(() => {
    db.prepare("DELETE FROM vk_pending_confirmations WHERE expires_at<=?").run(Date.now());
    db.prepare(`
      INSERT INTO vk_pending_confirmations
        (confirmation_id,vk_user_id,user_id,home_id,action,scenario_id,device_id,target_user_id,requested_status,requested_role,expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      confirmationId,
      context.senderId,
      user.id,
      user.homeId,
      action,
      values.scenarioId ?? null,
      values.deviceId ?? null,
      values.targetUserId ?? null,
      values.requestedStatus ?? null,
      values.requestedRole ?? null,
      expiresAt
    );
  })();
  return confirmationId;
}

async function dispatch(context, dependencies) {
  const { db, vk, services } = dependencies;
  if (context.peerType !== "user" || context.senderType !== "user") return;
  const text = String(context.text || "").trim();
  const payload = readPayload(context);
  const linkMatch = text.match(/^(?:привязать|link)\s+([0-9a-f]{12})$/i);

  if (linkMatch) {
    const linked = redeemLinkCode(db, context.senderId, linkMatch[1]);
    dependencies.services.notifyDashboard(linked.homeId);
    queueReply(db, context, linked.userId,
      welcomeMessage(linked),
      mainMenuKeyboard(linked.role === "admin"),
      linked.homeId);
    await deliverPending(db, vk, { batchSize:10 });
    return;
  }

  if (["отвязать","отвязать аккаунт","unlink"].includes(normalizeText(text)) ||
      payload.command === "unlink") {
    const linkedUser=getLinkedUser(db,context.senderId);
    const link=unlinkVkAccount(db,context.senderId);
    if(!link) {
      queueReply(db,context,0,
        "Этот VK-аккаунт сейчас не связан с сайтом. Чтобы привязать его, войдите на сайт, создайте код в «Настройки → VK» и отправьте: привязать КОД.",
        actionKeyboard([]));
    } else {
      const homeId=linkedUser?.homeId??link.active_home_id;
      if(homeId!==null&&homeId!==undefined) services.notifyDashboard(homeId);
      queueReply(db,context,link.user_id,
        "VK-аккаунт отвязан от сайта. Чтобы привязать его к нужному аккаунту, войдите в него, создайте новый код в «Настройки → VK» и отправьте: привязать КОД.",
        actionKeyboard([]),homeId);
    }
    await deliverPending(db,vk,{batchSize:10});
    return;
  }

  let user = getLinkedUser(db, context.senderId);
  if (!user) {
    queueReply(db, context, 0,
      "Чтобы подключить аккаунт, войдите на сайт Crocket Home → Настройки → VK, создайте код и отправьте: привязать КОД. Если этот VK уже связан с другим аккаунтом сайта, сначала отправьте «отвязать».",
      actionKeyboard([]));
    await deliverPending(db, vk, { batchSize:10 });
    return;
  }

  let command = typeof payload.command === "string" ? payload.command : commandFromText(text);
  let scenarioHint = "";
  if (command === "scenario-request") {
    const match = normalizeText(text).match(/^запусти(?:ть)?\s+(.+?)\s+сценарий$/);
    const requestedName = match?.[1] === "вечерний" ? "вечер" : match?.[1];
    const matches = requestedName
      ? services.listScenarios(user).filter(scenario => {
        const name = normalizeText(scenario.name);
        return name.includes(requestedName) || requestedName.includes(name);
      })
      : [];
    if (matches.length === 1) {
      command = "scenario-run";
      payload.scenarioId = matches[0].id;
    } else {
      command = "scenarios";
      scenarioHint = matches.length
        ? "Нашла несколько подходящих сценариев. Выберите нужный и нажмите «Подробнее»."
        : "Не нашла подходящий сценарий. Выберите его из списка и нажмите «Подробнее».";
    }
  }
  let response;
  if (command === "menu") {
    response = {
      text:`Здравствуйте, ${user.name}! Выберите раздел:`,
      keyboard:mainMenuKeyboard(user.role === "admin")
    };
  } else if (command === "help") {
    response = { text:helpMessage(user), keyboard:mainMenuKeyboard(user.role === "admin") };
  } else if (command === "devices") {
    response = await showDevices(user, services);
  } else if (command === "lights") {
    response = showLights(user, services);
  } else if (command === "temperature") {
    response = temperatureResponse(user,services);
  } else if (command === "sensors") {
    response = sensorsResponse(user,services);
  } else if (command === "events") {
    response = eventsResponse(user,services);
  } else if (command === "scenarios") {
    response = showScenarios(user, services);
    if (scenarioHint) response.text = `${scenarioHint}\n\n${response.text}`;
  } else if (command === "scenario-details") {
    response = getScenarioDetails(user, payload.scenarioId, services);
  } else if (command === "status") {
    const devices = services.listDevices(user.homeId);
    const lines = devices.map(device => {
      const state = parseDeviceState(device);
      return `• ${device.name}: ${device.type === "cleaner" && state.cleaning
        ? `убирает (${state.currentRoute || "маршрут"})`
        : Number(device.status) ? "включено" : "выключено"}`
    });
    response = {
      text:`Состояние дома:\n${lines.join("\n") || "Устройств пока нет."}\nОхрана: ${services.getSecurityState(user.homeId) === "armed" ? "включена" : "выключена"}.`,
      keyboard:mainMenuKeyboard(user.role === "admin")
    };
  } else if (command === "users") {
    response = showUsers(user, services);
  } else if (["device-toggle", "cleaner", "cleaner-route"].includes(command)) {
    response = await handleDeviceCommand(user, { ...payload, command }, services);
    if (response.confirmation) {
      const confirmationId = createPendingConfirmation(db, context, user, response.confirmation.action, response.confirmation);
      response.keyboard = confirmationKeyboard(confirmationId);
    }
  } else if (command === "scenario-run") {
    if (user.role === "observer") throw userError("Ваша роль разрешает только просмотр.");
    const scenario = services.getScenario(payload.scenarioId, user);
    if (!scenario) throw userError("Сценарий не найден или недоступен.");
    if (needsConfirmation(scenario)) {
      const confirmationId = createPendingConfirmation(db, context, user, "scenario_run", { scenarioId:scenario.id });
      response = {
        text:`Сценарий «${scenario.name}» изменяет состояние охраны или выключает устройства. Подтвердите запуск.`,
        keyboard:confirmationKeyboard(confirmationId)
      };
    } else {
      const executionId = services.startScenario(scenario.id, user, "vk");
      response = {
        text:`Сценарий «${scenario.name}» запущен${executionId ? ` (№${executionId})` : ""}.`,
        keyboard:mainMenuKeyboard(user.role === "admin")
      };
    }
  } else if (command === "scenario-toggle") {
    if (user.role === "observer") throw userError("Ваша роль разрешает только просмотр.");
    const scenario = services.getScenario(payload.scenarioId, user);
    if (!scenario || !services.canManageScenario(scenario.id, user)) {
      throw userError("Сценарий не найден или вы не можете им управлять.");
    }
    const requestedStatus = Number(scenario.active) ? 0 : 1;
    if (needsConfirmation(scenario)) {
      const confirmationId = createPendingConfirmation(db, context, user, "scenario_toggle", {
        scenarioId:scenario.id,
        requestedStatus
      });
      response = {
        text:`Сценарий «${scenario.name}» связан с охраной или выключением устройств. Подтвердите изменение его статуса.`,
        keyboard:confirmationKeyboard(confirmationId)
      };
    } else {
      const updated = services.setScenarioActive(scenario.id, requestedStatus, user);
      response = {
        text:`Сценарий «${updated.name}» ${Number(updated.active) ? "включён" : "выключен"}.`,
        keyboard:mainMenuKeyboard(user.role === "admin")
      };
    }
  } else if (command === "user-role") {
    if (user.role !== "admin") throw userError("Управление пользователями доступно только администраторам.");
    const target = services.getUser(payload.userId,user.homeId);
    if (!target || target.id === user.id || target.role === "admin") {
      throw userError("Для этого пользователя нельзя изменить доступ через VK.");
    }
    const requestedRole = target.role === "observer" ? "user" : "observer";
    const confirmationId = createPendingConfirmation(db, context, user, "user_role", {
      targetUserId:target.id,
      requestedRole
    });
    response = {
      text:`Подтвердите изменение доступа пользователя «${target.name}» на «${requestedRole === "observer" ? "только просмотр" : "управление"}».`,
      keyboard:confirmationKeyboard(confirmationId)
    };
  } else if (command === "confirm" || command === "cancel") {
    const confirmationId = String(payload.confirmationId || "");
    const confirmation = db.prepare(`
      SELECT * FROM vk_pending_confirmations
      WHERE confirmation_id=? AND vk_user_id=? AND user_id=? AND home_id=?
    `).get(confirmationId,context.senderId,user.id,user.homeId);
    if (!confirmation || confirmation.expires_at <= Date.now()) {
      if (confirmation) db.prepare("DELETE FROM vk_pending_confirmations WHERE confirmation_id=?").run(confirmationId);
      throw userError("Подтверждение истекло или уже использовано. Повторите команду.");
    }
    db.prepare("DELETE FROM vk_pending_confirmations WHERE confirmation_id=?").run(confirmationId);
    if (command === "cancel") {
      response = { text:"Действие отменено.", keyboard:mainMenuKeyboard(user.role === "admin") };
    } else if (confirmation.action === "scenario_run") {
      if (user.role === "observer") throw userError("Ваша роль разрешает только просмотр.");
      const scenario = services.getScenario(confirmation.scenario_id, user);
      if (!scenario) throw userError("Сценарий больше недоступен.");
      const executionId = services.startScenario(scenario.id, user, "vk");
      response = { text:`Сценарий «${scenario.name}» запущен${executionId ? ` (№${executionId})` : ""}.`, keyboard:mainMenuKeyboard(user.role === "admin") };
    } else if (confirmation.action === "scenario_toggle") {
      if (user.role === "observer") throw userError("Ваша роль разрешает только просмотр.");
      const updated = services.setScenarioActive(confirmation.scenario_id, confirmation.requested_status, user);
      response = {
        text:`Сценарий «${updated.name}» ${Number(updated.active) ? "включён" : "выключен"}.`,
        keyboard:mainMenuKeyboard(user.role === "admin")
      };
    } else if (confirmation.action === "lock_toggle") {
      if (user.role === "observer") throw userError("Ваша роль разрешает только просмотр.");
      const device = services.getDevice(confirmation.device_id,user.homeId);
      if (!device || device.type !== "lock") throw userError("Замок больше недоступен.");
      const updated = services.setDeviceStatus(device.id, confirmation.requested_status, user, "vk");
      response = { text:`Состояние замка «${updated.name}» изменено: ${Number(updated.status) ? "закрыт" : "открыт"}.`, keyboard:mainMenuKeyboard(user.role === "admin") };
    } else if (confirmation.action === "user_role") {
      if (user.role !== "admin") throw userError("Управление пользователями доступно только администраторам.");
      const updatedUser = services.setUserRole(confirmation.target_user_id, confirmation.requested_role, user);
      response = showUsers(user, services);
      response.text = `Для «${updatedUser.name}» установлен доступ: ${updatedUser.role === "observer" ? "только просмотр" : "управление"}.\n\n${response.text}`;
    } else {
      throw userError("Неизвестный тип подтверждения.");
    }
  } else {
    response = {
      text:"Не распознала команду. Нажмите кнопку или отправьте «меню».",
      keyboard:mainMenuKeyboard(user.role === "admin")
    };
  }

  queueReply(db,context,user.id,response.text,response.keyboard,user.homeId);
  await deliverPending(db, vk, { batchSize:10 });
}

function registerMessageHandlers(vk, dependencies) {
  vk.updates.on("message_new", async context => {
    const eventId = String(context.id || "unknown");
    try {
      await dispatch(context, { ...dependencies, vk });
    } catch (error) {
      const message = error?.isUserError
        ? error.message
        : "Не удалось выполнить команду. Повторите попытку позже.";
      console.error("VK command failed", {
        messageId:eventId,
        code:Number.isInteger(error?.code) ? error.code : "VK_COMMAND_ERROR"
      });
      try {
        const user = getLinkedUser(dependencies.db, context.senderId);
        queueReply(dependencies.db,context,user?.id || 0,message,actionKeyboard([]),user?.homeId || null);
        await deliverPending(dependencies.db, vk, { batchSize:10 });
      } catch (replyError) {
        console.error("VK command reply failed", {
          messageId:eventId,
          code:Number.isInteger(replyError?.code) ? replyError.code : "VK_REPLY_ERROR"
        });
      }
    }
  });
}

module.exports = { commandFromText, registerMessageHandlers };
