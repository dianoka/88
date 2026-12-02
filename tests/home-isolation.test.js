const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const { test } = require("node:test");

const root = path.join(__dirname, "..");

function initializeDatabase(dbPath, dataDir) {
  const result = spawnSync(process.execPath, ["-e", "require('./db')"], {
    cwd:root,
    env:{ ...process.env,SMART_HOME_DB_PATH:dbPath,SMART_HOME_DATA_DIR:dataDir },
    encoding:"utf8"
  });
  assert.equal(result.status,0,result.stderr || result.stdout);
}

test("legacy unassigned devices stay unassigned and other accounts get isolated homes", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),"smart-home-homes-"));
  const dbPath = path.join(dataDir,"legacy.sqlite");
  try {
    initializeDatabase(dbPath,dataDir);
    const legacy = new Database(dbPath);
    assert.equal(legacy.prepare("SELECT COUNT(*) AS count FROM devices").get().count,0);
    assert.equal(legacy.prepare("SELECT COUNT(*) AS count FROM scenarios").get().count,0);
    legacy.exec(`
      INSERT INTO users (id,name,email,password_hash,role) VALUES
        (1,'Owner','owner@example.invalid','hash','admin'),
        (2,'Guest','guest@example.invalid','hash','user');
      INSERT INTO devices (id,name,type,room) VALUES (10,'Legacy lamp','light','Kitchen');
      INSERT INTO scenarios (id,name,description,owner_user_id) VALUES (20,'Legacy routine','Routine',1);
      INSERT INTO notifications (id,message,kind) VALUES (30,'Legacy notification','info');
      INSERT INTO activity_logs (id,event_type,message) VALUES (40,'legacy.event','Legacy activity');
    `);
    legacy.close();

    initializeDatabase(dbPath,dataDir);
    const migrated = new Database(dbPath);
    try {
      const homes = migrated.prepare(`
        SELECT h.id,h.owner_user_id,hm.role
        FROM homes h JOIN home_members hm ON hm.home_id=h.id AND hm.user_id=h.owner_user_id
        ORDER BY h.owner_user_id
      `).all();
      assert.equal(homes.length,2);
      assert.ok(homes.every(home => home.role==="admin"));
      const ownerHome = homes.find(home => home.owner_user_id===1).id;
      const guestHome = homes.find(home => home.owner_user_id===2).id;
      assert.equal(migrated.prepare("SELECT home_id FROM devices WHERE id=10").get().home_id,null);
      assert.equal(migrated.prepare("SELECT home_id FROM scenarios WHERE id=20").get().home_id,ownerHome);
      assert.equal(migrated.prepare("SELECT home_id FROM notifications WHERE id=30").get().home_id,ownerHome);
      assert.equal(migrated.prepare("SELECT home_id FROM activity_logs WHERE id=40").get().home_id,ownerHome);
      for (const table of ["devices","notifications","activity_logs"]) {
        assert.equal(migrated.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE home_id=?`).get(guestHome).count,0);
      }
      const starterScenarios=migrated.prepare(`
        SELECT name,active FROM scenarios WHERE home_id=? ORDER BY id
      `).all(guestHome);
      assert.deepEqual(starterScenarios.map(scenario=>scenario.name),["Доброе утро","Ночь","Я ухожу"]);
      assert.ok(starterScenarios.every(scenario=>scenario.active===0));
      assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM home_states WHERE home_id=?").get(guestHome).count,2);
      const markedHome=migrated.prepare("INSERT INTO homes (name,owner_user_id) VALUES (?,?)")
        .run("Already marked home",1).lastInsertRowid;
      migrated.prepare(`
        INSERT INTO home_states (home_id,state_key,state_value)
        VALUES (?,'starter_scenarios_initialized','1')
      `).run(markedHome);
      migrated.close();

      initializeDatabase(dbPath,dataDir);
      initializeDatabase(dbPath,dataDir);
      const repaired=new Database(dbPath);
      try {
        const repairedScenarios=repaired.prepare(`
          SELECT name,active FROM scenarios WHERE home_id=? ORDER BY id
        `).all(markedHome);
        assert.deepEqual(repairedScenarios.map(scenario=>scenario.name),["Доброе утро","Ночь","Я ухожу"]);
        assert.ok(repairedScenarios.every(scenario=>scenario.active===0));
      } finally {
        repaired.close();
      }
    } finally {
      if (migrated.open) migrated.close();
    }
  } finally {
    fs.rmSync(dataDir,{recursive:true,force:true});
  }
});

test("saved retired conditions are removed and their scenarios disabled", () => {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"smart-home-retired-conditions-"));
  const dbPath=path.join(dataDir,"legacy.sqlite");
  try {
    initializeDatabase(dbPath,dataDir);
    const legacy=new Database(dbPath);
    legacy.exec(`
      INSERT INTO users (id,name,email,password_hash,role)
      VALUES (1,'Owner','owner@example.invalid','hash','admin');
      INSERT INTO homes (id,name,owner_user_id) VALUES (1,'Owner home',1);
      INSERT INTO home_members (home_id,user_id,role) VALUES (1,1,'admin');
      INSERT INTO devices (id,home_id,name,type,room)
      VALUES (1,1,'Hall light','light','Hall');
      INSERT INTO scenarios (id,home_id,name,description,owner_user_id,active)
      VALUES (1,1,'Old routine','Remove retired conditions',1,1);
      INSERT INTO scenario_conditions (scenario_id,position,condition_type,config_json)
      VALUES
        (1,0,'illuminance_changed','{"threshold":20}'),
        (1,1,'humidity_above','{"threshold":60}'),
        (1,2,'humidity_below','{"threshold":30}'),
        (1,3,'motion_clear','{"deviceId":1}');
      INSERT INTO scenario_actions (scenario_id,position,action_type,config_json)
      VALUES (1,0,'notify','{"message":"Bright"}');
      INSERT INTO scenario_actions (scenario_id,position,action_type,config_json)
      VALUES (1,1,'heating_off','{"deviceId":1}');
      INSERT INTO scenarios (id,home_id,name,description,owner_user_id,active)
      VALUES (2,1,'Brightness routine','Keep brightness trigger',1,1);
      INSERT INTO scenario_conditions (scenario_id,position,condition_type,config_json)
      VALUES (2,0,'brightness_above','{"deviceId":1,"threshold":20}');
      INSERT INTO scenario_actions (scenario_id,position,action_type,config_json)
      VALUES (2,0,'notify','{"message":"Bright"}');
      INSERT INTO scenario_actions (scenario_id,position,action_type,config_json)
      VALUES (2,1,'light_color','{"deviceId":1,"mode":"warm"}');
      INSERT INTO scenarios (id,home_id,name,description,owner_user_id,active)
      VALUES (3,1,'свет','Restore brightness trigger',1,0);
      INSERT INTO scenario_actions (scenario_id,position,action_type,config_json)
      VALUES (3,0,'devices_on','{"deviceIds":[1]}');
    `);
    legacy.close();

    initializeDatabase(dbPath,dataDir);
    const migrated=new Database(dbPath);
    try {
      assert.equal(migrated.prepare(`
        SELECT COUNT(*) AS count FROM scenario_conditions WHERE scenario_id=1
      `).get().count,0);
      assert.equal(migrated.prepare("SELECT active FROM scenarios WHERE id=1").get().active,0);
      assert.deepEqual(
        migrated.prepare("SELECT condition_type,config_json FROM scenario_conditions WHERE scenario_id=2").get(),
        {condition_type:"brightness_above",config_json:'{"deviceId":1,"threshold":20}'}
      );
      assert.equal(migrated.prepare("SELECT active FROM scenarios WHERE id=2").get().active,1);
      assert.deepEqual(
        migrated.prepare("SELECT action_type FROM scenario_actions WHERE scenario_id=2 ORDER BY position").all().map(row=>row.action_type),
        ["notify","light_color"]
      );
      assert.deepEqual(
        migrated.prepare("SELECT condition_type,config_json FROM scenario_conditions WHERE scenario_id=3").get(),
        {condition_type:"brightness_above",config_json:'{"threshold":20}'}
      );
      assert.equal(migrated.prepare("SELECT active FROM scenarios WHERE id=3").get().active,1);
      assert.deepEqual(
        migrated.prepare("SELECT action_type FROM scenario_actions WHERE scenario_id=1").all().map(row=>row.action_type),
        ["notify"]
      );
    } finally {
      migrated.close();
    }
  } finally {
    fs.rmSync(dataDir,{recursive:true,force:true});
  }
});
