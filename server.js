const path = require("path");
require("dotenv").config({ path:path.join(__dirname, ".env") });
const express = require("express");
const session = require("express-session");
const SQLiteStoreFactory = require("connect-sqlite3");
const bcrypt = require("bcryptjs");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const { db,ensureStarterScenarios } = require("./db");
const { loadVkConfig } = require("./integrations/vk/config");
const { createLinkCode } = require("./integrations/vk/access");
const { enqueueActivity } = require("./integrations/vk/outbox");
const { enqueueHomeOwnerMemberNotification } = require("./integrations/vk/members");
const { createVkIntegration } = require("./integrations/vk");
const { userError } = require("./integrations/vk/errors");

const app = express();
const SQLiteStore = SQLiteStoreFactory(session);
const HOST = process.env.HOST || "0.0.0.0";
const PORT = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === "production";
app.set("trust proxy",isProduction ? 1 : "loopback");
const vkConfig = loadVkConfig();
if (vkConfig && (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32 ||
    process.env.SESSION_SECRET === "change-this-secret-before-deployment-please")) {
  throw new Error("Set a unique SESSION_SECRET of at least 32 characters before enabling VK integration.");
}
const eventClients = new Set();

app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "https:"],
      scriptSrc: ["'self'"],
      connectSrc: ["'self'"],
      upgradeInsecureRequests: null
    }
  }
}));
app.use(express.json({ limit: "20kb" }));
app.use(express.urlencoded({ extended: false, limit: "20kb" }));
app.use(session({
  store: new SQLiteStore({ db:"sessions.sqlite", dir:process.env.SMART_HOME_DATA_DIR || path.join(__dirname, "data") }),
  secret: process.env.SESSION_SECRET || "change-this-secret-before-deployment-please",
  resave: false,
  saveUninitialized: false,
  proxy: isProduction,
  cookie: {
    httpOnly: true,
    sameSite: "strict",
    secure: isProduction ? "auto" : false,
    maxAge: 1000 * 60 * 60 * 8
  }
}));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
const emailOk = value => typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254;
const clean = value => typeof value === "string" ? value.trim() : "";
const csrf = (req, res, next) => {
  const token = req.get("x-csrf-token");
  if (!req.session.csrfToken || !token || token.length !== req.session.csrfToken.length ||
      !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(req.session.csrfToken))) {
    return res.status(403).json({ error: "Проверка безопасности не пройдена. Обновите страницу." });
  }
  next();
};
function homeMembership(userId, homeId) {
  return db.prepare(`
    SELECT hm.home_id,hm.role,h.name AS home_name,h.owner_user_id
    FROM home_members hm JOIN homes h ON h.id=hm.home_id
    WHERE hm.user_id=? AND hm.home_id=?
  `).get(userId, homeId) || null;
}

function preferredHomeMembership(userId) {
  return db.prepare(`
    SELECT hm.home_id,hm.role,h.name AS home_name,h.owner_user_id
    FROM home_members hm JOIN homes h ON h.id=hm.home_id
    WHERE hm.user_id=?
    ORDER BY CASE WHEN h.owner_user_id=hm.user_id THEN 0 ELSE 1 END,hm.joined_at,hm.home_id
    LIMIT 1
  `).get(userId) || null;
}

function sessionUserForHome(user, membership) {
  return {
    id:user.id,name:user.name,email:user.email,role:membership.role,
    homeId:membership.home_id,homeName:membership.home_name,
    isHomeOwner:membership.owner_user_id===user.id
  };
}

function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error:"Необходимо войти в аккаунт." });
  let membership = req.session.activeHomeId
    ? homeMembership(req.session.user.id, req.session.activeHomeId)
    : null;
  if (!membership) {
    membership = preferredHomeMembership(req.session.user.id);
    if (!membership) return res.status(403).json({ error:"У аккаунта нет доступного умного дома." });
    req.session.activeHomeId = membership.home_id;
  }
  req.session.user = sessionUserForHome(req.session.user, membership);
  next();
}

const requireAdmin = (req, res, next) => req.session.user?.role === "admin"
  ? next()
  : res.status(403).json({ error:"Недостаточно прав." });

const weekdayNames = ["sun","mon","tue","wed","thu","fri","sat"];
const validWeekdays = new Set(["mon","tue","wed","thu","fri","sat","sun"]);
const sensorEventNames = {
  motion_detected:"Обнаружено движение",
  door_open:"Дверь открыта", door_closed:"Дверь закрыта", temperature_changed:"Изменена температура",
  speaker_phrase:"Распознана фраза колонки",
  sunset:"Наступил закат", sunrise:"Наступил рассвет"
};
const validConditionTypes = new Set([
  "time","motion_detected","door_open","door_closed",
  "temperature_above","temperature_below","brightness_above","speaker_phrase","manual"
]);
const validActionTypes = new Set([
  "light_on","light_off","brightness","light_mode","light_color","thermostat_set",
  "speaker_music","security_arm",
  "motion_notification","door_notification","all_off","devices_on","cleaner_start","notify","delay"
]);
const lightModeNames = { warm:"Тёплый свет", cool:"Холодный свет", night:"Ночной режим" };
const executionControllers = new Map();
const parseJson = (value, fallback = {}) => {
  try { return JSON.parse(value); } catch { return fallback; }
};
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const normalizeVoicePhrase = value => String(value || "").trim().toLocaleLowerCase("ru-RU")
  .replace(/\s+/g," ").replace(/[.,!?]+$/g,"").trim();
const speakerStateValue = state =>
  `Музыка ${state.playback === "playing" ? "включена" : "выключена"} · Bluetooth ${state.bluetooth ? "включён" : "выключен"}`;
const deviceById = (id, homeId) => db.prepare("SELECT * FROM devices WHERE id=? AND home_id=?").get(id, homeId);
const userCanReadScenario = (scenario, user) => Number(scenario.home_id) === Number(user.homeId);
const userCanManageScenario = (scenario, user) =>
  user.role === "admin" || (Number(scenario.home_id) === Number(user.homeId) && scenario.owner_user_id === user.id);

function notifyDashboard(activityId, homeId) {
  const event = `event: dashboard.updated\ndata: ${JSON.stringify({ activityId })}\n\n`;
  eventClients.forEach(client => {
    if (Number(client.homeId) === Number(homeId)) client.response.write(event);
  });
}

