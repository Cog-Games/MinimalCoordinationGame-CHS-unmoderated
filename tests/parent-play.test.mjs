// Exercise the real start handlers and workbook writer with no study uploads.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { googleDriveFetch, sessionWorkbookName } from '../client/src/data/GoogleDriveTransport.js';
import { CONFIG } from '../client/src/config/gameConfig.js';

const sheetJs = { ArrayBuffer, Uint8Array, DataView };
vm.runInNewContext(fs.readFileSync('client/public/vendor/xlsx.full.min.js', 'utf8'), sheetJs);
const { XLSX } = sheetJs;
const messages = [];
const noop = () => {};
const element = () => ({
  style: {}, children: [], setAttribute: noop, removeAttribute: noop, focus: noop, remove: noop,
  append(...children) { this.children.push(...children); },
  addEventListener(type, fn) { this[type] = fn; },
  play: async () => {}
});
const fields = {};
let download, returnedHome = false;
globalThis.document = {
  body: { ...element(), append(panel) { this.panel = panel; } },
  getElementById: id => fields[id] ?? null,
  createElement: tag => tag === 'a' ? { click() { download = this; } } : element(),
  addEventListener: noop, removeEventListener: noop
};
globalThis.window = {
  XLSX,
  location: { search: '?child=CHILD_ID&response=RESPONSE_ID&participantId=CHILD_PID', hostname: 'test.invalid',
    reload() { returnedHome = true; } },
  addEventListener: noop, removeEventListener: noop, parent: { postMessage: msg => messages.push(msg) }
};
globalThis.fetch = async () => ({ ok: false });
CONFIG.server.staticAI = true;
CONFIG.server.enableGoogleDriveSave = false;
CONFIG.server.researchStorage = 'google-drive';
const { GameApplication } = await import('../client/src/core/GameApplication.js');
class TestGame extends GameApplication {
  setupResearchStorage() {
    this.snapshots = [];
    this.dataStore = {
      sessionId: 'a'.repeat(32), revision: 0, flush: noop,
      save: async snapshot => { this.dataStore.revision++; this.snapshots.push(snapshot); }
    };
  }
}

async function openGame() {
  for (const [id, value] of Object.entries({
    dobStartForm: '', startBtn: '', parentTryBtn: '', dobError: '', dobYear: '2020', dobMonth: '2',
    dobDay: '31', parentEmail: 'test@example.org', parentFirstName: 'Test', parentLastInitial: 's',
    welcomeVideo: '', welcomeContinueBtn: '', 'saving-status': ''
  })) fields[id] = { ...element(), value };
  const game = new TestGame({});
  await game.start();
  assert.match(game.container.innerHTML, /id="parentTryBtn" type="button"/);
  assert.equal(game.snapshots.length, 0);
  assert.equal(game.storageInterval, undefined);
  return game;
}

