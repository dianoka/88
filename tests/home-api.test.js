const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const Database = require("better-sqlite3");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const root = path.join(__dirname,"..");

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve,reject) => {
    server.once("error",reject);
    server.listen(0,"127.0.0.1",resolve);
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitForServer(child,baseUrl) {
  const deadline = Date.now()+10000;
  while (Date.now()<deadline) {
    if (child.exitCode!==null) throw new Error("Test server exited before becoming ready.");
    try {
      const response=await fetch(`${baseUrl}/api/csrf`,{signal:AbortSignal.timeout(500)});
      if(response.ok) return;
    } catch {}
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw new Error("Test server did not become ready.");
}

async function createSession(baseUrl,credentials) {
  const csrfResponse=await fetch(`${baseUrl}/api/csrf`,{headers:{"X-Forwarded-Proto":"https"}});
  const cookie=csrfResponse.headers.get("set-cookie")?.split(";")[0];
  const csrf=(await csrfResponse.json()).token;
  const response=await fetch(`${baseUrl}/api/register`,{
    method:"POST",
    headers:{
      "Content-Type":"application/json","x-csrf-token":csrf,
      "X-Forwarded-Proto":"https","X-Forwarded-For":"203.0.113.10",Cookie:cookie
    },
    body:JSON.stringify(credentials)
  });
  const data=await response.json();
  assert.equal(response.status,201,data.error);
  const setCookie=response.headers.get("set-cookie")||"";
  return {
    cookie:setCookie.split(";")[0]||cookie,
    secureCookie:/;\s*secure/i.test(setCookie),
    csrf:data.token,
    user:data.user
  };
}

async function request(baseUrl,session,url,method="GET",body) {
  const response=await fetch(`${baseUrl}${url}`,{
    method,
    headers:{
      ...(body===undefined?{}:{"Content-Type":"application/json"}),
      "X-Forwarded-Proto":"https",
      ...(session.cookie?{Cookie:session.cookie}:{}),
      ...(method==="GET"?{}:{"x-csrf-token":session.csrf})
    },
    ...(body===undefined?{}:{body:JSON.stringify(body)})
  });
  const data=await response.json();
  if(response.headers.get("set-cookie")) session.cookie=response.headers.get("set-cookie").split(";")[0];
  return { response,data };
}

async function waitForScenarioExecution(baseUrl,session,scenarioId) {
  const deadline=Date.now()+3000;
  while(Date.now()<deadline) {
    const result=await request(baseUrl,session,`/api/scenario-executions?scenarioId=${scenarioId}`);
    const execution=result.data.executions?.[0];
    if(execution&&execution.status!=="running") return execution;
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  throw new Error(`Scenario ${scenarioId} did not finish in time.`);
}

test("homes isolate devices and scenarios while invitations grant home-specific access", async () => {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"smart-home-api-"));
  const port=await unusedPort();
  const baseUrl=`http://127.0.0.1:${port}`;
  const child=spawn(process.execPath,["server.js"],{
    cwd:root,
    env:{
      ...process.env,
      PORT:String(port),
      NODE_ENV:"production",
      SESSION_SECRET:crypto.randomBytes(32).toString("hex"),
      SMART_HOME_DATA_DIR:dataDir,
      SMART_HOME_DB_PATH:path.join(dataDir,"smart-home.sqlite"),
      VK_GROUP_TOKEN:"",
      VK_GROUP_ID:"",
      VK_CALLBACK_SECRET:"",
      VK_CONFIRMATION_TOKEN:""
    },
    stdio:["ignore","ignore","pipe"]
  });
  let serverError="";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data",chunk=>{serverError+=chunk;});
  try {
    await waitForServer(child,baseUrl);
    const httpCsrfResponse=await fetch(`${baseUrl}/api/csrf`);
    assert.doesNotMatch(httpCsrfResponse.headers.get("set-cookie")||"",/;\s*secure/i);
    const pageResponse=await fetch(`${baseUrl}/`);
    const contentSecurityPolicy=pageResponse.headers.get("content-security-policy")||"";
    assert.doesNotMatch(contentSecurityPolicy,/upgrade-insecure-requests/i);
    const owner=await createSession(baseUrl,{name:"Owner",email:"owner@example.invalid",password:"owner-password"});
    const guest=await createSession(baseUrl,{name:"Guest",email:"guest@example.invalid",password:"guest-password"});
    assert.equal(owner.user.role,"admin");
    assert.equal(guest.user.role,"admin");
    assert.notEqual(owner.user.id,guest.user.id);
    assert.equal(owner.secureCookie,true);
    assert.equal(guest.secureCookie,true);
    let account=await request(baseUrl,owner,"/api/me");
    assert.equal(account.data.user.id,owner.user.id);
    assert.equal(account.data.user.name,"Owner");
    const duplicate=await request(baseUrl,owner,"/api/register","POST",{
      name:"Changed owner",email:"OWNER@example.invalid",password:"different-password"
    });
    assert.equal(duplicate.response.status,409);
    account=await request(baseUrl,owner,"/api/me");
    assert.equal(account.data.user.id,owner.user.id);
    assert.equal(account.data.user.name,"Owner");
    const logout=await request(baseUrl,owner,"/api/logout","POST",{});
    assert.equal(logout.response.status,200);
    account=await request(baseUrl,owner,"/api/me");
    assert.equal(account.data.user,null);
    const csrf=await request(baseUrl,owner,"/api/csrf");
    owner.csrf=csrf.data.token;
    const login=await request(baseUrl,owner,"/api/login","POST",{
      email:"owner@example.invalid",password:"owner-password"
    });
    assert.equal(login.response.status,200);
    assert.equal(login.data.user.id,owner.user.id);
    owner.csrf=login.data.token;
    account=await request(baseUrl,owner,"/api/me");
    assert.equal(account.data.user.id,owner.user.id);
    const ownHomes=await request(baseUrl,owner,"/api/homes");
    assert.equal(ownHomes.response.status,200);
    assert.equal(ownHomes.data.homes.length,1);
    assert.equal(ownHomes.data.homes[0].isOwner,true);
    const invite=await request(baseUrl,owner,"/api/home-invitations","POST",{role:"user"});
    assert.equal(invite.response.status,201);
    const adminInvite=await request(baseUrl,owner,"/api/home-invitations","POST",{role:"admin"});
    assert.equal(adminInvite.response.status,400);
    const invitePreview=await request(baseUrl,owner,`/api/home-invitations/${invite.data.token}`);
    assert.equal(invitePreview.data.role,"user");
    const unknownApi=await request(baseUrl,owner,"/api/does-not-exist");
    assert.equal(unknownApi.response.status,404);
    assert.match(unknownApi.data.error,/API/i);

    let result=await request(baseUrl,owner,"/api/dashboard");
    assert.equal(result.data.devices.length,0);
    assert.deepEqual(result.data.scenarios.map(scenario=>scenario.name),["Доброе утро","Ночь","Я ухожу"]);
    assert.ok(result.data.scenarios.every(scenario=>scenario.active===0));
    assert.ok(result.data.scenarios.every(scenario=>scenario.actions.length===0));
    for (const scenario of result.data.scenarios) {
      const run=await request(baseUrl,owner,`/api/scenarios/${scenario.id}/run`,"POST",{});
      assert.equal(run.response.status,409);
      const enable=await request(baseUrl,owner,`/api/scenarios/${scenario.id}`,"PATCH",{active:1});
      assert.equal(enable.response.status,409);
    }
    assert.equal(result.data.notifications.length,0);
    const deviceResponse=await request(baseUrl,owner,"/api/devices","POST",{
      name:"Owner lamp",type:"light",room:"Kitchen"
    });
    assert.equal(deviceResponse.response.status,201);
    const ownerDeviceId=deviceResponse.data.device.id;
    result=await request(baseUrl,owner,"/api/dashboard");
    assert.deepEqual(result.data.devices.map(device=>device.id),[ownerDeviceId]);
    const ownerSpareResponse=await request(baseUrl,owner,"/api/devices","POST",{
      name:"Owner thermostat",type:"thermostat",room:"Living room"
    });
    assert.equal(ownerSpareResponse.response.status,201);
    const ownerSpareId=ownerSpareResponse.data.device.id;
    const thermostatOn=await request(baseUrl,owner,`/api/devices/${ownerSpareId}`,"PATCH",{status:1});
    assert.equal(thermostatOn.response.status,200);
    assert.equal(thermostatOn.data.device.value,"22°C");
    assert.equal(JSON.parse(thermostatOn.data.device.state_json).temperature,22);
    result=await request(baseUrl,owner,"/api/dashboard");
    assert.equal(result.data.devices.find(device=>device.id===ownerSpareId).value,"22°C");
    const ownerScenario=await request(baseUrl,owner,"/api/scenarios","POST",{
      name:"Owner routine",description:"Turn on the lamp",conditionLogic:"AND",
      conditions:[{type:"manual"}],
      actions:[{type:"light_on",deviceId:ownerDeviceId}]
    });
    assert.equal(ownerScenario.response.status,201,ownerScenario.data.error);

    result=await request(baseUrl,guest,"/api/dashboard");
    assert.equal(result.data.devices.length,0);
    assert.deepEqual(result.data.scenarios.map(scenario=>scenario.name),["Доброе утро","Ночь","Я ухожу"]);
    let denied=await request(baseUrl,guest,`/api/devices/${ownerDeviceId}`,"PATCH",{status:1});
    assert.equal(denied.response.status,404);

    const ownerAccept=await request(baseUrl,owner,"/api/home-invitations/accept","POST",{token:invite.data.token});
    assert.equal(ownerAccept.response.status,409);
    assert.equal(ownerAccept.data.user,undefined);
    account=await request(baseUrl,owner,"/api/me");
    assert.equal(account.data.user.id,owner.user.id);
    assert.equal(account.data.user.role,"admin");
    const accepted=await request(baseUrl,guest,"/api/home-invitations/accept","POST",{token:invite.data.token});
    assert.equal(accepted.response.status,200);
    assert.equal(accepted.data.user.role,"user");
    assert.equal(accepted.data.user.id,guest.user.id);
    assert.equal(accepted.data.user.isHomeOwner,false);
    const guestDelete=await request(baseUrl,guest,`/api/homes/members/${owner.user.id}`,"DELETE",{});
    assert.equal(guestDelete.response.status,403);
    const adminPromotion=await request(baseUrl,owner,`/api/users/${guest.user.id}/role`,"PATCH",{role:"admin"});
    assert.equal(adminPromotion.response.status,400);
    result=await request(baseUrl,guest,"/api/dashboard");
    assert.deepEqual(result.data.devices.map(device=>device.id),[ownerDeviceId,ownerSpareId]);
    assert.ok(result.data.scenarios.some(scenario=>scenario.id===ownerScenario.data.scenario.id));
    assert.equal(result.data.scenarios.length,4);
    const usedAgain=await request(baseUrl,owner,"/api/home-invitations/accept","POST",{token:invite.data.token});
    assert.equal(usedAgain.response.status,409);
    const usedByGuest=await request(baseUrl,guest,"/api/home-invitations/accept","POST",{token:invite.data.token});
    assert.equal(usedByGuest.response.status,409);

    const homes=await request(baseUrl,guest,"/api/homes");
    const personalHome=homes.data.homes.find(home=>home.isOwner);
    assert.ok(personalHome);
    const switched=await request(baseUrl,guest,"/api/homes/active","POST",{homeId:personalHome.id});
    assert.equal(switched.data.user.role,"admin");
    const personalDevice=await request(baseUrl,guest,"/api/devices","POST",{
      name:"Guest lamp",type:"light",room:"Bedroom"
    });
    assert.equal(personalDevice.response.status,201);
    denied=await request(baseUrl,owner,`/api/devices/${personalDevice.data.device.id}`,"PATCH",{status:1});
    assert.equal(denied.response.status,404);

    const crossHomeScenario=await request(baseUrl,owner,"/api/scenarios","POST",{
      name:"Cross home",description:"Invalid device reference",conditionLogic:"AND",
      conditions:[{type:"manual"}],
      actions:[{type:"light_on",deviceId:personalDevice.data.device.id}]
    });
    assert.equal(crossHomeScenario.response.status,400);

    const blockedDelete=await request(baseUrl,owner,`/api/devices/${ownerDeviceId}`,"DELETE",{});
    assert.equal(blockedDelete.response.status,409);
    assert.equal(blockedDelete.data.requiresConfirmation,true);
    assert.deepEqual(blockedDelete.data.scenarioNames,["Owner routine"]);
    const confirmedDelete=await request(baseUrl,owner,`/api/devices/${ownerDeviceId}`,"DELETE",{
      removeScenarioReferences:true
    });
    assert.equal(confirmedDelete.response.status,200);
    result=await request(baseUrl,owner,"/api/dashboard");
    assert.deepEqual(result.data.devices.map(device=>device.id),[ownerSpareId]);
    const unlinkedScenario=result.data.scenarios.find(scenario=>scenario.id===ownerScenario.data.scenario.id);
    assert.equal(unlinkedScenario.active,0);
    assert.equal(unlinkedScenario.actions.length,0);

    const removed=await request(baseUrl,owner,`/api/homes/members/${guest.user.id}`,"DELETE",{});
    assert.equal(removed.response.status,200);
    result=await request(baseUrl,guest,"/api/dashboard");
    assert.deepEqual(result.data.devices.map(device=>device.id),[personalDevice.data.device.id]);
    assert.deepEqual(result.data.scenarios.map(scenario=>scenario.name),["Доброе утро","Ночь","Я ухожу"]);

    const temperatureAbove=await request(baseUrl,owner,"/api/scenarios","POST",{
      name:"Temperature above",description:"Test high temperature trigger",conditionLogic:"AND",
      conditions:[{type:"temperature_above",deviceId:ownerSpareId,threshold:24}],
      actions:[{type:"notify",message:"Temperature is high"}]
    });
    assert.equal(temperatureAbove.response.status,201,temperatureAbove.data.error);
    const setHighTemperature=await request(baseUrl,owner,`/api/devices/${ownerSpareId}`,"PATCH",{temperature:25});
    assert.equal(setHighTemperature.response.status,200,setHighTemperature.data.error);
    assert.equal(JSON.parse(setHighTemperature.data.device.state_json).temperature,25);
    assert.equal((await waitForScenarioExecution(baseUrl,owner,temperatureAbove.data.scenario.id)).status,"completed");

    const temperatureBelow=await request(baseUrl,owner,"/api/scenarios","POST",{
      name:"Temperature below",description:"Test low temperature trigger",conditionLogic:"AND",
      conditions:[{type:"temperature_below",deviceId:ownerSpareId,threshold:20}],
      actions:[{type:"notify",message:"Temperature is low"}]
    });
    assert.equal(temperatureBelow.response.status,201,temperatureBelow.data.error);
    const setLowTemperature=await request(baseUrl,owner,`/api/devices/${ownerSpareId}`,"PATCH",{temperature:18.5});
    assert.equal(setLowTemperature.response.status,200,setLowTemperature.data.error);
    assert.equal((await waitForScenarioExecution(baseUrl,owner,temperatureBelow.data.scenario.id)).status,"completed");

    for(const conditionType of [
      "smoke_detected","leak_detected","humidity_above","humidity_below",
      "motion_clear","illuminance_changed"
    ]) {
      const removedCondition=await request(baseUrl,owner,"/api/scenarios","POST",{
        name:`Removed condition ${conditionType}`,description:"Must not be supported",conditionLogic:"AND",
        conditions:[{type:conditionType}],actions:[{type:"notify",message:"Not supported"}]
      });
      assert.equal(removedCondition.response.status,400);
    }
    for(const eventType of ["humidity_changed","motion_clear","illuminance_changed"]) {
      const removedEvent=await request(baseUrl,owner,"/api/sensor-events","POST",{
        type:eventType,deviceId:ownerSpareId,value:20
      });
      assert.equal(removedEvent.response.status,400);
    }
    for(const actionType of ["ac_on","ac_off","heating_on","heating_off","security_disarm"]) {
      const removedAction=await request(baseUrl,owner,"/api/scenarios","POST",{
        name:`Removed action ${actionType}`,description:"Must not be supported",conditionLogic:"AND",
        conditions:[{type:"manual"}],actions:[{type:actionType}]
      });
      assert.equal(removedAction.response.status,400);
    }

    const lock=await request(baseUrl,owner,"/api/devices","POST",{
      name:"Front door",type:"lock",room:"Entrance"
    });
    const camera=await request(baseUrl,owner,"/api/devices","POST",{
      name:"Entrance camera",type:"camera",room:"Entrance"
    });
    assert.equal(lock.response.status,201);
    assert.equal(camera.response.status,201);
    const incompleteSecurityScenario=await request(baseUrl,owner,"/api/scenarios","POST",{
      name:"Incomplete security",description:"Must include a camera",conditionLogic:"AND",
      conditions:[{type:"manual"}],actions:[{type:"security_arm",deviceIds:[lock.data.device.id]}]
    });
    assert.equal(incompleteSecurityScenario.response.status,400);
    const securityScenario=await request(baseUrl,owner,"/api/scenarios","POST",{
      name:"Arm door and camera",description:"Enable door lock and camera",conditionLogic:"AND",
      conditions:[{type:"manual"}],
      actions:[{type:"security_arm",deviceIds:[lock.data.device.id,camera.data.device.id]}]
    });
    assert.equal(securityScenario.response.status,201,securityScenario.data.error);
    const securityRun=await request(baseUrl,owner,`/api/scenarios/${securityScenario.data.scenario.id}/run`,"POST",{});
    assert.equal(securityRun.response.status,202);
    assert.equal((await waitForScenarioExecution(baseUrl,owner,securityScenario.data.scenario.id)).status,"completed");
    const securedDashboard=await request(baseUrl,owner,"/api/dashboard");
    assert.equal(securedDashboard.data.security,"armed");
    assert.equal(securedDashboard.data.devices.find(device=>device.id===lock.data.device.id).status,1);
    assert.equal(securedDashboard.data.devices.find(device=>device.id===camera.data.device.id).status,1);

    const light=await request(baseUrl,owner,"/api/devices","POST",{
      name:"Hall light",type:"light",room:"Entrance"
    });
    assert.equal(light.response.status,201);
    const colorScenario=await request(baseUrl,owner,"/api/scenarios","POST",{
      name:"Color light",description:"Set a lamp light mode",conditionLogic:"AND",
      conditions:[{type:"manual"}],
      actions:[{type:"light_color",deviceId:light.data.device.id,mode:"cool"}]
    });
    assert.equal(colorScenario.response.status,201,colorScenario.data.error);
    const colorRun=await request(baseUrl,owner,`/api/scenarios/${colorScenario.data.scenario.id}/run`,"POST",{});
    assert.equal(colorRun.response.status,202,colorRun.data.error);
    assert.equal((await waitForScenarioExecution(baseUrl,owner,colorScenario.data.scenario.id)).status,"completed");
    const coloredDashboard=await request(baseUrl,owner,"/api/dashboard");
    const coloredState=JSON.parse(coloredDashboard.data.devices.find(device=>device.id===light.data.device.id).state_json);
    assert.equal(coloredState.mode,"cool");
    assert.equal(coloredState.brightness,90);
    const invalidColorMode=await request(baseUrl,owner,"/api/scenarios","POST",{
      name:"Invalid light mode",description:"Reject unsupported color",conditionLogic:"AND",
      conditions:[{type:"manual"}],
      actions:[{type:"light_color",deviceId:light.data.device.id,mode:"red"}]
    });
    assert.equal(invalidColorMode.response.status,400);

    const speaker=await request(baseUrl,owner,"/api/devices","POST",{
      name:"Living room speaker",type:"speaker",room:"Living room"
    });
    assert.equal(speaker.response.status,201,speaker.data.error);
    const musicScenario=await request(baseUrl,owner,"/api/scenarios","POST",{
      name:"Play music",description:"Ask the selected speaker to play music",conditionLogic:"AND",
      conditions:[{type:"manual"}],
      actions:[{type:"speaker_music",deviceId:speaker.data.device.id}]
    });
    assert.equal(musicScenario.response.status,201,musicScenario.data.error);
    const musicRun=await request(baseUrl,owner,`/api/scenarios/${musicScenario.data.scenario.id}/run`,"POST",{});
    assert.equal(musicRun.response.status,202,musicRun.data.error);
    assert.equal((await waitForScenarioExecution(baseUrl,owner,musicScenario.data.scenario.id)).status,"completed");
    const musicDashboard=await request(baseUrl,owner,"/api/dashboard");
    const musicScenarioInDashboard=musicDashboard.data.scenarios.find(item=>item.id===musicScenario.data.scenario.id);
    assert.equal(musicScenarioInDashboard.run_count,1);
    assert.equal(musicScenarioInDashboard.last_execution.status,"completed");
    assert.equal(musicScenarioInDashboard.last_execution.scenario_id,undefined);
    assert.equal(musicScenarioInDashboard.actions[0].type,"speaker_music");
    const speakerAfterMusic=musicDashboard.data.devices.find(device=>device.id===speaker.data.device.id);
    assert.equal(speakerAfterMusic.status,1);
    assert.deepEqual(JSON.parse(speakerAfterMusic.state_json),{
      playback:"playing",bluetooth:false,voiceCommand:"Living room speaker музыка"
    });
    const musicOff=await request(baseUrl,owner,`/api/devices/${speaker.data.device.id}`,"PATCH",{music:false});
    assert.equal(musicOff.response.status,200,musicOff.data.error);
    assert.equal(JSON.parse(musicOff.data.device.state_json).playback,"stopped");
    const musicOn=await request(baseUrl,owner,`/api/devices/${speaker.data.device.id}`,"PATCH",{music:true});
    assert.equal(musicOn.response.status,200,musicOn.data.error);
    assert.equal(JSON.parse(musicOn.data.device.state_json).playback,"playing");
    const bluetoothOn=await request(baseUrl,owner,`/api/devices/${speaker.data.device.id}`,"PATCH",{bluetooth:true});
    assert.equal(bluetoothOn.response.status,200,bluetoothOn.data.error);
    assert.equal(JSON.parse(bluetoothOn.data.device.state_json).bluetooth,true);
    const bluetoothOff=await request(baseUrl,owner,`/api/devices/${speaker.data.device.id}`,"PATCH",{bluetooth:false});
    assert.equal(bluetoothOff.response.status,200,bluetoothOff.data.error);
    assert.equal(JSON.parse(bluetoothOff.data.device.state_json).bluetooth,false);
    const musicOnThermostat=await request(baseUrl,owner,`/api/devices/${ownerSpareResponse.data.device.id}`,"PATCH",{music:true});
    assert.equal(musicOnThermostat.response.status,400);
    const phraseScenario=await request(baseUrl,owner,"/api/scenarios","POST",{
      name:"Voice light command",description:"Turn on the light with either phrase",conditionLogic:"OR",
      conditions:[
        {type:"speaker_phrase",deviceId:speaker.data.device.id,phrase:"включи свет"},
        {type:"speaker_phrase",deviceId:speaker.data.device.id,phrase:"свет в комнате"}
      ],
      actions:[{type:"light_on",deviceId:light.data.device.id}]
    });
    assert.equal(phraseScenario.response.status,201,phraseScenario.data.error);
    const recognizedPhrase=await request(baseUrl,owner,"/api/sensor-events","POST",{
      type:"speaker_phrase",deviceId:speaker.data.device.id,phrase:"Living room speaker, включи свет!"
    });
    assert.equal(recognizedPhrase.response.status,202,recognizedPhrase.data.error);
    assert.equal((await waitForScenarioExecution(baseUrl,owner,phraseScenario.data.scenario.id)).status,"completed");
    const lightAfterPhrase=await request(baseUrl,owner,"/api/dashboard");
    assert.equal(lightAfterPhrase.data.devices.find(device=>device.id===light.data.device.id).status,1);

    await request(baseUrl,owner,`/api/devices/${camera.data.device.id}`,"PATCH",{status:0});
    const brightnessScenario=await request(baseUrl,owner,"/api/scenarios","POST",{
      name:"Bright light trigger",description:"Turn on camera when the light is bright",conditionLogic:"AND",
      conditions:[{type:"brightness_above",threshold:20}],
      actions:[{type:"devices_on",deviceIds:[camera.data.device.id]}]
    });
    assert.equal(brightnessScenario.response.status,201,brightnessScenario.data.error);
    const brighterLight=await request(baseUrl,owner,`/api/devices/${light.data.device.id}`,"PATCH",{brightness:60});
    assert.equal(brighterLight.response.status,200,brighterLight.data.error);
    assert.equal(JSON.parse(brighterLight.data.device.state_json).brightness,60);
    assert.equal((await waitForScenarioExecution(baseUrl,owner,brightnessScenario.data.scenario.id)).status,"completed");
    const cameraAfterBrightness=await request(baseUrl,owner,"/api/dashboard");
    assert.equal(cameraAfterBrightness.data.devices.find(device=>device.id===camera.data.device.id).status,1);
    await request(baseUrl,owner,`/api/devices/${camera.data.device.id}`,"PATCH",{status:0});
    const dimmerLight=await request(baseUrl,owner,`/api/devices/${light.data.device.id}`,"PATCH",{brightness:10});
    assert.equal(dimmerLight.response.status,200,dimmerLight.data.error);
    await new Promise(resolve=>setTimeout(resolve,75));
    const brightnessExecutions=await request(baseUrl,owner,`/api/scenario-executions?scenarioId=${brightnessScenario.data.scenario.id}`);
    assert.equal(brightnessExecutions.data.executions.length,1);
  } finally {
    child.kill("SIGKILL");
    await new Promise(resolve=>{
      if(child.exitCode!==null) return resolve();
      const timeout=setTimeout(resolve,3000);
      child.once("exit",()=>{clearTimeout(timeout);resolve();});
    });
    if(child.exitCode===null&&child.signalCode===null) throw new Error(`Test server did not stop cleanly. ${serverError}`);
    fs.rmSync(dataDir,{recursive:true,force:true});
  }
});
