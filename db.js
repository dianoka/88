const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");

const dataDir = process.env.SMART_HOME_DATA_DIR || path.join(__dirname, "data");
fs.mkdirSync(dataDir, { recursive: true });
const dbPath = process.env.SMART_HOME_DB_PATH || path.join(dataDir, "smart-home.sqlite");
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin','user','observer')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS homes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  owner_user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(owner_user_id) REFERENCES users(id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS home_members (
  home_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','user','observer')),
  joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(home_id,user_id),
  FOREIGN KEY(home_id) REFERENCES homes(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS home_members_user ON home_members(user_id,home_id);
CREATE TABLE IF NOT EXISTS home_invitations (
  token_hash TEXT PRIMARY KEY,
  home_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','user','observer')),
  created_by INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_by INTEGER,
  accepted_at INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(home_id) REFERENCES homes(id) ON DELETE CASCADE,
  FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY(accepted_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS home_invitations_home ON home_invitations(home_id,expires_at);
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  room TEXT NOT NULL,
  status INTEGER NOT NULL DEFAULT 0 CHECK(status IN (0,1)),
  value TEXT,
  icon TEXT NOT NULL DEFAULT '◉',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS scenarios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT '✦',
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1))
);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  message TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'info',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
`);

function addColumn(table, name, definition) {
  const columns = db.pragma(`table_info(${table})`).map(column => column.name);
  if (!columns.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
}

addColumn("scenarios", "owner_user_id", "INTEGER REFERENCES users(id) ON DELETE SET NULL");
addColumn("scenarios", "room", "TEXT NOT NULL DEFAULT 'Весь дом'");
addColumn("scenarios", "condition_logic", "TEXT NOT NULL DEFAULT 'AND' CHECK(condition_logic IN ('AND','OR'))");
addColumn("scenarios", "last_run_at", "TEXT");
addColumn("scenarios", "run_count", "INTEGER NOT NULL DEFAULT 0 CHECK(run_count >= 0)");
addColumn("scenarios", "created_at", "TEXT");
addColumn("devices", "state_json", "TEXT NOT NULL DEFAULT '{}'");

db.exec(`
CREATE TABLE IF NOT EXISTS vk_links (
  vk_user_id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE,
  linked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS vk_link_codes (
  code_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS vk_link_codes_user ON vk_link_codes(user_id);
CREATE TABLE IF NOT EXISTS vk_callback_events (
  event_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK(status IN ('processing','processed','failed')),
  error_code TEXT,
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS vk_pending_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  vk_user_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('scenario_run','scenario_toggle','lock_toggle','user_role')),
  scenario_id INTEGER,
  device_id INTEGER,
  target_user_id INTEGER,
  requested_status INTEGER CHECK(requested_status IN (0,1)),
  requested_role TEXT CHECK(requested_role IN ('user','observer')),
  expires_at INTEGER NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY(scenario_id) REFERENCES scenarios(id) ON DELETE CASCADE,
  FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE,
  FOREIGN KEY(target_user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS vk_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vk_user_id INTEGER NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  message TEXT NOT NULL,
  keyboard TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS vk_outbox_pending ON vk_outbox(next_attempt_at,id) WHERE status='pending';
UPDATE scenarios SET created_at = CURRENT_TIMESTAMP WHERE created_at IS NULL;
CREATE TABLE IF NOT EXISTS scenario_conditions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario_id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  condition_type TEXT NOT NULL,
  config_json TEXT NOT NULL,
  FOREIGN KEY(scenario_id) REFERENCES scenarios(id) ON DELETE CASCADE,
  UNIQUE(scenario_id, position)
);
CREATE TABLE IF NOT EXISTS scenario_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario_id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  action_type TEXT NOT NULL,
  config_json TEXT NOT NULL,
  FOREIGN KEY(scenario_id) REFERENCES scenarios(id) ON DELETE CASCADE,
  UNIQUE(scenario_id, position)
);
CREATE TABLE IF NOT EXISTS scenario_action_devices (
  action_id INTEGER NOT NULL,
  device_id INTEGER NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(action_id, position),
  FOREIGN KEY(action_id) REFERENCES scenario_actions(id) ON DELETE CASCADE,
  FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS scenario_action_devices_device ON scenario_action_devices(device_id);
CREATE TABLE IF NOT EXISTS scenario_executions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario_id INTEGER,
  scenario_name TEXT NOT NULL,
  owner_user_id INTEGER,
  triggered_by INTEGER,
  trigger_reason TEXT NOT NULL,
  matched_conditions_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK(status IN ('running','completed','error','cancelled')),
  error_message TEXT,
  trigger_key TEXT,
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TEXT,
  FOREIGN KEY(scenario_id) REFERENCES scenarios(id) ON DELETE SET NULL,
  FOREIGN KEY(owner_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY(triggered_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS scenario_execution_trigger_once
  ON scenario_executions(scenario_id, trigger_key) WHERE trigger_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS scenario_execution_recent
  ON scenario_executions(scenario_id, started_at DESC);
CREATE TABLE IF NOT EXISTS scenario_execution_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  execution_id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  action_type TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','completed','error','cancelled')),
  result_json TEXT,
  error_message TEXT,
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TEXT,
  FOREIGN KEY(execution_id) REFERENCES scenario_executions(id) ON DELETE CASCADE,
  UNIQUE(execution_id, position)
);
CREATE TABLE IF NOT EXISTS activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER,
  scenario_id INTEGER,
  execution_id INTEGER,
  device_id INTEGER,
  event_type TEXT NOT NULL,
  message TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(actor_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY(scenario_id) REFERENCES scenarios(id) ON DELETE SET NULL,
  FOREIGN KEY(execution_id) REFERENCES scenario_executions(id) ON DELETE SET NULL,
  FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS activity_logs_recent ON activity_logs(created_at DESC);
CREATE TABLE IF NOT EXISTS home_state (
  state_key TEXT PRIMARY KEY,
  state_value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO home_state (state_key,state_value) VALUES ('security','disarmed');
CREATE TABLE IF NOT EXISTS home_states (
  home_id INTEGER NOT NULL,
  state_key TEXT NOT NULL,
  state_value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(home_id,state_key),
  FOREIGN KEY(home_id) REFERENCES homes(id) ON DELETE CASCADE
);
`);

addColumn("vk_outbox", "keyboard", "TEXT");
addColumn("devices", "home_id", "INTEGER REFERENCES homes(id) ON DELETE CASCADE");
addColumn("scenarios", "home_id", "INTEGER REFERENCES homes(id) ON DELETE CASCADE");
addColumn("notifications", "home_id", "INTEGER REFERENCES homes(id) ON DELETE CASCADE");
addColumn("scenario_executions", "home_id", "INTEGER REFERENCES homes(id) ON DELETE CASCADE");
addColumn("activity_logs", "home_id", "INTEGER REFERENCES homes(id) ON DELETE CASCADE");
addColumn("vk_outbox", "home_id", "INTEGER REFERENCES homes(id) ON DELETE CASCADE");
addColumn("vk_links", "active_home_id", "INTEGER REFERENCES homes(id) ON DELETE SET NULL");
addColumn("vk_link_codes", "home_id", "INTEGER REFERENCES homes(id) ON DELETE CASCADE");
addColumn("vk_pending_confirmations", "home_id", "INTEGER REFERENCES homes(id) ON DELETE CASCADE");

const existingUsers = db.prepare("SELECT id,name,role FROM users ORDER BY id").all();
const legacyAdmin = existingUsers.find(user => user.role === "admin") || existingUsers[0] || null;
let legacyHomeId = null;
db.transaction(() => {
  const findOwnedHome = db.prepare("SELECT id FROM homes WHERE owner_user_id=?");
  const createHome = db.prepare("INSERT INTO homes (name,owner_user_id) VALUES (?,?)");
  const addMembership = db.prepare("INSERT OR IGNORE INTO home_members (home_id,user_id,role) VALUES (?,?,?)");
  const addSecurityState = db.prepare(`
    INSERT OR IGNORE INTO home_states (home_id,state_key,state_value)
    VALUES (?,'security','disarmed')
  `);
  for (const user of existingUsers) {
    let home = findOwnedHome.get(user.id);
    if (!home) {
      const result = createHome.run(`${user.name} — Умный дом`, user.id);
      home = { id:result.lastInsertRowid };
    }
    addMembership.run(home.id, user.id, "admin");
    addSecurityState.run(home.id);
    if (legacyAdmin && user.id === legacyAdmin.id) legacyHomeId = home.id;
  }
  if (legacyHomeId !== null) {
    for (const table of ["scenarios","notifications","scenario_executions","activity_logs","vk_outbox"]) {
      db.prepare(`UPDATE ${table} SET home_id=? WHERE home_id IS NULL`).run(legacyHomeId);
    }
    db.prepare(`
      INSERT OR IGNORE INTO home_states (home_id,state_key,state_value,updated_at)
      SELECT ?,state_key,state_value,updated_at FROM home_state
    `).run(legacyHomeId);
    db.prepare(`
      UPDATE vk_links SET active_home_id=(
        SELECT h.id FROM homes h WHERE h.owner_user_id=vk_links.user_id LIMIT 1
      )
      WHERE active_home_id IS NULL
    `).run();
    db.prepare(`
      UPDATE vk_link_codes SET home_id=(
        SELECT h.id FROM homes h WHERE h.owner_user_id=vk_link_codes.user_id LIMIT 1
      )
      WHERE home_id IS NULL
    `).run();
  }
})();
db.exec(`
CREATE INDEX IF NOT EXISTS devices_home ON devices(home_id,id);
CREATE INDEX IF NOT EXISTS scenarios_home ON scenarios(home_id,id);
CREATE INDEX IF NOT EXISTS activity_logs_home ON activity_logs(home_id,id DESC);
CREATE INDEX IF NOT EXISTS scenario_executions_home ON scenario_executions(home_id,id DESC);
CREATE TRIGGER IF NOT EXISTS scenario_action_device_same_home_insert
BEFORE INSERT ON scenario_action_devices
WHEN (SELECT s.home_id FROM scenario_actions a JOIN scenarios s ON s.id=a.scenario_id WHERE a.id=NEW.action_id)
     IS NOT (SELECT home_id FROM devices WHERE id=NEW.device_id)
BEGIN
  SELECT RAISE(ABORT,'Scenario action device must belong to the same home.');
END;
CREATE TRIGGER IF NOT EXISTS scenario_action_device_same_home_update
BEFORE UPDATE OF action_id,device_id ON scenario_action_devices
WHEN (SELECT s.home_id FROM scenario_actions a JOIN scenarios s ON s.id=a.scenario_id WHERE a.id=NEW.action_id)
     IS NOT (SELECT home_id FROM devices WHERE id=NEW.device_id)
BEGIN
  SELECT RAISE(ABORT,'Scenario action device must belong to the same home.');
END;
`);
const pendingConfirmationSchema = db.prepare(`
  SELECT sql FROM sqlite_master WHERE type='table' AND name='vk_pending_confirmations'
`).get().sql;
const pendingConfirmationColumns = new Set(
  db.pragma("table_info(vk_pending_confirmations)").map(column => column.name)
);
const requiredConfirmationColumns = [
  "action","scenario_id","device_id","target_user_id","requested_status","requested_role","expires_at"
];
const requiredConfirmationActions = ["scenario_run","scenario_toggle","lock_toggle","user_role"];
if (requiredConfirmationColumns.some(column => !pendingConfirmationColumns.has(column)) ||
    requiredConfirmationActions.some(action => !pendingConfirmationSchema.includes(`'${action}'`))) {
  db.transaction(() => {
    db.exec("ALTER TABLE vk_pending_confirmations RENAME TO vk_pending_confirmations_legacy");
    db.exec(`
      CREATE TABLE vk_pending_confirmations (
        confirmation_id TEXT PRIMARY KEY,
        vk_user_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('scenario_run','scenario_toggle','lock_toggle','user_role')),
        scenario_id INTEGER,
        device_id INTEGER,
        target_user_id INTEGER,
        requested_status INTEGER CHECK(requested_status IN (0,1)),
        requested_role TEXT CHECK(requested_role IN ('user','observer')),
        expires_at INTEGER NOT NULL,
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY(scenario_id) REFERENCES scenarios(id) ON DELETE CASCADE,
        FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE,
        FOREIGN KEY(target_user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
    db.exec("DROP TABLE vk_pending_confirmations_legacy");
  })();
}

addColumn("vk_pending_confirmations", "home_id", "INTEGER REFERENCES homes(id) ON DELETE CASCADE");
db.prepare(`
  UPDATE vk_pending_confirmations
  SET home_id=(
    SELECT COALESCE(l.active_home_id,h.id)
    FROM users u
    LEFT JOIN vk_links l ON l.user_id=u.id
    LEFT JOIN homes h ON h.owner_user_id=u.id
    WHERE u.id=vk_pending_confirmations.user_id
    LIMIT 1
  )
  WHERE home_id IS NULL
`).run();

db.prepare(`
  UPDATE scenario_conditions SET condition_type='manual',config_json='{}'
  WHERE condition_type IN ('sunrise','sunset')
`).run();

const legacySocket = db.prepare("SELECT id FROM devices WHERE type='socket' AND name='Розетка' ORDER BY id LIMIT 1").get();
if (legacySocket) {
  db.prepare("UPDATE devices SET name='Робот-пылесос',type='cleaner',room='Гостиная',status=0,value='На базе',icon='◉',state_json=? WHERE id=?")
    .run(JSON.stringify({ routes:["Кухня","Спальня","Гостиная","Полный маршрут"], currentRoute:"", cleaning:false }), legacySocket.id);
}

const linkScenarioActionDevice = db.prepare(`
  INSERT OR IGNORE INTO scenario_action_devices (action_id,device_id,position)
  VALUES (?,?,?)
`);
const actionDeviceRows = db.prepare(`
  SELECT a.id,a.config_json,s.home_id FROM scenario_actions a
  JOIN scenarios s ON s.id=a.scenario_id
  WHERE s.home_id IS NOT NULL
`).all();
for (const row of actionDeviceRows) {
  const config = JSON.parse(row.config_json);
  const deviceIds = Array.isArray(config.deviceIds) ? config.deviceIds : [config.deviceId];
  deviceIds.forEach((deviceId, position) => {
    const device = Number.isSafeInteger(deviceId)
      ? db.prepare("SELECT home_id FROM devices WHERE id=?").get(deviceId)
      : null;
    if (device && Number(device.home_id) === Number(row.home_id)) {
      linkScenarioActionDevice.run(row.id, deviceId, position);
    }
  });
}

db.transaction(() => {
  db.prepare(`
    DELETE FROM scenario_conditions
    WHERE condition_type IN (
      'smoke_detected','leak_detected','humidity_above','humidity_below',
      'motion_clear','illuminance_changed'
    )
  `).run();
  db.prepare("DELETE FROM scenario_actions WHERE action_type IN ('ac_on','ac_off','heating_on','heating_off','security_disarm')").run();
  db.prepare(`
    DELETE FROM scenario_actions
    WHERE action_type='security_arm'
      AND NOT EXISTS (SELECT 1 FROM scenario_action_devices WHERE action_id=scenario_actions.id)
  `).run();
  const interruptedLightScenarios = db.prepare(`
    SELECT s.id FROM scenarios s
    WHERE s.name='свет' AND s.active=0
      AND NOT EXISTS (SELECT 1 FROM scenario_conditions c WHERE c.scenario_id=s.id)
      AND EXISTS (SELECT 1 FROM scenario_actions a WHERE a.scenario_id=s.id AND a.action_type='devices_on')
  `).all();
  const insertRestoredBrightnessCondition = db.prepare(`
    INSERT INTO scenario_conditions (scenario_id,position,condition_type,config_json)
    VALUES (?,0,'brightness_above','{"threshold":20}')
  `);
  interruptedLightScenarios.forEach(scenario => {
    insertRestoredBrightnessCondition.run(scenario.id);
    db.prepare("UPDATE scenarios SET active=1 WHERE id=?").run(scenario.id);
  });
  db.prepare(`
    UPDATE scenarios SET active=0
    WHERE NOT EXISTS (SELECT 1 FROM scenario_conditions WHERE scenario_id=scenarios.id)
       OR NOT EXISTS (SELECT 1 FROM scenario_actions WHERE scenario_id=scenarios.id)
  `).run();
})();

function ensureDefaultScenario(name, condition, actions) {
  if (legacyHomeId === null) return;
  const scenario = db.prepare("SELECT id FROM scenarios WHERE home_id=? AND owner_user_id IS NULL AND name = ?").get(legacyHomeId,name);
  if (!scenario) return;
  const addCondition = db.prepare("INSERT INTO scenario_conditions (scenario_id,position,condition_type,config_json) VALUES (?,?,?,?)");
  if (!db.prepare("SELECT 1 FROM scenario_conditions WHERE scenario_id = ? LIMIT 1").get(scenario.id)) {
    addCondition.run(scenario.id, 0, condition.type, JSON.stringify(condition.config));
  }
  const addAction = db.prepare("INSERT INTO scenario_actions (scenario_id,position,action_type,config_json) VALUES (?,?,?,?)");
  if (!db.prepare("SELECT 1 FROM scenario_actions WHERE scenario_id = ? LIMIT 1").get(scenario.id)) {
    actions.forEach((action, position) => {
      const result = addAction.run(scenario.id, position, action.type, JSON.stringify(action.config));
      const deviceIds = Array.isArray(action.config.deviceIds) ? action.config.deviceIds :
        Number.isSafeInteger(action.config.deviceId) ? [action.config.deviceId] : [];
      deviceIds.forEach((deviceId, devicePosition) => linkScenarioActionDevice.run(result.lastInsertRowid, deviceId, devicePosition));
    });
  }
}

const defaultLight = legacyHomeId === null ? null : db.prepare("SELECT id FROM devices WHERE home_id=? AND type = 'light' ORDER BY id LIMIT 1").get(legacyHomeId);
const defaultThermostat = legacyHomeId === null ? null : db.prepare("SELECT id FROM devices WHERE home_id=? AND type = 'thermostat' ORDER BY id LIMIT 1").get(legacyHomeId);
const defaultSecurityDevices = legacyHomeId === null ? [] : db.prepare(`
  SELECT id FROM devices WHERE home_id=? AND type IN ('lock','camera') ORDER BY id
`).all(legacyHomeId).map(device=>device.id);
const defaultSecurityActions = defaultSecurityDevices.some(id =>
  db.prepare("SELECT type FROM devices WHERE id=?").get(id)?.type === "lock"
) && defaultSecurityDevices.some(id =>
  db.prepare("SELECT type FROM devices WHERE id=?").get(id)?.type === "camera"
) ? [{ type:"security_arm",config:{deviceIds:defaultSecurityDevices} }] : [];
const everyDay = ["mon","tue","wed","thu","fri","sat","sun"];
if (defaultLight) {
  ensureDefaultScenario("Доброе утро", { type:"time", config:{ time:"07:00", days:everyDay } }, [
    { type:"light_on", config:{ deviceId:defaultLight.id } },
    { type:"light_mode", config:{ deviceId:defaultLight.id, mode:"warm" } },
    { type:"brightness", config:{ deviceId:defaultLight.id, brightness:40 } },
    ...(defaultThermostat ? [{ type:"thermostat_set", config:{ deviceId:defaultThermostat.id, temperature:22 } }] : []),
    { type:"notify", config:{ message:"Доброе утро!" } }
  ]);
}

const defaultMorningScenario = db.prepare(`
  SELECT id FROM scenarios WHERE home_id=? AND owner_user_id IS NULL AND name='Доброе утро' ORDER BY id LIMIT 1
`).get(legacyHomeId || -1);
if (defaultMorningScenario) {
  const defaultMorningActions = db.prepare(`
    SELECT id,position,action_type,config_json FROM scenario_actions
    WHERE scenario_id=? ORDER BY position
  `).all(defaultMorningScenario.id).map(action => ({
    ...action,
    config:JSON.parse(action.config_json)
  }));
  const brightnessIndex = defaultMorningActions.findIndex(action =>
    action.action_type === "brightness" && action.config.brightness === 40);
  const warmModeIndex = defaultMorningActions.findIndex(action =>
    action.action_type === "light_mode" && action.config.mode === "warm");
  if (brightnessIndex >= 0 && warmModeIndex >= 0 && brightnessIndex < warmModeIndex &&
      defaultMorningActions[brightnessIndex].config.deviceId === defaultMorningActions[warmModeIndex].config.deviceId) {
    const reordered = [...defaultMorningActions];
    const [brightnessAction] = reordered.splice(brightnessIndex, 1);
    const newModeIndex = reordered.findIndex(action => action.action_type === "light_mode" && action.config.mode === "warm");
    reordered.splice(newModeIndex + 1, 0, brightnessAction);
    const shiftPositions = db.prepare("UPDATE scenario_actions SET position=position+100 WHERE scenario_id=?");
    const setPosition = db.prepare("UPDATE scenario_actions SET position=? WHERE id=?");
    db.transaction(() => {
      shiftPositions.run(defaultMorningScenario.id);
      reordered.forEach((action, position) => setPosition.run(position, action.id));
    })();
  }
}

ensureDefaultScenario("Ночь", { type:"time", config:{ time:"22:00", days:everyDay } }, [
  ...(defaultLight ? [{ type:"light_off", config:{ deviceId:defaultLight.id } }] : []),
  ...defaultSecurityActions,
  { type:"notify", config:{ message:"Ночной режим включён." } }
]);
ensureDefaultScenario("Я ухожу", { type:"manual", config:{} }, [
  { type:"all_off", config:{} },
  ...defaultSecurityActions,
  { type:"notify", config:{ message:"Дом переведён в режим отсутствия." } }
]);

const legacyScenarios = db.prepare(`
  SELECT s.id,s.name,s.description
  FROM scenarios s
  WHERE s.home_id=? AND NOT EXISTS (SELECT 1 FROM scenario_actions a WHERE a.scenario_id = s.id)
`).all(legacyHomeId || -1);
const addManualCondition = db.prepare("INSERT INTO scenario_conditions (scenario_id,position,condition_type,config_json) VALUES (?,0,'manual','{}')");
const addLegacyAction = db.prepare("INSERT INTO scenario_actions (scenario_id,position,action_type,config_json) VALUES (?,0,'notify',?)");
legacyScenarios.forEach(scenario => {
  if (!db.prepare("SELECT 1 FROM scenario_conditions WHERE scenario_id = ? LIMIT 1").get(scenario.id)) {
    addManualCondition.run(scenario.id);
  }
  addLegacyAction.run(scenario.id, JSON.stringify({ message:scenario.description || `Сценарий «${scenario.name}» выполнен.` }));
});

function ensureStarterScenarios(homeId) {
  const home = db.prepare("SELECT owner_user_id FROM homes WHERE id=?").get(homeId);
  if (!home) throw new Error(`Cannot initialize starter scenarios for missing home ${homeId}.`);

  const everyDay = ["mon","tue","wed","thu","fri","sat","sun"];
  const templates = [
    {
      name:"Доброе утро",
      description:"Шаблон утра: задайте время и настройте действия для своих устройств.",
      icon:"sunrise",
      condition:{ type:"time", config:{ time:"07:00",days:everyDay } },
      actions:[]
    },
    {
      name:"Ночь",
      description:"Подготовьте дом ко сну: выключите устройства и включите охрану.",
      icon:"moon",
      condition:{ type:"time", config:{ time:"22:00",days:everyDay } },
      actions:[]
    },
    {
      name:"Я ухожу",
      description:"Одним нажатием выключите устройства и включите охрану.",
      icon:"home",
      condition:{ type:"manual",config:{} },
      actions:[]
    }
  ];
  const findScenario = db.prepare("SELECT id,owner_user_id FROM scenarios WHERE home_id=? AND name=? ORDER BY id LIMIT 1");
  const insertScenario = db.prepare(`
    INSERT INTO scenarios (home_id,name,description,icon,room,condition_logic,owner_user_id,active,created_at)
    VALUES (?,?,?,?,'Весь дом','AND',?,0,CURRENT_TIMESTAMP)
  `);
  const insertCondition = db.prepare(`
    INSERT INTO scenario_conditions (scenario_id,position,condition_type,config_json) VALUES (?,0,?,?)
  `);
  const insertAction = db.prepare(`
    INSERT INTO scenario_actions (scenario_id,position,action_type,config_json) VALUES (?,?,?,?)
  `);

  templates.forEach(template => {
    const existing = findScenario.get(homeId,template.name);
    if (existing) {
      if (existing.owner_user_id === null) {
        db.prepare("UPDATE scenarios SET active=0 WHERE id=?").run(existing.id);
      }
      return;
    }
    const result = insertScenario.run(
      homeId,template.name,template.description,template.icon,home.owner_user_id
    );
    insertCondition.run(
      result.lastInsertRowid,template.condition.type,JSON.stringify(template.condition.config)
    );
    template.actions.forEach((action,position) => {
      insertAction.run(result.lastInsertRowid,position,action.type,JSON.stringify(action.config));
    });
  });

  db.prepare(`
    INSERT INTO home_states (home_id,state_key,state_value)
    VALUES (?,'starter_scenarios_initialized','1')
    ON CONFLICT(home_id,state_key) DO NOTHING
  `).run(homeId);
}

db.transaction(() => {
  db.prepare("SELECT id FROM homes ORDER BY id").all()
    .forEach(home => ensureStarterScenarios(home.id));
})();

module.exports = { db,ensureStarterScenarios };
