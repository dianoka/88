const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const express = require("express");
const { test } = require("node:test");
const { loadVkConfig, secretMatches } = require("../integrations/vk/config");
const { createLinkCode, redeemLinkCode, getLinkedUser } = require("../integrations/vk/access");
const { enqueueActivity, enqueueMessage, deliverPending } = require("../integrations/vk/outbox");
const { enqueueHomeOwnerMemberNotification } = require("../integrations/vk/members");
const { needsConfirmation } = require("../integrations/vk/scenarios");
const { createVkIntegration } = require("../integrations/vk");
const { commandFromText, registerMessageHandlers } = require("../integrations/vk/message-handler");

function createLinkDatabase() {
  const db = new Database(":memory:");
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL);
    CREATE TABLE homes (id INTEGER PRIMARY KEY, name TEXT NOT NULL, owner_user_id INTEGER NOT NULL);
    CREATE TABLE home_members (
      home_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(home_id,user_id)
    );
    CREATE TABLE vk_links (
      vk_user_id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL UNIQUE,
      active_home_id INTEGER,
      linked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE vk_link_codes (
      code_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      home_id INTEGER,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE vk_pending_confirmations (
      confirmation_id TEXT PRIMARY KEY,
      vk_user_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL
    );
    INSERT INTO users (id,name,email,role) VALUES (7,'Test User','test@example.invalid','user');
    INSERT INTO homes (id,name,owner_user_id) VALUES (1,'Test Home',7);
    INSERT INTO home_members (home_id,user_id,role) VALUES (1,7,'admin');
  `);
  return db;
}

function addOutboxTable(db) {
  db.exec(`
    CREATE TABLE vk_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vk_user_id INTEGER NOT NULL,
      home_id INTEGER,
      dedupe_key TEXT NOT NULL UNIQUE,
      message TEXT NOT NULL,
      keyboard TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      sent_at TEXT,
      last_error_code TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

test("VK config requires all secrets and compares callback secrets safely", () => {
  assert.equal(loadVkConfig({}), null);
  assert.throws(() => loadVkConfig({ VK_GROUP_TOKEN:"token" }), /missing environment variables/);
  assert.throws(() => loadVkConfig({
    VK_GROUP_TOKEN:"token",
    VK_GROUP_ID:"not-a-number",
    VK_CALLBACK_SECRET:"secret",
    VK_CONFIRMATION_TOKEN:"confirm"
  }), /positive integer/);
  const config = loadVkConfig({
    VK_GROUP_TOKEN:"token",
    VK_GROUP_ID:"42",
    VK_CALLBACK_SECRET:"secret",
    VK_CONFIRMATION_TOKEN:"confirm"
  });
  assert.equal(config.groupId, 42);
  assert.equal(secretMatches("secret", "secret"), true);
  assert.equal(secretMatches("secret", "secreT"), false);
  assert.equal(secretMatches("short", "secret"), false);
});

test("VK help examples map to available quick actions", () => {
  assert.equal(commandFromText("Покажи все устройства"), "devices");
  assert.equal(commandFromText("Включи свет"), "lights");
  assert.equal(commandFromText("Какая температура дома?"), "temperature");
  assert.equal(commandFromText("Запусти вечерний сценарий"), "scenario-request");
  assert.equal(commandFromText("Покажи состояние датчиков"), "sensors");
  assert.equal(commandFromText("Какие события произошли дома?"), "events");
});

test("VK account linking sends a friendly welcome with help and menu buttons", async () => {
  const db = createLinkDatabase();
  addOutboxTable(db);
  const { code } = createLinkCode(db, 7);
  const sent = [];
  const vk = {
    updates:{ on(_event, handler) { this.handler = handler; } },
    api:{ messages:{ send:async message => { sent.push(message); } } }
  };
  registerMessageHandlers(vk, { db, services:{ notifyDashboard() {} } });

  try {
    await vk.updates.handler({
      id:10,
      peerId:123456,
      peerType:"user",
      senderId:123456,
      senderType:"user",
      text:`привязать ${code}`,
      messagePayload:null
    });

    assert.equal(sent.length, 1);
    assert.match(sent[0].message, /Отлично! Ваш аккаунт Crocket Home успешно синхронизирован с VK/);
    assert.match(sent[0].message, /Покажи все устройства/);
    assert.match(sent[0].message, /Включи свет/);
    assert.match(sent[0].message, /Какая температура дома/);
    assert.match(sent[0].message, /Запусти вечерний сценарий/);
    assert.match(sent[0].message, /Покажи состояние датчиков/);
    assert.match(sent[0].message, /Какие события произошли дома/);
    assert.match(sent[0].message, /отвязать/);
    assert.ok(JSON.parse(sent[0].keyboard).buttons.length > 0);
    assert.equal(getLinkedUser(db, 123456).id, 7);
  } finally {
    db.close();
  }
});

test("a VK user can unlink their own connection and link it to another site account", async () => {
  const db=createLinkDatabase();
  addOutboxTable(db);
  db.exec(`
    INSERT INTO users (id,name,email,role) VALUES (8,'Second User','second@example.invalid','user');
    INSERT INTO homes (id,name,owner_user_id) VALUES (2,'Second Home',8);
    INSERT INTO home_members (home_id,user_id,role) VALUES (2,8,'admin');
    INSERT INTO vk_links (vk_user_id,user_id,active_home_id) VALUES (123456,7,1);
    INSERT INTO vk_pending_confirmations (confirmation_id,vk_user_id,user_id) VALUES ('pending',123456,7);
  `);
  const now=Date.now();
  const {code}=createLinkCode(db,8,now,2);
  assert.throws(()=>redeemLinkCode(db,123456,code,now),/уже связан с другим аккаунтом сайта/);

  const sent=[];
  const notifiedHomes=[];
  const vk={
    updates:{on(_event,handler){this.handler=handler;}},
    api:{messages:{send:async message=>{sent.push(message);}}}
  };
  registerMessageHandlers(vk,{db,services:{notifyDashboard:homeId=>notifiedHomes.push(homeId)}});
  try {
    await vk.updates.handler({
      id:50,peerId:123456,peerType:"user",senderId:123456,senderType:"user",
      text:"отвязать",messagePayload:null
    });
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM vk_links WHERE vk_user_id=?").get(123456).count,0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM vk_pending_confirmations WHERE vk_user_id=?").get(123456).count,0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM vk_link_codes WHERE user_id=?").get(7).count,0);
    assert.match(sent[0].message,/отвязан от сайта/);
    assert.deepEqual(notifiedHomes,[1]);

    const linked=redeemLinkCode(db,123456,code,now);
    assert.equal(linked.userId,8);
    assert.equal(getLinkedUser(db,123456).id,8);
  } finally {
    db.close();
  }
});

test("VK quick-action examples return live device, sensor, temperature and event data", async () => {
  const db = createLinkDatabase();
  addOutboxTable(db);
  db.prepare("INSERT INTO vk_links (vk_user_id,user_id) VALUES (?,?)").run(123456, 7);
  const sent = [];
  const startedScenarios = [];
  const devices = [
    { id:1,name:"Лампа",type:"light",room:"Кухня",status:0,value:null,state_json:"{}" },
    { id:2,name:"Термостат",type:"thermostat",room:"Гостиная",status:1,value:"21.5°C",state_json:'{"temperature":21.5}' },
    { id:3,name:"Датчик движения",type:"motion",room:"Прихожая",status:1,value:null,state_json:"{}" }
  ];
  const eveningScenario = {
    id:9,
    name:"Вечерний свет",
    description:"Вечернее освещение",
    active:1,
    owner_user_id:7,
    conditions:[],
    actions:[{ type:"light_on" }]
  };
  const services = {
    listDevices:() => devices,
    listRecentEvents:() => [{ created_at:"2026-11-29 18:40:00",message:"Свет включён." }],
    listScenarios:() => [eveningScenario],
    getScenario:id => Number(id) === eveningScenario.id ? eveningScenario : null,
    startScenario:id => { startedScenarios.push(id); return 42; },
    getSecurityState:() => "disarmed"
  };
  const vk = {
    updates:{ on(_event, handler) { this.handler = handler; } },
    api:{ messages:{ send:async message => { sent.push(message); } } }
  };
  registerMessageHandlers(vk, { db, services });

  try {
    const examples = [
      "Покажи все устройства",
      "Включи свет",
      "Какая температура дома?",
      "Запусти вечерний сценарий",
      "Покажи состояние датчиков",
      "Какие события произошли дома?"
    ];
    for (let index = 0; index < examples.length; index += 1) {
      await vk.updates.handler({
        id:20 + index,
        peerId:123456,
        peerType:"user",
        senderId:123456,
        senderType:"user",
        text:examples[index],
        messagePayload:null
      });
    }

    const replies = sent.map(message => message.message);
    assert.match(replies[0], /Лампа/);
    assert.match(replies[1], /Светильники дома/);
    assert.match(replies[2], /21\.5°C/);
    assert.match(replies[3], /«Вечерний свет» запущен/);
    assert.match(replies[4], /Датчик движения/);
    assert.match(replies[5], /Свет включён/);
    assert.deepEqual(startedScenarios, [9]);
  } finally {
    db.close();
  }
});

test("VK account codes are hashed, expire, and can be redeemed only once", () => {
  const db = createLinkDatabase();
  try {
    const now = 1_000_000;
    const { code, expiresAt } = createLinkCode(db, 7, now);
    const stored = db.prepare("SELECT code_hash,expires_at FROM vk_link_codes").get();
    assert.notEqual(stored.code_hash, code);
    assert.equal(stored.expires_at, expiresAt);
    assert.deepEqual(redeemLinkCode(db, 123456, code.toLowerCase(), now), {
      userId:7,
      name:"Test User",
      role:"admin",
      homeId:1,
      homeName:"Test Home"
    });
    assert.equal(getLinkedUser(db, 123456).id, 7);
    assert.throws(() => redeemLinkCode(db, 123456, code, now), /недействителен или истёк/);
  } finally {
    db.close();
  }
});

test("VK uses only the linked account's active home and that home's role", () => {
  const db = createLinkDatabase();
  try {
    db.exec(`
      INSERT INTO users (id,name,email,role) VALUES (8,'Second Owner','second@example.invalid','user');
      INSERT INTO homes (id,name,owner_user_id) VALUES (2,'Second Home',8);
      INSERT INTO home_members (home_id,user_id,role) VALUES (2,7,'observer'),(2,8,'admin');
    `);
    const {code}=createLinkCode(db,7,100,2);
    redeemLinkCode(db,123456,code,100);
    const linked = getLinkedUser(db,123456);
    assert.equal(linked.homeId,2);
    assert.equal(linked.homeName,"Second Home");
    assert.equal(linked.role,"observer");
  } finally {
    db.close();
  }
});

test("expired VK account codes cannot be redeemed", () => {
  const db = createLinkDatabase();
  try {
    const now = 2_000_000;
    const { code } = createLinkCode(db, 7, now);
    assert.throws(() => redeemLinkCode(db, 123456, code, now + 600_000), /недействителен или истёк/);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM vk_link_codes").get().count, 0);
  } finally {
    db.close();
  }
});

test("VK outbox deduplicates messages and retries failed sends", async () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE vk_links (vk_user_id INTEGER PRIMARY KEY, active_home_id INTEGER);
    CREATE TABLE vk_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vk_user_id INTEGER NOT NULL,
      home_id INTEGER,
      dedupe_key TEXT NOT NULL UNIQUE,
      message TEXT NOT NULL,
      keyboard TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      sent_at TEXT,
      last_error_code TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO vk_links (vk_user_id,active_home_id) VALUES (123456,7);
  `);
  try {
    enqueueActivity(db, 1, "Site event", "site", 7);
    enqueueActivity(db, 2, "Bot event", "vk");
    enqueueActivity(db, 3, "Site event", "site", 7);
    enqueueMessage(db, 123456, "reply:1", "Command reply", '{"buttons":[]}', 7);
    enqueueMessage(db, 123456, "reply:1", "Duplicate reply");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM vk_outbox").get().count, 2);
    db.prepare("UPDATE vk_outbox SET status='sent' WHERE dedupe_key LIKE 'activity:%'").run();

    let attempts = 0;
    const vk = { api:{ messages:{ send:async () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error("temporary");
        error.code = 6;
        throw error;
      }
    } } } };
    await deliverPending(db, vk, { now:1000 });
    const pending = db.prepare("SELECT status,attempts,next_attempt_at,last_error_code FROM vk_outbox WHERE dedupe_key='reply:1'").get();
    assert.equal(pending.status, "pending");
    assert.equal(pending.attempts, 1);
    assert.equal(pending.next_attempt_at, 31000);
    assert.equal(pending.last_error_code, "6");

    await deliverPending(db, vk, { now:31000 });
    assert.equal(db.prepare("SELECT status FROM vk_outbox WHERE dedupe_key='reply:1'").get().status, "sent");
  } finally {
    db.close();
  }
});

test("scenarios that affect home security require confirmation", () => {
  assert.equal(needsConfirmation({ actions:[{ type:"light_on" }] }), false);
  assert.equal(needsConfirmation({ actions:[{ type:"security_arm" }] }), true);
  assert.equal(needsConfirmation({ actions:[{ type:"all_off" }] }), true);
});

test("new family member notices go to the home's owner VK account", () => {
  const db=new Database(":memory:");
  db.exec(`
    CREATE TABLE homes (id INTEGER PRIMARY KEY,name TEXT NOT NULL,owner_user_id INTEGER NOT NULL);
    CREATE TABLE vk_links (user_id INTEGER PRIMARY KEY,vk_user_id INTEGER NOT NULL,active_home_id INTEGER);
  `);
  addOutboxTable(db);
  db.exec(`
    INSERT INTO homes (id,name,owner_user_id) VALUES (11,'Family Home',1),(12,'Other Home',2);
    INSERT INTO vk_links (user_id,vk_user_id,active_home_id) VALUES
      (1,123456,99),
      (3,333333,11);
  `);
  try {
    assert.equal(enqueueHomeOwnerMemberNotification(db,{
      homeId:11,activityId:501,memberName:"New Member",role:"user"
    }),true);
    const notice=db.prepare("SELECT vk_user_id,home_id,message,keyboard FROM vk_outbox").get();
    assert.equal(notice.vk_user_id,123456);
    assert.equal(notice.home_id,11);
    assert.match(notice.message,/New Member/);
    assert.match(notice.message,/не могут удалять участников/i);
    assert.ok(notice.keyboard);
    assert.equal(enqueueHomeOwnerMemberNotification(db,{
      homeId:12,activityId:502,memberName:"Another Member",role:"user"
    }),false);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM vk_outbox").get().count,1);
  } finally {
    db.close();
  }
});

test("VK role changes require a bound confirmation before changing access", async () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL);
    CREATE TABLE homes (id INTEGER PRIMARY KEY, name TEXT NOT NULL, owner_user_id INTEGER NOT NULL);
    CREATE TABLE home_members (home_id INTEGER NOT NULL,user_id INTEGER NOT NULL,role TEXT NOT NULL,PRIMARY KEY(home_id,user_id));
    CREATE TABLE vk_links (vk_user_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL UNIQUE, active_home_id INTEGER);
    CREATE TABLE vk_pending_confirmations (
      confirmation_id TEXT PRIMARY KEY,
      vk_user_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      home_id INTEGER,
      action TEXT NOT NULL,
      scenario_id INTEGER,
      device_id INTEGER,
      target_user_id INTEGER,
      requested_status INTEGER,
      requested_role TEXT,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE vk_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vk_user_id INTEGER NOT NULL,
      home_id INTEGER,
      dedupe_key TEXT NOT NULL UNIQUE,
      message TEXT NOT NULL,
      keyboard TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      sent_at TEXT,
      last_error_code TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO users (id,name,email,role) VALUES
      (1,'Admin','admin@example.invalid','admin'),
      (2,'Guest','guest@example.invalid','user');
    INSERT INTO homes (id,name,owner_user_id) VALUES (11,'Admin Home',1);
    INSERT INTO home_members (home_id,user_id,role) VALUES (11,1,'admin'),(11,2,'user');
    INSERT INTO vk_links (vk_user_id,user_id,active_home_id) VALUES (123456,1,11);
  `);
  const roleChanges = [];
  const sent = [];
  const services = {
    getUser:id => Number(id) === 2 ? { id:2,name:"Guest",role:"user" } : null,
    listUsers:() => [
      { id:1,name:"Admin",role:"admin",vk_user_id:123456 },
      { id:2,name:"Guest",role:"observer",vk_user_id:null }
    ],
    setUserRole:(id, role) => {
      roleChanges.push({ id, role });
      return { id:Number(id),name:"Guest",role };
    }
  };
  const vk = {
    updates:{ on(_event, handler) { this.handler = handler; } },
    api:{ messages:{ send:async message => { sent.push(message); } } }
  };
  registerMessageHandlers(vk, { db, services });
  const context = {
    id:10,
    peerId:123456,
    peerType:"user",
    senderId:123456,
    senderType:"user",
    text:"",
    messagePayload:{ command:"user-role", userId:2 }
  };
  try {
    await vk.updates.handler(context);
    assert.equal(roleChanges.length, 0);
    const pending = db.prepare("SELECT * FROM vk_pending_confirmations").get();
    assert.equal(pending.action, "user_role");
    assert.equal(pending.target_user_id, 2);
    assert.equal(pending.requested_role, "observer");
    const keyboard = JSON.parse(sent[0].keyboard);
    const payload = JSON.parse(keyboard.buttons[0][0].action.payload);

    await vk.updates.handler({
      ...context,
      id:11,
      messagePayload:{ command:"confirm", confirmationId:payload.confirmationId }
    });
    assert.deepEqual(roleChanges, [{ id:2, role:"observer" }]);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM vk_pending_confirmations").get().count, 0);
  } finally {
    db.close();
  }
});

test("VK callback validates group secret and returns the confirmation token", async () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE vk_callback_events (
      event_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      error_code TEXT,
      received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TEXT
    );
    CREATE TABLE vk_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vk_user_id INTEGER NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      message TEXT NOT NULL,
      keyboard TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      sent_at TEXT,
      last_error_code TEXT
    );
  `);
  const app = express();
  app.use(express.json());
  const runtime = createVkIntegration(app, {
    groupAccessToken:"test-token",
    groupId:42,
    callbackSecret:"callback-secret",
    confirmationToken:"confirmation-token"
  }, db, {});
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise(resolve => server.once("listening", resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/vk/callback`;
    const wrongGroup = await fetch(url, {
      method:"POST",
      headers:{ "Content-Type":"application/json" },
      body:JSON.stringify({ type:"confirmation", group_id:41 })
    });
    assert.equal(wrongGroup.status, 403);

    const accepted = await fetch(url, {
      method:"POST",
      headers:{ "Content-Type":"application/json" },
      body:JSON.stringify({ type:"confirmation", group_id:42 })
    });
    assert.equal(accepted.status, 200);
    assert.equal(await accepted.text(), "confirmation-token");
  } finally {
    runtime.stopOutboxWorker();
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
});