const log = console.log;
console.log = noop;
const adult = await openGame();
try {
  fields.parentTryBtn.click();
  const tm = adult.timelineManager;
  assert.equal(tm.stages[tm.currentStageIndex].type, 'welcome_info');
  assert.match(adult.container.innerHTML, /welcomeVideo/);
  assert.equal(tm.stages.filter(s => s.type === 'trial').length, 21);
  assert(tm.stages.some(s => s.type === 'comprehension_check'));
  assert.equal(tm.stages.at(-2).type, 'questionnaire');
  assert.equal(adult.snapshots[0].saveCheckpoint, 'session_started');
  const control = name => document.body.panel.children.find(item => item.textContent === name);
  const design = await adult.experimentManager.getTrialDesign('StagHunt', 0);
  adult.gameStateManager.initializeTrial(0, 'StagHunt', design);
  adult.gameStateManager.finalizeTrial(false, { timeout: true });
  tm.showEndExperimentInfoStage();
  tm.emit('data-save-success');
  assert.equal(messages.length, 0);
  for (const snapshot of adult.snapshots) {
    assert.equal(snapshot.participantType, 'adult');
    assert.equal(snapshot.participantId, tm.experimentData.participantId);
    assert.doesNotMatch(JSON.stringify(snapshot), /CHILD_ID|CHILD_PID|RESPONSE_ID|test@example.org/);
    for (const key of ['participantDob', 'parentFirstName', 'parentLastInitial', 'parentEmail', 'parentEmailUse']) {
      assert.equal(snapshot[key], null);
    }
    assert.equal(sessionWorkbookName(snapshot), 'cake_adult_' + snapshot.sessionId + '.xlsx');
  }
  const snapshot = adult.snapshots.at(-1);
  assert.equal(snapshot.sessionStatus, 'completed');
  assert.equal(snapshot.completionCode, '');
  assert.equal(snapshot.allTrialsData[0].participantType, 'adult');
  const record = { sessionId: snapshot.sessionId, snapshot, revision: adult.dataStore.revision };
  const verify = workbook => {
    for (const name of ['Session', 'Meta', 'ParticipantInfo', 'SessionMetadata']) {
      const rows = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1 });
      assert.equal(rows.find(row => row[0] === 'participantType')?.[1], 'adult', name);
    }
    for (const name of ['ExperimentData', 'Trials']) {
      assert.equal(XLSX.utils.sheet_to_json(workbook.Sheets[name])[0].participantType, 'adult', name);
    }
  };
  const { resolveObjectURL } = await import('node:buffer');
  await control('Download Excel').onclick();
  assert.equal(download.download, sessionWorkbookName(snapshot));
  const contents = new Uint8Array(await resolveObjectURL(download.href).arrayBuffer());
  assert.equal(String.fromCharCode(...contents.slice(0, 2)), 'PK');
  verify(XLSX.read(contents, { type: 'array' }));
  const send = googleDriveFetch({ XLSX: () => XLSX, fetchImpl: async (_, {method, body}) => {
    const protocol = 'cake-session-upsert-v1';
    if (method === 'GET') return { ok: true, json: async () => ({ protocol }) };
    assert.equal(body.get('filenameLabel'), 'adult');
    assert.equal(body.get('filename'), sessionWorkbookName(snapshot));
    verify(XLSX.read(body.get('filedata'), { type: 'base64' }));
    return { ok: true, json: async () => ({ protocol, status: 'success', fileId: 'test',
      fileName: body.get('filename'), revision: record.revision, storedRevision: record.revision, sessionId: record.sessionId }) };
  }});
  await send('https://script.google.com/macros/s/test/exec', { body: JSON.stringify(record) });
  await control('Back to home').onclick();
  assert(returnedHome);
  assert.equal(adult.snapshots.at(-1).participantType, 'adult');
} finally {
  adult.destroy();
}

const child = await openGame();
try {
  const submit = () => fields.dobStartForm.submit({ preventDefault: noop });
  submit();
  assert.equal(child.snapshots.length, 0, 'Invalid DOB must stay at intake');
  fields.dobDay.value = '15';
  submit();
  assert.equal(child.timelineManager.stages[child.timelineManager.currentStageIndex].type, 'welcome_info');
  const snapshot = child.snapshots.at(-1);
  assert.equal(snapshot.participantType, 'child');
  assert.equal(snapshot.participantDob, '2020-02-15');
  assert.equal(snapshot.parentFirstName, 'Test');
  assert.equal(snapshot.parentLastInitial, 'S');
  assert.equal(snapshot.lookitChildId, 'CHILD_ID');
  assert.equal(snapshot.lookitResponseId, 'RESPONSE_ID');
  assert.equal(sessionWorkbookName(snapshot), 'cake_test@example.org_' + snapshot.sessionId + '.xlsx');
  child.timelineManager.showEndExperimentInfoStage();
  child.timelineManager.emit('data-save-success');
  assert.deepEqual(messages, [{ type: 'exp-lookit:next' }]);
} finally {
  child.destroy();
  console.log = log;
}
console.log('PASS: parent and child intake, full timeline, isolated IDs, session labels, workbook download, Drive payload and completion.');