function recordActivity(eventType, message, details = {}, actorUserId = null, scenarioId = null, executionId = null, deviceId = null, source = "site", homeId = null, notifyVk = true) {
  const resolvedHomeId = homeId ??
    (scenarioId !== null ? db.prepare("SELECT home_id FROM scenarios WHERE id=?").get(scenarioId)?.home_id : null) ??
    (executionId !== null ? db.prepare("SELECT home_id FROM scenario_executions WHERE id=?").get(executionId)?.home_id : null) ??
    (deviceId !== null ? db.prepare("SELECT home_id FROM devices WHERE id=?").get(deviceId)?.home_id : null) ??
    (actorUserId !== null ? preferredHomeMembership(actorUserId)?.home_id : null);
  const result = db.prepare(`
    INSERT INTO activity_logs (home_id,actor_user_id,scenario_id,execution_id,device_id,event_type,message,details_json)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(resolvedHomeId, actorUserId, scenarioId, executionId, deviceId, eventType, message, JSON.stringify(details));
  const kind = eventType.startsWith("scenario") || eventType.startsWith("execution") ? "scenario" :
    deviceId !== null ? "device" : "info";
  db.prepare("INSERT INTO notifications (home_id,user_id,message,kind) VALUES (?,NULL,?,?)").run(resolvedHomeId, message, kind);
  const executionOrigin = executionId
    ? db.prepare("SELECT trigger_reason FROM scenario_executions WHERE id=?").get(executionId)?.trigger_reason
    : null;
  if (vkConfig && notifyVk) {
    enqueueActivity(db, result.lastInsertRowid, message, source === "vk" || executionOrigin === "vk" ? "vk" : "site", resolvedHomeId);
  }
  if (resolvedHomeId !== null) notifyDashboard(result.lastInsertRowid, resolvedHomeId);
  return result.lastInsertRowid;
}

const interruptedExecutions = db.prepare(`
  SELECT id,scenario_id,scenario_name,owner_user_id FROM scenario_executions WHERE status='running'
`).all();
interruptedExecutions.forEach(execution=>{
  const message="Сервер перезапущен во время выполнения сценария.";
  db.prepare("UPDATE scenario_executions SET status='error',error_message=?,finished_at=CURRENT_TIMESTAMP WHERE id=?")
    .run(message,execution.id);
  recordActivity("execution.error",`Запуск сценария «${execution.scenario_name}» прерван перезапуском сервера.`,{
    status:"error",error:message
  },null,execution.scenario_id,execution.id);
});

function scenarioDetails(scenario) {
  const conditions = db.prepare("SELECT id,condition_type AS type,config_json FROM scenario_conditions WHERE scenario_id = ? ORDER BY position").all(scenario.id)
    .map(row => ({ id:row.id, type:row.type, ...parseJson(row.config_json) }));
  const actions = db.prepare("SELECT id,action_type AS type,config_json FROM scenario_actions WHERE scenario_id = ? ORDER BY position").all(scenario.id)
    .map(row => ({ id:row.id, type:row.type, ...parseJson(row.config_json) }));
  const stats = db.prepare(`
    SELECT COUNT(*) AS run_count, MAX(started_at) AS last_run_at
    FROM scenario_executions WHERE scenario_id = ?
  `).get(scenario.id);
  const latest = db.prepare(`
    SELECT id,status,started_at,finished_at,error_message,trigger_reason
    FROM scenario_executions WHERE scenario_id = ? ORDER BY id DESC LIMIT 1
  `).get(scenario.id);
  return {
    ...scenario,
    conditions,
    actions,
    run_count:stats.run_count || 0,
    last_run_at:stats.last_run_at || scenario.last_run_at || null,
    last_execution:latest || null
  };
}

function getVisibleScenarios(user) {
  const scenarios=db.prepare("SELECT * FROM scenarios WHERE home_id=? ORDER BY id").all(user.homeId);
  if(!scenarios.length) return [];
  const conditionsByScenario=new Map(scenarios.map(scenario=>[scenario.id,[]]));
  db.prepare(`
    SELECT c.scenario_id,c.id,c.condition_type AS type,c.config_json
    FROM scenario_conditions c JOIN scenarios s ON s.id=c.scenario_id
    WHERE s.home_id=? ORDER BY c.scenario_id,c.position
  `).all(user.homeId).forEach(row=>{
    conditionsByScenario.get(row.scenario_id)?.push({
      id:row.id,type:row.type,...parseJson(row.config_json)
    });
  });
  const actionsByScenario=new Map(scenarios.map(scenario=>[scenario.id,[]]));
  db.prepare(`
    SELECT a.scenario_id,a.id,a.action_type AS type,a.config_json
    FROM scenario_actions a JOIN scenarios s ON s.id=a.scenario_id
    WHERE s.home_id=? ORDER BY a.scenario_id,a.position
  `).all(user.homeId).forEach(row=>{
    actionsByScenario.get(row.scenario_id)?.push({
      id:row.id,type:row.type,...parseJson(row.config_json)
    });
  });
  const statsByScenario=new Map(db.prepare(`
    SELECT e.scenario_id,COUNT(*) AS run_count,MAX(e.started_at) AS last_run_at
    FROM scenario_executions e JOIN scenarios s ON s.id=e.scenario_id
    WHERE s.home_id=? GROUP BY e.scenario_id
  `).all(user.homeId).map(row=>[row.scenario_id,row]));
  const latestExecutions=new Map(db.prepare(`
    SELECT e.scenario_id,e.id,e.status,e.started_at,e.finished_at,e.error_message,e.trigger_reason
    FROM scenario_executions e
    JOIN (
      SELECT e.scenario_id,MAX(e.id) AS latest_id
      FROM scenario_executions e JOIN scenarios s ON s.id=e.scenario_id
      WHERE s.home_id=? GROUP BY e.scenario_id
    ) latest ON latest.latest_id=e.id
  `).all(user.homeId).map(row=>[row.scenario_id,{
    id:row.id,status:row.status,started_at:row.started_at,finished_at:row.finished_at,
    error_message:row.error_message,trigger_reason:row.trigger_reason
  }]));
  return scenarios.map(scenario=>{
    const stats=statsByScenario.get(scenario.id);
    return {
      ...scenario,
      conditions:conditionsByScenario.get(scenario.id),
      actions:actionsByScenario.get(scenario.id),
      run_count:stats?.run_count||0,
      last_run_at:stats?.last_run_at||scenario.last_run_at||null,
      last_execution:latestExecutions.get(scenario.id)||null
    };
  });
}

function getScenarioForUser(id, user) {
  const scenario = db.prepare("SELECT * FROM scenarios WHERE id=? AND home_id=?").get(id, user.homeId);
  return scenario && userCanReadScenario(scenario, user) ? scenario : null;
}

const scenarioHasActions = scenarioId =>
  Boolean(db.prepare("SELECT 1 FROM scenario_actions WHERE scenario_id=? LIMIT 1").get(scenarioId));

function validateCondition(input, homeId) {
  if (!isObject(input) || !validConditionTypes.has(input.type)) throw new Error("Выберите допустимое условие.");
  const config = {};
  if (input.type === "time") {
    if (typeof input.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw new Error("Укажите корректное время.");
    const days = Array.isArray(input.days) ? [...new Set(input.days)] : [];
    if (!days.length || days.some(day => !validWeekdays.has(day))) throw new Error("Выберите хотя бы один день недели.");
    config.time = input.time;
    config.days = days;
  } else if (["motion_detected","door_open","door_closed"].includes(input.type)) {
    const id = Number(input.deviceId);
    const device = Number.isInteger(id) ? deviceById(id, homeId) : null;
    if (!device) throw new Error("Выберите существующий датчик.");
    const types = input.type === "motion_detected" ? ["motion"] : ["sensor","door"];
    if (!types.includes(device.type)) throw new Error("Выбранное устройство не подходит для этого условия.");
    config.deviceId = id;
  } else if (input.type.startsWith("temperature_")) {
    const id = Number(input.deviceId);
    const device = Number.isInteger(id) ? deviceById(id, homeId) : null;
    if (!device || device.type !== "thermostat") {
      throw new Error("Выберите совместимый датчик климата.");
    }
    const threshold = Number(input.threshold);
    const min = -30;
    const max = 60;
    if (!Number.isFinite(threshold) || threshold < min || threshold > max) throw new Error("Пороговое значение вне допустимого диапазона.");
    config.deviceId = id;
    config.threshold = threshold;
  } else if (input.type === "brightness_above") {
    const hasDeviceId = input.deviceId !== undefined && input.deviceId !== null && input.deviceId !== "";
    const id = hasDeviceId ? Number(input.deviceId) : null;
    const device = Number.isInteger(id) ? deviceById(id, homeId) : null;
    if (hasDeviceId && (!device || device.type !== "light")) throw new Error("Выберите существующую лампу.");
    const threshold = Number(input.threshold);
    if (!Number.isFinite(threshold) || threshold < 1 || threshold > 100) {
      throw new Error("Порог яркости должен быть от 1 до 100%.");
    }
    if (hasDeviceId) config.deviceId = id;
    config.threshold = threshold;
  } else if (input.type === "speaker_phrase") {
    const id = Number(input.deviceId);
    const device = Number.isInteger(id) ? deviceById(id, homeId) : null;
    if (!device || device.type !== "speaker") throw new Error("Выберите колонку этого дома.");
    const phrase = clean(input.phrase);
    if (phrase.length < 1 || phrase.length > 120 || !normalizeVoicePhrase(phrase)) {
      throw new Error("Введите фразу длиной от 1 до 120 символов.");
    }
    config.deviceId = id;
    config.phrase = phrase;
  }
  return { type:input.type, config };
}

function validateAction(input, homeId) {
  if (!isObject(input) || !validActionTypes.has(input.type)) throw new Error("Выберите допустимое действие.");
  const config = {};
  const requireDevice = (idValue, allowedTypes, label) => {
    const id = Number(idValue);
    const device = Number.isInteger(id) ? deviceById(id, homeId) : null;
    if (!device || !allowedTypes.includes(device.type)) throw new Error(`Выберите существующее устройство: ${label}.`);
    return { id, device };
  };
  if (["light_on","light_off","brightness","light_mode","light_color"].includes(input.type)) {
    const { id } = requireDevice(input.deviceId, ["light"], "лампа");
    config.deviceId = id;
    if (input.type === "brightness") {
      config.brightness = Number(input.brightness);
      if (!Number.isInteger(config.brightness) || config.brightness < 1 || config.brightness > 100) throw new Error("Яркость должна быть от 1 до 100%.");
    }
    if (input.type === "light_mode") {
      if (!["warm","cool","night"].includes(input.mode)) throw new Error("Выберите режим освещения.");
      config.mode = input.mode;
    }
    if (input.type === "light_color") {
      if (!["warm","cool","night"].includes(input.mode)) throw new Error("Выберите тёплый, холодный или ночной режим.");
      config.mode = input.mode;
    }
  } else if (input.type === "thermostat_set") {
    const { id } = requireDevice(input.deviceId, ["thermostat"], "термостат");
    config.deviceId = id;
    if (input.type === "thermostat_set") {
      config.temperature = Number(input.temperature);
      if (!Number.isFinite(config.temperature) || config.temperature < 5 || config.temperature > 35) throw new Error("Температура должна быть от 5 до 35 °C.");
    }
  } else if (input.type === "security_arm") {
    const ids = Array.isArray(input.deviceIds) ? [...new Set(input.deviceIds.map(Number))] : [];
    const devices = ids.map(id => Number.isInteger(id) ? deviceById(id, homeId) : null);
    if (ids.length < 2 || ids.length > 20 || devices.some(device => !device || !["lock","camera"].includes(device.type)) ||
        !devices.some(device => device.type === "lock") || !devices.some(device => device.type === "camera")) {
      throw new Error("Для охраны выберите хотя бы один замок и одну камеру.");
    }
    config.deviceIds = ids;
  } else if (input.type === "cleaner_start") {
    const { id, device } = requireDevice(input.deviceId, ["cleaner"], "робот-пылесос");
    const state=parseJson(device.state_json||"{}",{});
    const routes=Array.isArray(state.routes)?state.routes:["Кухня","Спальня","Гостиная","Полный маршрут"];
    if (typeof input.route!=="string"||!routes.includes(input.route)) throw new Error("Выберите сохранённый маршрут пылесоса.");
    config.deviceId=id;
    config.route=input.route;
  } else if (input.type === "devices_on") {
    const ids = Array.isArray(input.deviceIds) ? [...new Set(input.deviceIds.map(Number))] : [];
    if (!ids.length || ids.length > 20 || ids.some(id => !Number.isInteger(id) || !deviceById(id, homeId))) throw new Error("Выберите от 1 до 20 существующих устройств.");
    config.deviceIds = ids;
  } else if (input.type === "speaker_music") {
    const { id } = requireDevice(input.deviceId, ["speaker"], "колонка");
    config.deviceId = id;
  } else if (input.type === "notify") {
    config.message = clean(input.message);
    if (config.message.length < 1 || config.message.length > 200) throw new Error("Текст уведомления должен содержать от 1 до 200 символов.");
  } else if (input.type === "delay") {
    config.seconds = Number(input.seconds);
    if (!Number.isInteger(config.seconds) || config.seconds < 1 || config.seconds > 60) throw new Error("Задержка должна быть от 1 до 60 секунд.");
  }
  return { type:input.type, config };
}

function validateScenarioPayload(body, homeId, allowEmptyActions = false) {
  if (!isObject(body)) throw new Error("Некорректные данные сценария.");
  const name = clean(body.name);
  const description = clean(body.description);
  const room = clean(body.room || "Весь дом");
  if (name.length < 2 || name.length > 60) throw new Error("Название должно содержать от 2 до 60 символов.");
  if (description.length < 2 || description.length > 160) throw new Error("Описание должно содержать от 2 до 160 символов.");
  if (room.length > 80) throw new Error("Название комнаты слишком длинное.");
  const conditionLogic = body.conditionLogic === "OR" ? "OR" : body.conditionLogic === "AND" ? "AND" : null;
  if (!conditionLogic) throw new Error("Выберите способ объединения условий.");
  const conditions = Array.isArray(body.conditions) ? body.conditions : [];
  const actions = Array.isArray(body.actions) ? body.actions : [];
  if (!conditions.length || conditions.length > 10) throw new Error("Добавьте от 1 до 10 условий.");
  if ((!allowEmptyActions && !actions.length) || actions.length > 20) throw new Error("Добавьте от 1 до 20 действий.");
  const icon = ["sunrise","moon","home","star","shield"].includes(body.icon) ? body.icon : "home";
  return {
    name,
    description,
    room,
    icon,
    conditionLogic,
    conditions:conditions.map(condition => validateCondition(condition, homeId)),
    actions:actions.map(action => validateAction(action, homeId))
  };
}

function saveScenarioActions(scenarioId, actions) {
  const insertAction = db.prepare("INSERT INTO scenario_actions (scenario_id,position,action_type,config_json) VALUES (?,?,?,?)");
  const insertDeviceLink = db.prepare("INSERT INTO scenario_action_devices (action_id,device_id,position) VALUES (?,?,?)");
  actions.forEach((action, position) => {
    const result = insertAction.run(scenarioId, position, action.type, JSON.stringify(action.config));
    const deviceIds = Array.isArray(action.config.deviceIds) ? action.config.deviceIds :
      Number.isSafeInteger(action.config.deviceId) ? [action.config.deviceId] : [];
    deviceIds.forEach((deviceId, devicePosition) => insertDeviceLink.run(result.lastInsertRowid, deviceId, devicePosition));
  });
}

function conditionMatchesState(condition, event) {
  const config = condition.config;
  if (condition.type === "manual") return event.kind === "manual";
  if (condition.type === "time") {
    if (event.kind !== "schedule") return false;
    const now = event.at;
    return config.time === `${String(now.getHours()).padStart(2,"0")}:${String(now.getMinutes()).padStart(2,"0")}` &&
      Array.isArray(config.days) && config.days.includes(weekdayNames[now.getDay()]);
  }
  if (["motion_detected","door_open","door_closed"].includes(condition.type)) {
    const device = deviceById(config.deviceId, event.homeId);
    if (!device) return false;
    const expected = ["motion_detected","door_open"].includes(condition.type) ? 1 : 0;
    return Number(device.status) === expected;
  }
  if (condition.type.startsWith("temperature_")) {
    const device = deviceById(config.deviceId, event.homeId);
    const numericValue = device ? Number.parseFloat(String(device.value || "")) : NaN;
    if (!Number.isFinite(numericValue)) return false;
    return condition.type.endsWith("_above") ? numericValue > config.threshold : numericValue < config.threshold;
  }
  if (condition.type === "brightness_above") {
    const devices = config.deviceId
      ? [deviceById(config.deviceId, event.homeId)].filter(Boolean)
      : db.prepare("SELECT state_json FROM devices WHERE home_id=? AND type='light'").all(event.homeId);
    return devices.some(device => {
      const state = device.state_json ? parseJson(device.state_json, {}) : {};
      const brightness = Number(state.brightness);
      return Number.isFinite(brightness) && brightness > config.threshold;
    });
  }
  if (condition.type === "speaker_phrase") {
    if (event.kind !== "sensor" || event.type !== "speaker_phrase" ||
        Number(event.deviceId) !== Number(config.deviceId)) return false;
    const device = deviceById(config.deviceId, event.homeId);
    if (!device) return false;
    let spokenPhrase = normalizeVoicePhrase(event.phrase);
    const speakerName = normalizeVoicePhrase(device.name);
    if (speakerName && spokenPhrase.startsWith(speakerName)) {
      spokenPhrase = spokenPhrase.slice(speakerName.length).replace(/^[\s,.:;!?-]+/,"").trim();
    }
    return spokenPhrase === normalizeVoicePhrase(config.phrase);
  }
  return false;
}

function conditionTriggeredByEvent(condition, event) {
  if (event.kind === "schedule") return condition.type === "time" && conditionMatchesState(condition, event);
  if (event.kind === "manual") return condition.type === "manual";
  if (condition.type === "motion_detected" || condition.type.startsWith("door")) {
    return event.kind === "sensor" && event.type === condition.type && Number(event.deviceId) === Number(condition.config.deviceId);
  }
  if (condition.type.startsWith("temperature_")) {
    return event.kind === "sensor" && Number(event.deviceId) === Number(condition.config.deviceId) &&
      event.type === "temperature_changed";
  }
  if (condition.type === "brightness_above") {
    return event.kind === "sensor" && event.type === "brightness_changed" &&
      (!condition.config.deviceId || Number(event.deviceId) === Number(condition.config.deviceId));
  }
  if (condition.type === "speaker_phrase") {
    return event.kind === "sensor" && event.type === "speaker_phrase" &&
      Number(event.deviceId) === Number(condition.config.deviceId);
  }
  return false;
}

function scenarioTriggered(scenario, conditions, event) {
  if (event.kind === "manual") return true;
  if (!conditions.some(condition => conditionTriggeredByEvent(condition, event))) return false;
  const matches = conditions.map(condition => conditionMatchesState(condition, event));
  return scenario.condition_logic === "OR" ? matches.some(Boolean) : matches.every(Boolean);
}

function updateDevice(id, homeId, updater) {
  const device = deviceById(id, homeId);
  if (!device) throw new Error("Устройство больше не существует.");
  const state = parseJson(device.state_json || "{}", {});
  const next = updater({ ...device, state });
  db.prepare("UPDATE devices SET status=?,value=?,state_json=? WHERE id=? AND home_id=?")
    .run(next.status, next.value, JSON.stringify(next.state), id, homeId);
  return deviceById(id, homeId);
}

function thermostatTemperature(device) {
  const stateTemperature=Number(device.state.temperature);
  if(device.state.temperature!==null&&device.state.temperature!==undefined&&Number.isFinite(stateTemperature)) {
    return stateTemperature;
  }
  const valueTemperature=Number.parseFloat(String(device.value||""));
  return Number.isFinite(valueTemperature)?valueTemperature:22;
}

function deviceStatusUpdate(device, status) {
  if(device.type==="thermostat") {
    if(status===0) return {
      ...device,status,
      state:{...device.state,ac:false,heating:false}
    };
    const temperature=thermostatTemperature(device);
    return {
      ...device,status,value:`${temperature}°C`,
      state:{...device.state,temperature}
    };
  }
  if(device.type==="cleaner") {
    return {
      ...device,status,
      value:status===0?"На базе":"Готов к уборке",
      state:status===0?{...device.state,cleaning:false,currentRoute:""}:device.state
    };
  }
  if(device.type==="speaker") {
    const state=status===0?{...device.state,playback:"stopped"}:device.state;
    return {...device,status,value:speakerStateValue(state),state};
  }
  if(device.type==="lock"||device.type==="camera") {
    return {
      ...device,status,
      value:device.type==="lock"?(status?"Закрыта":"Открыта"):(status?"Включена":"Выключена")
    };
  }
  return {...device,status};
}

function setDeviceStatus(id, status, user, source = "vk") {
  if (user.role === "observer") throw userError("Ваша роль разрешает только просмотр устройств.");
  if (![0, 1].includes(status)) throw userError("Некорректное состояние устройства.");
  const previous = deviceById(id, user.homeId);
  if (!previous) throw userError("Устройство не найдено.");
  const device = updateDevice(id, user.homeId, item => deviceStatusUpdate(item,status));
  recordActivity("device.changed", `${device.name}: ${status ? "включено" : "выключено"}.`, {
    previousStatus:previous.status, status,
    state:parseJson(device.state_json || "{}", {})
  }, user.id, null, null, id, source, user.homeId);
  if (previous.status !== status && previous.type === "motion" && status === 1) {
    evaluateSensorEvent({ kind:"sensor", type:"motion_detected", deviceId:id, value:null, homeId:user.homeId });
  } else if (previous.status !== status && ["sensor","door"].includes(previous.type)) {
    evaluateSensorEvent({ kind:"sensor", type:status ? "door_open" : "door_closed", deviceId:id, value:null, homeId:user.homeId });
  }
  return device;
}

function runCleanerRoute(id, route, user, source = "vk") {
  if (user.role === "observer") throw userError("Ваша роль разрешает только просмотр устройств.");
  const device = deviceById(id, user.homeId);
  if (!device || device.type !== "cleaner") throw userError("Робот-пылесос не найден.");
  const state = parseJson(device.state_json || "{}", {});
  const routes = Array.isArray(state.routes) ? state.routes : [];
  if (typeof route !== "string" || !routes.includes(route)) throw userError("Выберите сохранённый маршрут.");
  const updated = updateDevice(id, user.homeId, item => ({
    ...item,
    status:1,
    value:`Убирает: ${route}`,
    state:{ ...item.state, routes, currentRoute:route, cleaning:true }
  }));
  recordActivity("device.cleaning_started", `${updated.name}: запущен маршрут «${route}».`, {
    route,state:parseJson(updated.state_json || "{}", {})
  }, user.id, null, null, id, source, user.homeId);
  return updated;
}

function waitForDelay(seconds, signal) {
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal.removeEventListener("abort", cancel);
      resolve();
    };
    const timer = setTimeout(finish, seconds * 1000);
    const cancel = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      const error = new Error("Выполнение отменено.");
      error.name = "AbortError";
      reject(error);
    };
    signal.addEventListener("abort", cancel, { once:true });
  });
}

async function executeAction(action, actorUserId, homeId, executionId, signal) {
  if (signal.aborted) {
    const error = new Error("Выполнение отменено.");
    error.name = "AbortError";
    throw error;
  }
  const config = action.config;
  const updateDeviceByAction = (id, updater) => {
    const device = updateDevice(id, homeId, updater);
    const stateLabel = Number(device.status) ? device.value || "включено" : "выключено";
    recordActivity("device.changed", `${device.name}: ${stateLabel}`, {
      status:device.status, value:device.value, state:parseJson(device.state_json || "{}", {})
    }, actorUserId, null, executionId, device.id, "site", homeId);
    return device;
  };
  if (action.type === "delay") {
    await waitForDelay(config.seconds, signal);
    return { delayedSeconds:config.seconds };
  }
  if (action.type === "notify" || action.type === "motion_notification" || action.type === "door_notification") {
    const message = action.type === "notify" ? config.message :
      action.type === "motion_notification" ? "Обнаружено движение." : "Обнаружено открытие двери.";
    recordActivity("notification.created", message, { notification:true }, actorUserId, null, executionId, null, "site", homeId);
    return { notification:message };
  }
  if (action.type === "security_arm") {
    const devices=config.deviceIds.map(id=>deviceById(id,homeId));
    if (devices.some(device=>!device) || !devices.some(device=>device.type==="lock") ||
        !devices.some(device=>device.type==="camera")) {
      throw new Error("Для включения охраны нужны выбранные замок и камера.");
    }
    devices.forEach(item=>updateDeviceByAction(item.id,device=>({
      ...device,status:1,value:device.type==="lock"?"Закрыта":"Включена"
    })));
    db.prepare("INSERT INTO home_states (home_id,state_key,state_value,updated_at) VALUES (?,'security','armed',CURRENT_TIMESTAMP) ON CONFLICT(home_id,state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP").run(homeId);
    recordActivity("security.changed", "Охрана включена: дверь и камера.", {
      security:"armed",deviceIds:config.deviceIds
    }, actorUserId, null, executionId, null, "site", homeId);
    return { security:"armed",deviceIds:config.deviceIds };
  }
  if (action.type === "all_off") {
    const devices = db.prepare("SELECT id,status,state_json,type FROM devices WHERE home_id=?").all(homeId);
    let devicesChanged = 0;
    const deviceIds = [];
    devices.forEach(device => {
      const state = parseJson(device.state_json || "{}", {});
      const activeClimate = device.type === "thermostat" && (state.ac === true || state.heating === true);
      const activeCleaner = device.type === "cleaner" && state.cleaning === true;
      if (!Number(device.status) && !activeClimate && !activeCleaner) return;
      updateDeviceByAction(device.id, item => ({
        ...item,
        status:0,
        value:item.type === "cleaner" ? "На базе" : item.value,
        state:item.type === "thermostat" ? { ...item.state, ac:false, heating:false } :
          item.type === "cleaner" ? { ...item.state, cleaning:false,currentRoute:"" } : item.state
      }));
      devicesChanged += 1;
      deviceIds.push(device.id);
    });
    return { devicesChanged, deviceIds };
  }
  if (action.type === "devices_on") {
    config.deviceIds.forEach(id => updateDeviceByAction(id, device => ({ ...device, status:1 })));
    return { devicesChanged:config.deviceIds.length, deviceIds:config.deviceIds };
  }
  if (action.type === "speaker_music") {
    const device = updateDeviceByAction(config.deviceId, item => {
      const voiceCommand = `${item.name} музыка`;
      return {
        ...item,status:1,value:speakerStateValue({...item.state,playback:"playing"}),
        state:{...item.state,playback:"playing",voiceCommand}
      };
    });
    const state = parseJson(device.state_json || "{}", {});
    return {deviceId:device.id,playback:state.playback,voiceCommand:state.voiceCommand};
  }
  if (action.type === "light_on" || action.type === "light_off") {
    const status = action.type === "light_on" ? 1 : 0;
    const device = updateDeviceByAction(config.deviceId, item => ({ ...item, status }));
    return { deviceId:device.id, status:device.status };
  }
  if (action.type === "brightness" || action.type === "light_mode" || action.type === "light_color") {
    const device = updateDeviceByAction(config.deviceId, item => {
      const state = { ...item.state };
      if (action.type === "brightness") state.brightness = config.brightness;
      if (action.type === "light_mode") {
        state.mode = config.mode;
        state.brightness = { warm:75, cool:90, night:20 }[config.mode];
      }
      if (action.type === "light_color") {
        state.mode = config.mode;
        state.brightness = { warm:75, cool:90, night:20 }[config.mode];
        delete state.color;
      }
      const value = `${state.brightness || 75}% · ${lightModeNames[state.mode] || lightModeNames.warm}${state.color ? ` · ${state.color}` : ""}`;
      return { ...item, state, value };
    });
    return { deviceId:device.id, state:parseJson(device.state_json || "{}", {}) };
  }
  if (action.type === "thermostat_set") {
    const device = updateDeviceByAction(config.deviceId, item => ({
      ...item, status:1, value:`${config.temperature}°C`,
      state:{ ...item.state, temperature:config.temperature }
    }));
    return { deviceId:device.id, temperature:config.temperature };
  }
  if (action.type === "cleaner_start") {
    const device = updateDeviceByAction(config.deviceId, item => ({
      ...item,status:1,value:`Убирает: ${config.route}`,
      state:{ ...item.state, currentRoute:config.route, cleaning:true }
    }));
    return { deviceId:device.id, route:config.route };
  }
  throw new Error(`Действие «${action.type}» не поддерживается.`);
}

async function executeScenarioRun(executionId, scenario, actorUserId, controller) {
  const signal = controller.signal;
  try {
    const actions = db.prepare("SELECT id,position,action_type AS type,config_json FROM scenario_actions WHERE scenario_id = ? ORDER BY position").all(scenario.id)
      .map(row => {
        const config = parseJson(row.config_json);
        const linkedDeviceIds = db.prepare("SELECT device_id FROM scenario_action_devices WHERE action_id=? ORDER BY position")
          .all(row.id).map(link => link.device_id);
        if (row.type === "devices_on" || row.type === "security_arm") {
          config.deviceIds = linkedDeviceIds.length ? linkedDeviceIds : config.deviceIds;
          if (!Array.isArray(config.deviceIds) || !config.deviceIds.length) throw new Error("Для действия не выбраны устройства.");
        }
        else if (Object.prototype.hasOwnProperty.call(config, "deviceId")) {
          if (linkedDeviceIds.length > 1) throw new Error("Для действия выбрано несколько устройств.");
          config.deviceId = linkedDeviceIds[0] ?? config.deviceId;
        }
        return { id:row.id, position:row.position, type:row.type, config };
      });
    if (!actions.length) throw new Error("В сценарии нет действий.");
    for (const action of actions) {
      if (signal.aborted) {
        const error = new Error("Выполнение отменено.");
        error.name = "AbortError";
        throw error;
      }
      const label = action.type;
      const step = db.prepare(`
        INSERT INTO scenario_execution_steps (execution_id,position,action_type,label,status)
        VALUES (?,?,?,?, 'running')
      `).run(executionId, action.position, action.type, label);
      try {
        const result = await executeAction(action, actorUserId, scenario.home_id, executionId, signal);
        db.prepare("UPDATE scenario_execution_steps SET status='completed',result_json=?,finished_at=CURRENT_TIMESTAMP WHERE id=?")
          .run(JSON.stringify(result), step.lastInsertRowid);
      } catch (error) {
        db.prepare("UPDATE scenario_execution_steps SET status=?,error_message=?,finished_at=CURRENT_TIMESTAMP WHERE id=?")
          .run(error.name === "AbortError" ? "cancelled" : "error", error.message, step.lastInsertRowid);
        throw error;
      }
    }
    db.prepare("UPDATE scenario_executions SET status='completed',finished_at=CURRENT_TIMESTAMP WHERE id=?").run(executionId);
    db.prepare("UPDATE scenarios SET last_run_at=CURRENT_TIMESTAMP,run_count=run_count+1 WHERE id=?").run(scenario.id);
    recordActivity("execution.completed", `Сценарий «${scenario.name}» выполнен.`, { status:"completed" }, actorUserId, scenario.id, executionId);
  } catch (error) {
    const cancelled = error.name === "AbortError";
    const status = cancelled ? "cancelled" : "error";
    db.prepare("UPDATE scenario_executions SET status=?,error_message=?,finished_at=CURRENT_TIMESTAMP WHERE id=?")
      .run(status, error.message, executionId);
    db.prepare("UPDATE scenarios SET last_run_at=CURRENT_TIMESTAMP,run_count=run_count+1 WHERE id=?").run(scenario.id);
    recordActivity(cancelled ? "execution.cancelled" : "execution.error",
      cancelled ? `Запуск сценария «${scenario.name}» отменён.` : `Ошибка сценария «${scenario.name}»: ${error.message}`,
      { status, error:error.message }, actorUserId, scenario.id, executionId);
  } finally {
    executionControllers.delete(executionId);
  }
}

function startScenarioExecution(scenario, actorUserId, reason, matchedConditions = [], triggerKey = null) {
  if (!scenarioHasActions(scenario.id)) throw userError("Добавьте хотя бы одно действие перед запуском сценария.");
  const insert = db.prepare(`
    INSERT INTO scenario_executions (home_id,scenario_id,scenario_name,owner_user_id,triggered_by,trigger_reason,matched_conditions_json,status,trigger_key)
    VALUES (?,?,?,?,?,?,?, 'running',?)
  `);
  let executionId;
  try {
    const result = db.transaction(() => {
      const inserted = insert.run(scenario.home_id, scenario.id, scenario.name, scenario.owner_user_id, actorUserId, reason, JSON.stringify(matchedConditions), triggerKey);
      recordActivity("execution.started", `Запущен сценарий «${scenario.name}».`, {
        reason, matchedConditions
      }, actorUserId, scenario.id, inserted.lastInsertRowid);
      return inserted.lastInsertRowid;
    })();
    executionId = result;
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE" && triggerKey) return null;
    throw error;
  }
  const controller = new AbortController();
  executionControllers.set(executionId, controller);
  void executeScenarioRun(executionId, scenario, actorUserId, controller);
  return executionId;
}

function startScenarioForUser(id, user, source = "vk") {
  if (user.role === "observer") throw userError("Ваша роль разрешает только просмотр сценариев.");
  const scenario = getScenarioForUser(Number(id), user);
  if (!scenario) throw userError("Сценарий не найден или недоступен.");
  const conditions = db.prepare(`
    SELECT condition_type AS type,config_json FROM scenario_conditions
    WHERE scenario_id=? ORDER BY position
  `).all(scenario.id).map(row => ({ type:row.type, ...parseJson(row.config_json) }));
  return startScenarioExecution(scenario, user.id, source, conditions, null);
}

function setScenarioActiveForUser(id, active, user) {
  if (user.role === "observer") throw userError("Ваша роль разрешает только просмотр сценариев.");
  if (![0, 1].includes(active)) throw userError("Некорректное состояние сценария.");
  const scenario = db.prepare("SELECT * FROM scenarios WHERE id=? AND home_id=?").get(Number(id), user.homeId);
  if (!scenario || !userCanManageScenario(scenario, user)) {
    throw userError("Сценарий не найден или вы не можете им управлять.");
  }
  if (active === 1 && !scenarioHasActions(scenario.id)) {
    throw userError("Добавьте хотя бы одно действие перед включением сценария.");
  }
  db.transaction(() => {
    db.prepare("UPDATE scenarios SET active=? WHERE id=?").run(active, scenario.id);
    recordActivity("scenario.toggled", `Сценарий «${scenario.name}» ${active ? "включён" : "выключен"}.`, {
      active
    }, user.id, scenario.id, null, null, "vk", user.homeId);
  })();
  return scenarioDetails(db.prepare("SELECT * FROM scenarios WHERE id=?").get(scenario.id));
}

function listVkUsers(homeId) {
  return db.prepare(`
    SELECT u.id,u.name,u.email,hm.role,l.vk_user_id,
      CASE WHEN h.owner_user_id=u.id THEN 1 ELSE 0 END AS is_owner
    FROM home_members hm
    JOIN users u ON u.id=hm.user_id
    JOIN homes h ON h.id=hm.home_id
    LEFT JOIN vk_links l ON l.user_id=u.id
    WHERE hm.home_id=?
    ORDER BY hm.joined_at,u.id
  `).all(homeId);
}

function setVkUserRole(id, role, actor) {
  if (actor.role !== "admin") throw userError("Управление пользователями доступно только администраторам.");
  const userId = Number(id);
  if (!Number.isSafeInteger(userId) || userId < 1 || userId === actor.id) {
    throw userError("Нельзя изменить доступ этого пользователя.");
  }
  if (!["user","observer"].includes(role)) throw userError("Недопустимый уровень доступа.");
  const target = db.prepare(`
    SELECT u.id,u.name,hm.role,h.owner_user_id
    FROM home_members hm JOIN users u ON u.id=hm.user_id JOIN homes h ON h.id=hm.home_id
    WHERE hm.home_id=? AND hm.user_id=?
  `).get(actor.homeId,userId);
  if (!target || target.owner_user_id === target.id) throw userError("Нельзя изменить доступ владельца дома.");
  db.prepare("UPDATE home_members SET role=? WHERE home_id=? AND user_id=?").run(role,actor.homeId,target.id);
  recordActivity("user.access_changed", `Администратор изменил уровень доступа пользователя «${target.name}».`, {
    userId:target.id, role
  }, actor.id, null, null, null, "vk", actor.homeId);
  return { ...target, role };
}

function executionDetails(execution) {
  return {
    ...execution,
    matched_conditions:parseJson(execution.matched_conditions_json, []),
    steps:db.prepare("SELECT id,position,action_type,label,status,result_json,error_message,started_at,finished_at FROM scenario_execution_steps WHERE execution_id=? ORDER BY position").all(execution.id)
      .map(step => ({ ...step, result:parseJson(step.result_json, null) }))
  };
}

function evaluateSensorEvent(event) {
  const scenarios = db.prepare(`
    SELECT * FROM scenarios s WHERE s.home_id=? AND s.active=1
      AND EXISTS (SELECT 1 FROM scenario_actions a WHERE a.scenario_id=s.id)
  `).all(event.homeId);
  scenarios.forEach(scenario => {
    const conditions = db.prepare("SELECT condition_type AS type,config_json FROM scenario_conditions WHERE scenario_id=? ORDER BY position").all(scenario.id)
      .map(row => ({ type:row.type, config:parseJson(row.config_json) }));
    if (!conditions.length || !scenarioTriggered(scenario, conditions, event)) return;
    const matched = conditions.filter(condition => conditionMatchesState(condition, event)).map(condition => ({ type:condition.type, config:condition.config }));
    startScenarioExecution(scenario, scenario.owner_user_id, event.kind === "schedule" ? "schedule" : "sensor", matched,
      event.triggerKey || null);
  });
}

function checkScheduledScenarios() {
  const now = new Date();
  const scenarios = db.prepare(`
    SELECT * FROM scenarios s WHERE s.active=1
      AND EXISTS (SELECT 1 FROM scenario_actions a WHERE a.scenario_id=s.id)
  `).all();
  const triggerKey = `schedule:${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,"0")}-${String(now.getDate()).padStart(2,"0")}:${String(now.getHours()).padStart(2,"0")}:${String(now.getMinutes()).padStart(2,"0")}`;
  scenarios.forEach(scenario => {
    const event = { kind:"schedule",at:now,triggerKey,homeId:scenario.home_id };
    const conditions = db.prepare("SELECT condition_type AS type,config_json FROM scenario_conditions WHERE scenario_id=? ORDER BY position").all(scenario.id)
      .map(row => ({ type:row.type, config:parseJson(row.config_json) }));
    if (!conditions.length || !scenarioTriggered(scenario, conditions, event)) return;
    const matched = conditions.filter(condition => conditionMatchesState(condition, event)).map(condition => ({ type:condition.type, config:condition.config }));
    try { startScenarioExecution(scenario, scenario.owner_user_id, "schedule", matched, triggerKey); }
    catch (error) { console.error(`Не удалось запустить сценарий ${scenario.id} по расписанию:`, error); }
  });
}

const scenarioScheduler = setInterval(checkScheduledScenarios, 15000);
scenarioScheduler.unref();

app.get("/api/csrf", (req, res) => {
  if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(32).toString("hex");
  res.json({ token: req.session.csrfToken });
});

app.post("/api/register", authLimiter, csrf, async (req, res) => {
  const name = clean(req.body.name);
  const email = clean(req.body.email).toLowerCase();
  const password = typeof req.body.password === "string" ? req.body.password : "";
  if (name.length < 2 || name.length > 60) return res.status(400).json({ error: "Имя должно содержать от 2 до 60 символов." });
  if (!emailOk(email)) return res.status(400).json({ error: "Введите корректный email." });
  if (password.length < 8 || password.length > 72) return res.status(400).json({ error: "Пароль должен содержать от 8 до 72 символов." });
  if (db.prepare("SELECT id FROM users WHERE email = ?").get(email)) return res.status(409).json({ error: "Аккаунт с таким email уже существует." });
  const hash = await bcrypt.hash(password, 12);
  let created;
  try {
    created = db.transaction(() => {
      const role = db.prepare("SELECT COUNT(*) AS n FROM users").get().n === 0 ? "admin" : "user";
      const result = db.prepare("INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)")
        .run(name,email,hash,role);
      const home = db.prepare("INSERT INTO homes (name,owner_user_id) VALUES (?,?)")
        .run(`${name} — Умный дом`,result.lastInsertRowid);
      db.prepare("INSERT INTO home_members (home_id,user_id,role) VALUES (?,?,'admin')")
        .run(home.lastInsertRowid,result.lastInsertRowid);
      db.prepare("INSERT INTO home_states (home_id,state_key,state_value) VALUES (?,'security','disarmed')")
        .run(home.lastInsertRowid);
      ensureStarterScenarios(home.lastInsertRowid);
      return {
        user:{ id:result.lastInsertRowid,name,email },
        homeId:home.lastInsertRowid
      };
    })();
  } catch (error) {
    if (error?.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res.status(409).json({ error: "Аккаунт с таким email уже существует." });
    }
    console.error("Не удалось создать аккаунт:",error);
    return res.status(500).json({ error: "Не удалось создать аккаунт." });
  }
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: "Не удалось создать сессию." });
    const membership = homeMembership(created.user.id,created.homeId);
    req.session.activeHomeId = created.homeId;
    req.session.user = sessionUserForHome(created.user,membership);
    req.session.csrfToken = crypto.randomBytes(32).toString("hex");
    res.status(201).json({ user: req.session.user, token: req.session.csrfToken });
  });
});

app.post("/api/login", authLimiter, csrf, async (req, res) => {
  const email = clean(req.body.email).toLowerCase();
  const password = typeof req.body.password === "string" ? req.body.password : "";
  const user = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: "Неверный email или пароль." });
  }
  const membership = preferredHomeMembership(user.id);
  if (!membership) return res.status(403).json({ error:"Для аккаунта не найден умный дом. Обратитесь к администратору." });
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: "Не удалось создать сессию." });
    req.session.activeHomeId = membership.home_id;
    req.session.user = sessionUserForHome(user,membership);
    req.session.csrfToken = crypto.randomBytes(32).toString("hex");
    res.json({ user: req.session.user, token: req.session.csrfToken });
  });
});

app.post("/api/logout", requireAuth, csrf, (req, res) => {
  req.session.destroy(error => {
    if (error) {
      console.error("Не удалось завершить сессию:",error);
      return res.status(500).json({ error:"Не удалось завершить сеанс. Попробуйте ещё раз." });
    }
    res.clearCookie("connect.sid");
    res.json({ ok:true });
  });
});

app.get("/api/homes", requireAuth, (req,res) => {
  const homes = db.prepare(`
    SELECT h.id,h.name,hm.role,h.owner_user_id
    FROM home_members hm JOIN homes h ON h.id=hm.home_id
    WHERE hm.user_id=?
    ORDER BY CASE WHEN h.owner_user_id=hm.user_id THEN 0 ELSE 1 END,hm.joined_at,h.id
  `).all(req.session.user.id).map(home => ({
    id:home.id,name:home.name,role:home.role,isOwner:home.owner_user_id===req.session.user.id,
    active:home.id===req.session.user.homeId
  }));
  res.json({ homes });
});

app.post("/api/homes/active", requireAuth, csrf, (req,res) => {
  const homeId = Number(req.body?.homeId);
  if (!Number.isSafeInteger(homeId) || homeId < 1) return res.status(400).json({ error:"Некорректный дом." });
  const membership = homeMembership(req.session.user.id,homeId);
  if (!membership) return res.status(403).json({ error:"Нет доступа к этому дому." });
  req.session.activeHomeId = homeId;
  req.session.user = sessionUserForHome(req.session.user,membership);
  db.prepare("UPDATE vk_links SET active_home_id=? WHERE user_id=?").run(homeId,req.session.user.id);
  res.json({ user:req.session.user });
});

app.post("/api/home-invitations", requireAuth, requireAdmin, csrf, (req,res) => {
  const role = req.body?.role;
  if (!["user","observer"].includes(role)) return res.status(400).json({ error:"Приглашённому можно назначить роль пользователя или наблюдателя." });
  const token = crypto.randomBytes(24).toString("base64url");
  const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
  db.prepare(`
    INSERT INTO home_invitations (token_hash,home_id,role,created_by,expires_at)
    VALUES (?,?,?,?,?)
  `).run(crypto.createHash("sha256").update(token).digest("hex"),
    req.session.user.homeId,role,req.session.user.id,expiresAt);
  res.status(201).json({ token,expiresAt,homeName:req.session.user.homeName,role });
});

app.get("/api/home-invitations/:token", (req,res) => {
  const token = req.params.token;
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(token)) {
    return res.status(404).json({ error:"Приглашение недействительно или истекло." });
  }
  const invitation = db.prepare(`
    SELECT i.role,i.expires_at,h.name AS home_name
    FROM home_invitations i JOIN homes h ON h.id=i.home_id
    WHERE i.token_hash=? AND i.expires_at>? AND i.accepted_at IS NULL
  `).get(crypto.createHash("sha256").update(token).digest("hex"),Date.now());
  if (!invitation) return res.status(404).json({ error:"Приглашение недействительно или истекло." });
  res.json({
    homeName:invitation.home_name,
    role:invitation.role === "observer" ? "observer" : "user",
    expiresAt:invitation.expires_at
  });
});

app.post("/api/home-invitations/accept", requireAuth, csrf, (req,res) => {
  const token = req.body?.token;
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(token)) {
    return res.status(400).json({ error:"Ссылка приглашения некорректна." });
  }
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  let accepted;
  try {
    accepted = db.transaction(() => {
      const invitation = db.prepare(`
        SELECT i.*,h.name AS home_name
        FROM home_invitations i JOIN homes h ON h.id=i.home_id
        WHERE i.token_hash=?
      `).get(tokenHash);
      if (!invitation || invitation.expires_at <= Date.now()) {
        throw userError("Приглашение недействительно или истекло.");
      }
      if (invitation.accepted_at !== null && invitation.accepted_by !== req.session.user.id) {
        throw userError("Это приглашение уже использовано.");
      }
      if (invitation.accepted_at !== null) {
        throw userError("Это приглашение уже использовано.");
      }
      if (homeMembership(req.session.user.id,invitation.home_id)) {
        throw userError("Этот аккаунт уже состоит в доме. Выйдите и войдите или зарегистрируйтесь под аккаунтом приглашённого.");
      }
      const role = invitation.role === "observer" ? "observer" : "user";
      db.prepare("INSERT INTO home_members (home_id,user_id,role) VALUES (?,?,?)")
        .run(invitation.home_id,req.session.user.id,role);
      const updated = db.prepare("UPDATE home_invitations SET accepted_by=?,accepted_at=? WHERE token_hash=? AND accepted_at IS NULL")
        .run(req.session.user.id,Date.now(),tokenHash);
      if (updated.changes !== 1) throw userError("Это приглашение уже использовано.");
      const activityId = recordActivity(
        "user.joined",
        `В дом «${invitation.home_name}» добавлен пользователь «${req.session.user.name}».`,
        { userId:req.session.user.id,role },
        req.session.user.id,null,null,null,"site",invitation.home_id,false
      );
      if (vkConfig) {
        enqueueHomeOwnerMemberNotification(db,{
          homeId:invitation.home_id,
          activityId,
          memberName:req.session.user.name,
          role
        });
      }
      return { homeId:invitation.home_id,homeName:invitation.home_name };
    })();
  } catch (error) {
    if (error?.isUserError) return res.status(409).json({ error:error.message });
    console.error("Не удалось принять приглашение:",error);
    return res.status(500).json({ error:"Не удалось принять приглашение." });
  }
  const membership = homeMembership(req.session.user.id,accepted.homeId);
  req.session.activeHomeId = accepted.homeId;
  req.session.user = sessionUserForHome(req.session.user,membership);
  db.prepare("UPDATE vk_links SET active_home_id=? WHERE user_id=?").run(accepted.homeId,req.session.user.id);
  res.json({ user:req.session.user,homeName:accepted.homeName });
});

app.delete("/api/homes/members/:userId", requireAuth, requireAdmin, csrf, (req,res) => {
  const userId = Number(req.params.userId);
  if (!Number.isSafeInteger(userId) || userId < 1 || userId === req.session.user.id) {
    return res.status(400).json({ error:"Нельзя удалить этого участника." });
  }
  const member = db.prepare(`
    SELECT hm.user_id,hm.role,h.owner_user_id FROM home_members hm
    JOIN homes h ON h.id=hm.home_id
    WHERE hm.home_id=? AND hm.user_id=?
  `).get(req.session.user.homeId,userId);
  if (!member) return res.status(404).json({ error:"Участник не найден." });
  if (member.owner_user_id === userId) return res.status(403).json({ error:"Владельца дома нельзя удалить." });
  if (member.role === "admin" && !req.session.user.isHomeOwner) {
    return res.status(403).json({ error:"Других администраторов может удалить только владелец дома." });
  }
  db.transaction(() => {
    db.prepare("DELETE FROM home_members WHERE home_id=? AND user_id=?").run(req.session.user.homeId,userId);
    db.prepare("DELETE FROM vk_pending_confirmations WHERE home_id=? AND user_id=?")
      .run(req.session.user.homeId,userId);
    db.prepare("DELETE FROM home_invitations WHERE home_id=? AND created_by=? AND accepted_at IS NULL")
      .run(req.session.user.homeId,userId);
    db.prepare("UPDATE vk_links SET active_home_id=NULL WHERE user_id=? AND active_home_id=?")
      .run(userId,req.session.user.homeId);
    recordActivity("user.removed", "Пользователь удалён из дома.", { userId }, req.session.user.id,
      null,null,null,"site",req.session.user.homeId);
  })();
  res.json({ ok:true });
});

app.get("/api/me", (req,res) => {
  if (!req.session.user) return res.json({ user:null });
  requireAuth(req,res,() => res.json({ user:req.session.user }));
});
app.get("/api/dashboard", requireAuth, (req, res) => {
  const homeId = req.session.user.homeId;
  const devices = db.prepare("SELECT * FROM devices WHERE home_id=? ORDER BY id").all(homeId);
  const scenarios = getVisibleScenarios(req.session.user);
  const notifications = db.prepare("SELECT * FROM notifications WHERE home_id=? AND (user_id IS NULL OR user_id=?) ORDER BY id DESC LIMIT 12").all(homeId,req.session.user.id);
  const activity = db.prepare("SELECT * FROM activity_logs WHERE home_id=? ORDER BY id DESC LIMIT 50").all(homeId)
    .map(row => ({ ...row, details:parseJson(row.details_json, {}) }));
  const security = db.prepare("SELECT state_value FROM home_states WHERE home_id=? AND state_key='security'").get(homeId)?.state_value || "disarmed";
  res.json({ devices, scenarios, notifications, activity, security });
});

app.get("/api/scenarios", requireAuth, (req, res) => {
  res.json({ scenarios:getVisibleScenarios(req.session.user) });
});

app.post("/api/scenarios", requireAuth, csrf, (req, res) => {
  if (req.session.user.role === "observer") return res.status(403).json({ error: "У вас нет прав на создание сценариев." });
  try {
    const data = validateScenarioPayload(req.body,req.session.user.homeId);
    const scenarioId = db.transaction(() => {
      const result = db.prepare(`
        INSERT INTO scenarios (home_id,name,description,icon,room,condition_logic,owner_user_id,active,created_at)
        VALUES (?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
      `).run(req.session.user.homeId,data.name,data.description,data.icon,data.room,data.conditionLogic,req.session.user.id,1);
      data.conditions.forEach((condition, position) => db.prepare(`
        INSERT INTO scenario_conditions (scenario_id,position,condition_type,config_json) VALUES (?,?,?,?)
      `).run(result.lastInsertRowid, position, condition.type, JSON.stringify(condition.config)));
      saveScenarioActions(result.lastInsertRowid, data.actions);
      recordActivity("scenario.created", `Создан сценарий «${data.name}».`, {
        description:data.description, conditions:data.conditions.length, actions:data.actions.length
      }, req.session.user.id, result.lastInsertRowid);
      return result.lastInsertRowid;
    })();
    res.status(201).json({ scenario:scenarioDetails(db.prepare("SELECT * FROM scenarios WHERE id=?").get(scenarioId)) });
  } catch (error) {
    if (error instanceof Error && !error.code) return res.status(400).json({ error:error.message });
    console.error("Не удалось создать сценарий:", error);
    res.status(500).json({ error:"Не удалось сохранить сценарий." });
  }
});

app.put("/api/scenarios/:id", requireAuth, csrf, (req, res) => {
  if (req.session.user.role === "observer") return res.status(403).json({ error:"У вас нет прав на изменение сценариев." });
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error:"Некорректный идентификатор сценария." });
  const scenario = db.prepare("SELECT * FROM scenarios WHERE id=? AND home_id=?").get(id,req.session.user.homeId);
  if (!scenario) return res.status(404).json({ error:"Сценарий не найден." });
  if (!userCanManageScenario(scenario, req.session.user)) return res.status(403).json({ error:"Можно редактировать только свои сценарии." });
  try {
    const data = validateScenarioPayload(req.body,req.session.user.homeId,true);
    db.transaction(() => {
      db.prepare(`
        UPDATE scenarios SET name=?,description=?,icon=?,room=?,condition_logic=? WHERE id=?
      `).run(data.name, data.description, data.icon, data.room, data.conditionLogic, id);
      db.prepare("DELETE FROM scenario_conditions WHERE scenario_id=?").run(id);
      db.prepare("DELETE FROM scenario_actions WHERE scenario_id=?").run(id);
      data.conditions.forEach((condition, position) => db.prepare(`
        INSERT INTO scenario_conditions (scenario_id,position,condition_type,config_json) VALUES (?,?,?,?)
      `).run(id, position, condition.type, JSON.stringify(condition.config)));
      saveScenarioActions(id, data.actions);
      if (!data.actions.length) db.prepare("UPDATE scenarios SET active=0 WHERE id=?").run(id);
      recordActivity("scenario.updated", `Изменён сценарий «${data.name}».`, {
        conditions:data.conditions.length, actions:data.actions.length
      }, req.session.user.id, id);
    })();
    res.json({ scenario:scenarioDetails(db.prepare("SELECT * FROM scenarios WHERE id=?").get(id)) });
  } catch (error) {
    if (error instanceof Error && !error.code) return res.status(400).json({ error:error.message });
    console.error(`Не удалось изменить сценарий ${id}:`, error);
    res.status(500).json({ error:"Не удалось сохранить изменения сценария." });
  }
});

app.delete("/api/scenarios/:id", requireAuth, csrf, (req, res) => {
  if (req.session.user.role === "observer") return res.status(403).json({ error:"У вас нет прав на удаление сценариев." });
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error:"Некорректный идентификатор сценария." });
  const scenario = db.prepare("SELECT * FROM scenarios WHERE id=? AND home_id=?").get(id,req.session.user.homeId);
  if (!scenario) return res.status(404).json({ error:"Сценарий не найден." });
  if (!userCanManageScenario(scenario, req.session.user)) return res.status(403).json({ error:"Можно удалить только свои сценарии." });
  db.transaction(() => {
    recordActivity("scenario.deleted", `Удалён сценарий «${scenario.name}».`, { name:scenario.name }, req.session.user.id, id);
    db.prepare("DELETE FROM scenarios WHERE id=?").run(id);
  })();
  res.json({ ok:true });
});

app.patch("/api/scenarios/:id", requireAuth, csrf, (req, res) => {
  if (req.session.user.role === "observer") return res.status(403).json({ error:"У вас нет прав на изменение сценариев." });
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error:"Некорректный идентификатор сценария." });
  const active = (req.body || {}).active;
  if (![0,1].includes(active)) return res.status(400).json({ error:"Некорректное состояние сценария." });
  const scenario = db.prepare("SELECT * FROM scenarios WHERE id=? AND home_id=?").get(id,req.session.user.homeId);
  if (!scenario) return res.status(404).json({ error:"Сценарий не найден." });
  if (!userCanManageScenario(scenario, req.session.user)) return res.status(403).json({ error:"Можно менять только свои сценарии." });
  if (active === 1 && !scenarioHasActions(id)) {
    return res.status(409).json({ error:"Добавьте хотя бы одно действие перед включением сценария." });
  }
  db.transaction(() => {
    db.prepare("UPDATE scenarios SET active=? WHERE id=?").run(active, id);
    recordActivity("scenario.toggled", `Сценарий «${scenario.name}» ${active ? "включён" : "выключен"}.`, { active }, req.session.user.id, id);
  })();
  res.json({ scenario:scenarioDetails(db.prepare("SELECT * FROM scenarios WHERE id=?").get(id)) });
});

app.post("/api/scenarios/:id/run", requireAuth, csrf, (req, res) => {
  if (req.session.user.role === "observer") return res.status(403).json({ error:"У вас нет прав на запуск сценариев." });
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error:"Некорректный идентификатор сценария." });
  const scenario = getScenarioForUser(id, req.session.user);
  if (!scenario) return res.status(404).json({ error:"Сценарий не найден." });
  if (!scenarioHasActions(id)) return res.status(409).json({ error:"Добавьте хотя бы одно действие перед запуском сценария." });
  try {
    const conditions = db.prepare("SELECT condition_type AS type,config_json FROM scenario_conditions WHERE scenario_id=? ORDER BY position").all(id)
      .map(row => ({ type:row.type, config:parseJson(row.config_json) }));
    const executionId = startScenarioExecution(scenario, req.session.user.id, "manual", conditions, null);
    res.status(202).json({ executionId, status:"running" });
  } catch (error) {
    console.error(`Не удалось запустить сценарий ${id}:`, error);
    res.status(500).json({ error:"Не удалось начать выполнение сценария." });
  }
});

app.get("/api/scenario-executions", requireAuth, (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
  const scenarioId = req.query.scenarioId === undefined ? null : Number(req.query.scenarioId);
  if (scenarioId !== null) {
    const scenario = getScenarioForUser(scenarioId, req.session.user);
    if (!scenario) return res.status(404).json({ error:"Сценарий не найден." });
  }
  const rows = scenarioId === null
    ? db.prepare(`
        SELECT e.* FROM scenario_executions e
        WHERE e.home_id=?
        ORDER BY e.id DESC LIMIT ?
      `).all(req.session.user.homeId,limit)
    : db.prepare("SELECT * FROM scenario_executions WHERE scenario_id=? AND home_id=? ORDER BY id DESC LIMIT ?")
      .all(scenarioId,req.session.user.homeId,limit);
  res.json({ executions:rows.map(executionDetails) });
});

app.get("/api/scenario-executions/:id", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error:"Некорректный идентификатор запуска." });
  const execution = db.prepare("SELECT * FROM scenario_executions WHERE id=? AND home_id=?").get(id,req.session.user.homeId);
  if (!execution) return res.status(404).json({ error:"Запуск не найден." });
  const scenario = execution.scenario_id ? db.prepare("SELECT * FROM scenarios WHERE id=?").get(execution.scenario_id) : null;
  const visible = Number(execution.home_id)===Number(req.session.user.homeId) &&
    (scenario ? userCanReadScenario(scenario, req.session.user) :
      req.session.user.role === "admin" || execution.owner_user_id === req.session.user.id);
  if (!visible) return res.status(403).json({ error:"Нет доступа к истории этого сценария." });
  res.json({ execution:executionDetails(execution) });
});

app.post("/api/scenario-executions/:id/cancel", requireAuth, csrf, (req, res) => {
  if (req.session.user.role === "observer") return res.status(403).json({ error:"У вас нет прав на отмену запусков." });
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error:"Некорректный идентификатор запуска." });
  const execution = db.prepare("SELECT * FROM scenario_executions WHERE id=? AND home_id=?").get(id,req.session.user.homeId);
  if (!execution) return res.status(404).json({ error:"Запуск не найден." });
  const scenario = execution.scenario_id ? db.prepare("SELECT * FROM scenarios WHERE id=?").get(execution.scenario_id) : null;
  if (scenario && !userCanManageScenario(scenario, req.session.user) &&
      execution.triggered_by !== req.session.user.id) return res.status(403).json({ error:"Нет прав на отмену этого запуска." });
  if (!scenario && req.session.user.role !== "admin" &&
      execution.owner_user_id !== req.session.user.id &&
      execution.triggered_by !== req.session.user.id) return res.status(403).json({ error:"Нет прав на отмену этого запуска." });
  if (execution.status !== "running") return res.status(409).json({ error:"Этот запуск уже завершён." });
  const controller = executionControllers.get(id);
  if (!controller) return res.status(409).json({ error:"Сервер перезапускался; выполнение уже не может быть отменено." });
  controller.abort();
  res.json({ ok:true });
});

app.get("/api/activity", requireAuth, (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const activity = db.prepare("SELECT * FROM activity_logs WHERE home_id=? ORDER BY id DESC LIMIT ?").all(req.session.user.homeId,limit)
    .map(row => ({ ...row, details:parseJson(row.details_json, {}) }));
  res.json({ activity });
});

app.get("/api/activity/:id", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error:"Некорректный идентификатор события." });
  const event = db.prepare("SELECT * FROM activity_logs WHERE id=? AND home_id=?").get(id,req.session.user.homeId);
  if (!event) return res.status(404).json({ error:"Событие не найдено." });
  res.json({ event:{ ...event, details:parseJson(event.details_json, {}) } });
});

app.post("/api/sensor-events", requireAuth, csrf, (req, res) => {
  if (req.session.user.role === "observer") return res.status(403).json({ error:"Недостаточно прав для изменения состояния датчиков." });
  const body = req.body || {};
  const type = body.type;
  const supported = new Set([
    "motion_detected","door_open","door_closed","temperature_changed","speaker_phrase","sunset","sunrise"
  ]);
  if (!supported.has(type)) return res.status(400).json({ error:"Тип события датчика не поддерживается." });
  const noDeviceEvent = ["sunrise","sunset"].includes(type);
  const deviceId = noDeviceEvent ? null : Number(body.deviceId);
  const device = deviceId === null ? null : Number.isSafeInteger(deviceId) ? deviceById(deviceId,req.session.user.homeId) : null;
  if (!noDeviceEvent && !device) return res.status(404).json({ error:"Датчик не найден." });
  const phrase = type === "speaker_phrase" ? clean(body.phrase) : null;
  if (type === "speaker_phrase") {
    if (device.type !== "speaker") return res.status(400).json({ error:"Для голосовых фраз нужна колонка." });
    if (phrase.length < 1 || phrase.length > 120 || !normalizeVoicePhrase(phrase)) {
      return res.status(400).json({ error:"Введите распознанную фразу длиной от 1 до 120 символов." });
    }
  }
  const value = body.value === undefined ? null : Number(body.value);
  if (type === "temperature_changed") {
    const maximum = 60;
    const minimum = -30;
    if (!Number.isFinite(value) || value < minimum || value > maximum) return res.status(400).json({ error:"Значение датчика вне допустимого диапазона." });
    if (device.type !== "thermostat") return res.status(400).json({ error:"Для температуры нужен термостат." });
  } else if (type.startsWith("motion") && device.type !== "motion") {
    return res.status(400).json({ error:"Для движения нужен датчик движения." });
  } else if (type.startsWith("door") && !["sensor","door"].includes(device.type)) {
    return res.status(400).json({ error:"Для двери нужен датчик открытия." });
  }
  if (device) {
    const status = type === "motion_detected" || type === "door_open" ? 1 :
      type === "door_closed" ? 0 : Number(device.status);
    const reading = type === "temperature_changed" ? `${value}°C` :
      type === "speaker_phrase" ? `Фраза: ${phrase}` : sensorEventNames[type];
    updateDevice(device.id,req.session.user.homeId,item => ({
      ...item,status,value:reading,
      state:{
        ...item.state,reading:value,
        ...(type==="speaker_phrase"?{lastPhrase:phrase}:{}),
        ...(type==="temperature_changed"&&item.type==="thermostat"?{temperature:value}:{})
      }
    }));
  }
  const event = { kind:"sensor", type, deviceId, value, ...(phrase?{phrase}:{}), homeId:req.session.user.homeId };
  recordActivity("sensor.triggered", `${device ? device.name + ": " : ""}${sensorEventNames[type]}${phrase?` «${phrase}»`:""}`, {
    type, value, deviceId, ...(phrase?{phrase}:{})
  }, req.session.user.id, null, null, deviceId, "site", req.session.user.homeId);
  try {
    evaluateSensorEvent(event);
    res.status(202).json({ accepted:true });
  } catch (error) {
    console.error("Не удалось обработать событие датчика:", error);
    res.status(500).json({ error:"Не удалось обработать событие датчика." });
  }
});

app.post("/api/devices", requireAuth, csrf, (req, res) => {
  if (req.session.user.role === "observer") return res.status(403).json({ error:"У вас нет прав на добавление устройств." });
  const body=req.body||{};
  const name=clean(body.name);
  const room=clean(body.room);
  const type=body.type;
  const deviceTypes={
    light:["Лампа","☼"],thermostat:["Термостат","◉"],camera:["Камера","◎"],
    lock:["Замок","▣"],speaker:["Колонка","♫"],motion:["Датчик движения","⌁"],
    sensor:["Датчик двери","⌑"],cleaner:["Робот-пылесос","◉"]
  };
  if (name.length<2||name.length>60) return res.status(400).json({ error:"Название устройства должно содержать от 2 до 60 символов." });
  if (room.length<1||room.length>80) return res.status(400).json({ error:"Укажите комнату длиной не более 80 символов." });
  if (!Object.prototype.hasOwnProperty.call(deviceTypes,type)) return res.status(400).json({ error:"Выберите поддерживаемый тип устройства." });
  const icon=deviceTypes[type][1];
  const value=type==="cleaner"?"На базе":type==="motion"?"Ожидание":type==="sensor"?"Закрыта":
    type==="speaker"?"Музыка выключена · Bluetooth выключен":"Выключено";
  const state=type==="cleaner"
    ?{routes:["Кухня","Спальня","Гостиная","Полный маршрут"],currentRoute:"",cleaning:false}
    :type==="speaker"?{playback:"stopped",bluetooth:false}:{};
  const result=db.prepare(`
    INSERT INTO devices (home_id,name,type,room,status,value,icon,state_json) VALUES (?,?,?, ?,0,?,?,?)
  `).run(req.session.user.homeId,name,type,room,value,icon,JSON.stringify(state));
  const device=deviceById(result.lastInsertRowid,req.session.user.homeId);
  recordActivity("device.created",`Добавлено устройство «${device.name}» (${device.room}).`,{
    name:device.name,type:device.type,room:device.room
  },req.session.user.id,null,null,device.id,"site",req.session.user.homeId);
  res.status(201).json({device});
});

function getScenarioDeviceReferences(deviceId, homeId) {
  const scenarios = db.prepare("SELECT id,name FROM scenarios WHERE home_id=? ORDER BY id").all(homeId);
  const linkedActionIds = new Set(db.prepare(`
    SELECT link.action_id FROM scenario_action_devices link
    JOIN scenario_actions action ON action.id=link.action_id
    JOIN scenarios scenario ON scenario.id=action.scenario_id
    WHERE link.device_id=? AND scenario.home_id=?
  `).all(deviceId,homeId).map(row=>row.action_id));
  return scenarios.map(scenario=>{
    const actions = db.prepare(`
      SELECT id,action_type AS type,config_json FROM scenario_actions
      WHERE scenario_id=? ORDER BY position
    `).all(scenario.id).map(action=>{
      const parsed=parseJson(action.config_json,{});
      const config=isObject(parsed)?parsed:{};
      const linkedDeviceIds=db.prepare(`
        SELECT device_id FROM scenario_action_devices WHERE action_id=? ORDER BY position
      `).all(action.id).map(row=>Number(row.device_id));
      const configDeviceIds=Array.isArray(config.deviceIds)?config.deviceIds.map(Number):[];
      return {
        ...action,config,linkedDeviceIds,
        referencesDevice:linkedActionIds.has(action.id)||
          Number(config.deviceId)===Number(deviceId)||configDeviceIds.includes(Number(deviceId))
      };
    }).filter(action=>action.referencesDevice);
    const conditions = db.prepare(`
      SELECT id,config_json FROM scenario_conditions WHERE scenario_id=? ORDER BY position
    `).all(scenario.id).filter(condition=>{
      const parsed=parseJson(condition.config_json,{});
      return isObject(parsed)&&Number(parsed.deviceId)===Number(deviceId);
    });
    return { ...scenario,actions,conditions };
  }).filter(scenario=>scenario.actions.length||scenario.conditions.length);
}

function compactScenarioActionPositions(scenarioId) {
  const actions=db.prepare("SELECT id FROM scenario_actions WHERE scenario_id=? ORDER BY position,id").all(scenarioId);
  if(!actions.length) return;
  db.prepare("UPDATE scenario_actions SET position=position+100 WHERE scenario_id=?").run(scenarioId);
  const updatePosition=db.prepare("UPDATE scenario_actions SET position=? WHERE id=?");
  actions.forEach((action,position)=>updatePosition.run(position,action.id));
}

function unlinkDeviceFromScenario(scenario, deviceId) {
  const deleteAction=db.prepare("DELETE FROM scenario_actions WHERE id=? AND scenario_id=?");
  const updateAction=db.prepare("UPDATE scenario_actions SET config_json=? WHERE id=? AND scenario_id=?");
  const deleteActionDevices=db.prepare("DELETE FROM scenario_action_devices WHERE action_id=?");
  const insertActionDevice=db.prepare(`
    INSERT INTO scenario_action_devices (action_id,device_id,position) VALUES (?,?,?)
  `);
  scenario.actions.forEach(action=>{
    if(action.type==="devices_on") {
      const referencedIds=[...new Set([
        ...(Array.isArray(action.config.deviceIds)?action.config.deviceIds.map(Number):[]),
        ...action.linkedDeviceIds
      ])].filter(id=>id!==Number(deviceId));
      if(!referencedIds.length) {
        deleteAction.run(action.id,scenario.id);
        return;
      }
      const config={...action.config,deviceIds:referencedIds};
      delete config.deviceId;
      updateAction.run(JSON.stringify(config),action.id,scenario.id);
      deleteActionDevices.run(action.id);
      referencedIds.forEach((id,position)=>insertActionDevice.run(action.id,id,position));
      return;
    }
    deleteAction.run(action.id,scenario.id);
  });
  scenario.conditions.forEach(condition=>{
    db.prepare("DELETE FROM scenario_conditions WHERE id=? AND scenario_id=?").run(condition.id,scenario.id);
  });
  compactScenarioActionPositions(scenario.id);
  const hasActions=scenarioHasActions(scenario.id);
  const hasConditions=Boolean(db.prepare("SELECT 1 FROM scenario_conditions WHERE scenario_id=? LIMIT 1").get(scenario.id));
  if(!hasActions||!hasConditions) db.prepare("UPDATE scenarios SET active=0 WHERE id=?").run(scenario.id);
}

app.delete("/api/devices/:id", requireAuth, csrf, (req, res) => {
  if (req.session.user.role === "observer") return res.status(403).json({ error:"У вас нет прав на удаление устройств." });
  const id=Number(req.params.id);
  if (!Number.isSafeInteger(id)||id<1) return res.status(400).json({ error:"Некорректный идентификатор устройства." });
  const device=deviceById(id,req.session.user.homeId);
  if (!device) return res.status(404).json({ error:"Устройство не найдено." });
  const removeReferences=req.body?.removeScenarioReferences===true;
  const references=getScenarioDeviceReferences(id,req.session.user.homeId);
  if(references.length&&!removeReferences) {
    const names=[...new Set(references.map(scenario=>scenario.name))];
    return res.status(409).json({
      error:`Устройство используется в сценариях: ${names.map(name=>`«${name}»`).join(", ")}. При подтверждении связанные с этим устройством действия и условия будут удалены; остальные настройки сохранятся.`,
      scenarioNames:names,
      requiresConfirmation:true
    });
  }
  try {
    db.transaction(()=>{
      const currentReferences=getScenarioDeviceReferences(id,req.session.user.homeId);
      if(currentReferences.length&&!removeReferences) throw userError("Устройство уже используется в сценарии. Повторите удаление после подтверждения.");
      currentReferences.forEach(scenario=>unlinkDeviceFromScenario(scenario,id));
      recordActivity("device.deleted",`Удалено устройство «${device.name}».`,{
        name:device.name,type:device.type,room:device.room,
        unlinkedScenarios:currentReferences.map(scenario=>scenario.name)
      },req.session.user.id,null,null,id,"site",req.session.user.homeId);
      db.prepare("DELETE FROM devices WHERE id=? AND home_id=?").run(id,req.session.user.homeId);
    })();
  } catch(error) {
    if(error?.isUserError) return res.status(409).json({error:error.message});
    console.error(`Не удалось удалить устройство ${id}:`,error);
    return res.status(500).json({error:"Не удалось удалить устройство и связанные с ним ссылки."});
  }
  res.json({ok:true,removedScenarioReferences:references.length});
});

app.patch("/api/devices/:id", requireAuth, csrf, (req, res) => {
  if (req.session.user.role === "observer") return res.status(403).json({ error:"У вас нет прав на управление устройствами." });
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error:"Некорректный идентификатор устройства." });
  const previous = deviceById(id,req.session.user.homeId);
  if (!previous) return res.status(404).json({ error:"Устройство не найдено." });
  const body=req.body||{};
  if (Object.prototype.hasOwnProperty.call(body,"status")) {
    if (![0,1].includes(body.status)) return res.status(400).json({ error:"Некорректное состояние устройства." });
    const device = updateDevice(id,req.session.user.homeId,item => deviceStatusUpdate(item,body.status));
    recordActivity("device.changed", `${device.name}: ${body.status ? "включено" : "выключено"}.`, {
      previousStatus:previous.status, status:body.status,
      state:parseJson(device.state_json||"{}",{})
    }, req.session.user.id, null, null, id,"site",req.session.user.homeId);
    if (previous.status !== body.status && previous.type === "motion" && body.status === 1) {
      evaluateSensorEvent({ kind:"sensor", type:"motion_detected", deviceId:id, value:null,homeId:req.session.user.homeId });
    } else if (previous.status !== body.status && ["sensor","door"].includes(previous.type)) {
      evaluateSensorEvent({ kind:"sensor", type:body.status ? "door_open" : "door_closed", deviceId:id, value:null,homeId:req.session.user.homeId });
    }
    return res.json({ device });
  }
  if (body.music !== undefined) {
    if (previous.type !== "speaker") return res.status(400).json({ error:"Музыкой можно управлять только на колонке." });
    if (typeof body.music !== "boolean") return res.status(400).json({ error:"Укажите, нужно ли включить музыку." });
    const device=updateDevice(id,req.session.user.homeId,item=>{
      const state={...item.state,playback:body.music?"playing":"stopped"};
      if(body.music) state.voiceCommand=`${item.name} музыка`;
      return {
        ...item,status:body.music?1:item.status,
        value:speakerStateValue(state),state
      };
    });
    recordActivity("device.music_changed",`${device.name}: музыка ${body.music?"включена":"выключена"}.`,{
      playback:body.music?"playing":"stopped",state:parseJson(device.state_json||"{}",{})
    },req.session.user.id,null,null,id,"site",req.session.user.homeId);
    return res.json({device});
  }
  if (body.bluetooth !== undefined) {
    if (previous.type !== "speaker") return res.status(400).json({ error:"Bluetooth доступен только на колонке." });
    if (typeof body.bluetooth !== "boolean") return res.status(400).json({ error:"Укажите, нужно ли включить Bluetooth." });
    const device=updateDevice(id,req.session.user.homeId,item=>{
      const state={...item.state,bluetooth:body.bluetooth};
      return {
        ...item,status:body.bluetooth?1:item.status,
        value:speakerStateValue(state),state
      };
    });
    recordActivity("device.bluetooth_changed",`${device.name}: Bluetooth ${body.bluetooth?"включён":"выключен"}.`,{
      bluetooth:body.bluetooth,state:parseJson(device.state_json||"{}",{})
    },req.session.user.id,null,null,id,"site",req.session.user.homeId);
    return res.json({device});
  }
  if (body.temperature !== undefined) {
    const temperature=Number(body.temperature);
    if(previous.type!=="thermostat") return res.status(400).json({error:"Температуру можно изменить только на термостате."});
    if(!Number.isFinite(temperature)||temperature<5||temperature>35||Math.round(temperature*2)!==temperature*2) {
      return res.status(400).json({error:"Температура должна быть от 5 до 35 °C с шагом 0,5 °C."});
    }
    const device=updateDevice(id,req.session.user.homeId,item=>({
      ...item,status:1,value:`${temperature}°C`,state:{...item.state,temperature,reading:temperature}
    }));
    recordActivity("device.temperature_changed",`${device.name}: температура ${temperature}°C.`,{
      temperature,state:parseJson(device.state_json||"{}",{})
    },req.session.user.id,null,null,id,"site",req.session.user.homeId);
    evaluateSensorEvent({
      kind:"sensor",type:"temperature_changed",deviceId:id,value:temperature,homeId:req.session.user.homeId
    });
    return res.json({device});
  }
  if (previous.type === "cleaner" && body.addRoute !== undefined) {
    const route=clean(body.addRoute);
    if (route.length<2||route.length>40) return res.status(400).json({ error:"Название маршрута должно содержать от 2 до 40 символов." });
    const state=parseJson(previous.state_json||"{}",{});
    const routes=Array.isArray(state.routes)?state.routes:["Кухня","Спальня","Гостиная","Полный маршрут"];
    if (routes.some(item=>String(item).toLocaleLowerCase("ru")===route.toLocaleLowerCase("ru"))) {
      return res.status(409).json({ error:"Такой маршрут уже существует." });
    }
    if (routes.length>=20) return res.status(400).json({ error:"Можно сохранить не более 20 маршрутов." });
    const device=updateDevice(id,req.session.user.homeId,item=>({...item,state:{...item.state,routes:[...routes,route]}}));
    recordActivity("device.route_added",`${device.name}: добавлен маршрут «${route}».`,{
      route,routes:(parseJson(device.state_json||"{}",{}).routes||[])
    },req.session.user.id,null,null,id,"site",req.session.user.homeId);
    return res.json({device});
  }
  if (previous.type === "cleaner" && body.route !== undefined) {
    const route=clean(body.route);
    const state=parseJson(previous.state_json||"{}",{});
    const routes=Array.isArray(state.routes)?state.routes:["Кухня","Спальня","Гостиная","Полный маршрут"];
    if (!routes.includes(route)) return res.status(400).json({ error:"Выберите сохранённый маршрут." });
    const device=updateDevice(id,req.session.user.homeId,item=>({
      ...item,status:1,value:`Убирает: ${route}`,
      state:{...item.state,routes,currentRoute:route,cleaning:true}
    }));
    recordActivity("device.cleaning_started",`${device.name}: запущен маршрут «${route}».`,{
      route,state:parseJson(device.state_json||"{}",{})
    },req.session.user.id,null,null,id,"site",req.session.user.homeId);
    return res.json({device});
  }
  if (previous.type === "thermostat") {
    return res.status(400).json({ error:"Укажите температуру для термостата." });
  }
  if (previous.type !== "light") return res.status(400).json({ error:"Это устройство не поддерживает настройки освещения." });
  if (body.brightness !== undefined) {
    const brightness=Number(body.brightness);
    if (!Number.isInteger(brightness)||brightness<1||brightness>100) return res.status(400).json({ error:"Яркость должна быть от 1 до 100%." });
    const previousBrightness=Number(parseJson(previous.state_json||"{}",{}).brightness);
    const device=updateDevice(id,req.session.user.homeId,item=>{
      const state={...item.state,brightness};
      const mode=state.mode||"warm";
      return {...item,state,value:`${brightness}% · ${lightModeNames[mode]||lightModeNames.warm}`};
    });
    recordActivity("device.brightness_changed",`${device.name}: яркость ${brightness}%.`,{
      brightness, state:parseJson(device.state_json||"{}",{})
    },req.session.user.id,null,null,id,"site",req.session.user.homeId);
    if(!Number.isFinite(previousBrightness)||previousBrightness!==brightness) {
      evaluateSensorEvent({
        kind:"sensor",type:"brightness_changed",deviceId:id,value:brightness,homeId:req.session.user.homeId
      });
    }
    return res.json({device});
  }
  if (body.mode !== undefined) {
    if (!["warm","cool","night"].includes(body.mode)) return res.status(400).json({ error:"Выберите допустимый режим освещения." });
    const previousBrightness=Number(parseJson(previous.state_json||"{}",{}).brightness);
    const brightness={warm:75,cool:90,night:20}[body.mode];
    const device=updateDevice(id,req.session.user.homeId,item=>({
      ...item,value:`${brightness}% · ${lightModeNames[body.mode]}`,
      state:{...item.state,mode:body.mode,brightness}
    }));
    recordActivity("device.light_mode_changed",`${device.name}: режим «${lightModeNames[body.mode]}».`,{
      mode:body.mode,brightness
    },req.session.user.id,null,null,id,"site",req.session.user.homeId);
    if(!Number.isFinite(previousBrightness)||previousBrightness!==brightness) {
      evaluateSensorEvent({
        kind:"sensor",type:"brightness_changed",deviceId:id,value:brightness,homeId:req.session.user.homeId
      });
    }
    return res.json({device});
  }
  res.status(400).json({ error:"Укажите новое состояние или настройку освещения." });
});

app.get("/api/users", requireAuth, requireAdmin, (req, res) => {
  res.json({ users:listVkUsers(req.session.user.homeId) });
});
app.patch("/api/users/:id/role", requireAuth, requireAdmin, csrf, (req, res) => {
  const role = req.body.role;
  if (!["user","observer"].includes(role)) return res.status(400).json({ error: "Приглашённым участникам нельзя назначить роль администратора." });
  if (Number(req.params.id) === req.session.user.id) return res.status(400).json({ error: "Нельзя изменить собственную роль." });
  const member = db.prepare(`
    SELECT hm.user_id,hm.role,h.owner_user_id FROM home_members hm
    JOIN homes h ON h.id=hm.home_id WHERE hm.home_id=? AND hm.user_id=?
  `).get(req.session.user.homeId,Number(req.params.id));
  if (!member) return res.status(404).json({ error:"Участник не найден." });
  if (member.owner_user_id === member.user_id) return res.status(403).json({ error:"Роль владельца дома нельзя изменить." });
  if (member.role === "admin" && !req.session.user.isHomeOwner) {
    return res.status(403).json({ error:"Изменять роль администраторов может только владелец дома." });
  }
  db.prepare("UPDATE home_members SET role=? WHERE home_id=? AND user_id=?")
    .run(role,req.session.user.homeId,member.user_id);
  recordActivity("user.access_changed","Изменена роль участника дома.",{ userId:member.user_id,role },
    req.session.user.id,null,null,null,"site",req.session.user.homeId);
  res.json({ ok: true });
});

app.get("/api/vk/link-status", requireAuth, (req, res) => {
  const link = db.prepare("SELECT vk_user_id,linked_at FROM vk_links WHERE user_id=?").get(req.session.user.id);
  res.json({ configured:Boolean(vkConfig), linked:Boolean(link), linkedAt:link?.linked_at || null });
});

app.post("/api/vk/link-code", requireAuth, csrf, (req, res) => {
  if (!vkConfig) return res.status(503).json({ error:"Интеграция VK ещё не настроена сервером." });
  if (db.prepare("SELECT 1 FROM vk_links WHERE user_id=?").get(req.session.user.id)) {
    return res.status(409).json({ error:"VK уже связан с этим аккаунтом." });
  }
  try {
    res.status(201).json(createLinkCode(db,req.session.user.id,Date.now(),req.session.user.homeId));
  } catch (error) {
    console.error("Не удалось создать код привязки VK:", error);
    res.status(500).json({ error:"Не удалось создать код привязки." });
  }
});

app.delete("/api/vk/link", requireAuth, csrf, (req, res) => {
  const result = db.prepare("DELETE FROM vk_links WHERE user_id=?").run(req.session.user.id);
  db.prepare("DELETE FROM vk_link_codes WHERE user_id=?").run(req.session.user.id);
  db.prepare("DELETE FROM vk_pending_confirmations WHERE user_id=?").run(req.session.user.id);
  if (result.changes) notifyDashboard(null,req.session.user.homeId);
  res.json({ ok:true, unlinked:result.changes > 0 });
});

app.get("/api/vk/links", requireAuth, requireAdmin, (req, res) => {
  res.json({ users:listVkUsers(req.session.user.homeId) });
});

app.delete("/api/vk/links/:userId", requireAuth, requireAdmin, csrf, (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ error:"Некорректный пользователь." });
  if (!homeMembership(userId,req.session.user.homeId)) return res.status(404).json({ error:"Пользователь не найден в этом доме." });
  const result = db.prepare(`
    DELETE FROM vk_links WHERE user_id=? AND user_id IN (
      SELECT user_id FROM home_members WHERE home_id=?
    )
  `).run(userId,req.session.user.homeId);
  db.prepare("DELETE FROM vk_link_codes WHERE user_id=?").run(userId);
  db.prepare("DELETE FROM vk_pending_confirmations WHERE user_id=? AND home_id=?").run(userId,req.session.user.homeId);
  if (result.changes) notifyDashboard(null,req.session.user.homeId);
  res.json({ ok:true, unlinked:result.changes > 0 });
});

app.get("/api/events", requireAuth, (req, res) => {
  res.status(200).set({
    "Content-Type":"text/event-stream",
    "Cache-Control":"no-cache, no-transform",
    "Connection":"keep-alive",
    "X-Accel-Buffering":"no"
  });
  res.flushHeaders();
  res.write("retry: 3000\n\n");
  const client = { response:res,homeId:req.session.user.homeId };
  eventClients.add(client);
  const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 25000);
  heartbeat.unref();
  res.on("close", () => {
    clearInterval(heartbeat);
    eventClients.delete(client);
  });
});

const vkServices = {
  listDevices:homeId => db.prepare("SELECT * FROM devices WHERE home_id=? ORDER BY id").all(homeId),
  listRecentEvents:homeId => db.prepare("SELECT message,created_at FROM activity_logs WHERE home_id=? ORDER BY id DESC LIMIT 5").all(homeId),
  getDevice:(id,homeId) => deviceById(Number(id),homeId),
  setDeviceStatus,
  runCleanerRoute,
  listScenarios:user => getVisibleScenarios(user),
  getScenario:(id, user) => {
    const scenario = getScenarioForUser(Number(id), user);
    return scenario ? scenarioDetails(scenario) : null;
  },
  setScenarioActive:setScenarioActiveForUser,
  canManageScenario:(id, user) => {
    const scenario = db.prepare("SELECT * FROM scenarios WHERE id=? AND home_id=?").get(Number(id),user.homeId);
    return Boolean(scenario && userCanManageScenario(scenario, user));
  },
  startScenario:startScenarioForUser,
  getSecurityState:homeId => db.prepare("SELECT state_value FROM home_states WHERE home_id=? AND state_key='security'").get(homeId)?.state_value || "disarmed",
  listUsers:listVkUsers,
  getUser:(id,homeId) => db.prepare("SELECT u.id,u.name,hm.role FROM users u JOIN home_members hm ON hm.user_id=u.id WHERE u.id=? AND hm.home_id=?")
    .get(Number(id),homeId) || null,
  setUserRole:setVkUserRole,
  notifyDashboard:homeId => notifyDashboard(null,homeId)
};
if (vkConfig) {
  createVkIntegration(app, vkConfig, db, vkServices);
} else {
  console.info("VK Callback API integration is not configured.");
}

app.use("/api",(req,res) => res.status(404).json({ error:"Маршрут API не найден." }));
app.use("/img", express.static(path.join(__dirname, "img")));
app.use(express.static(path.join(__dirname, "public")));
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

app.listen(PORT, HOST, () => console.log(`Crocket Home слушает ${HOST}:${PORT}`));
