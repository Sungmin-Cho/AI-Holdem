import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = name => fs.readFileSync(new URL(`../server/public/${name}`,import.meta.url),'utf8');
test('unverifiable recovery exposes a guarded end action and confirms error restart',()=>{
  const html=read('lobby.html'),js=read('lobby.js');
  assert.match(html,/id="result-end" hidden/);
  assert.match(js,/BAD_PLAYER_RECOVERY:/);
  assert.match(js,/recoveryExit\?\.mode === 'finalize'/);
  assert.match(js,/\$\("result-end"\)\.disabled = busy/);
  assert.match(js,/\$\("result-restart"\)\.onclick = \(\) => snapshot\.state === 'error' \? confirm/);
});
test('online session fieldset and join page are pinned',()=>{
  const html=read('lobby.html'), join=read('join.html'), app=read('app.js'), action=read('action-controller.js'), lobby=read('lobby.js'), joinJs=read('join.js');
  assert.match(html,/id="online-session"/);
  assert.ok(html.includes('이 링크는 암호화되지 않습니다'));
  assert.match(html,/name="totalSeats"/);
  assert.match(join,/id="join-form"/);
  assert.match(join,/id="join-code"/);
  assert.equal(app.includes('crypto.randomUUID'), false);
  assert.equal(action.includes('crypto.randomUUID'), false);
  assert.equal(lobby.includes('crypto.randomUUID'), false);
  assert.equal(joinJs.includes('crypto.randomUUID'), false);
  assert.match(app,/function legacyGameEpoch/);
  assert.match(lobby, /snapshot\?\.room/);
  assert.match(lobby, /setup\.totalSeats/);
  assert.equal((app.match(/crypto\.subtle/g) || []).length, 1);
});
test('fresh retry has a separate confirmation explaining seat memory loss',()=>{
  const html=read('lobby.html'),js=read('lobby.js');
  for(const id of ['retry-fresh-session','fresh-session-dialog','fresh-session-yes','fresh-session-no']) assert.match(html,new RegExp(`id="${id}"`));
  for(const text of ['대화 기억','페르소나 카드·칩·핸드 기록은 유지','교정 안내 없이']) assert.ok(html.includes(text));
  assert.match(js,/freshSession:\s*true/);
  assert.match(js,/freshSessionAvailable/);
  assert.match(js,/freshSessionAuthorized/);
  assert.match(js,/RETRY_NOT_APPLIED:/);
  assert.match(js,/재시도를 다시 선택/);
});

test('new lobby games explicitly select normal pace with four Korean labels', () => {
  const html=read('lobby.html'),js=read('lobby.js');
  assert.match(html, /<select name="pace">/);
  for(const [value,label] of [['instant','즉시'],['fast','빠름'],['normal','보통'],['slow','느림']]) {
    assert.match(html,new RegExp(`<option value="${value}"[^>]*>${label}</option>`));
  }
  assert.match(html, /<option value="normal" selected>/);
  assert.match(js, /"pace",/);
});

test('new lobby games choose the hand result display time apart from the AI pace', () => {
  const html=read('lobby.html'),js=read('lobby.js');
  assert.match(html, /<select name="resultHoldSec"/);
  for(const [value,label] of [['0','대기 없음'],['2','2초'],['4','4초'],['6','6초'],['10','10초']]) {
    assert.match(html,new RegExp(`<option value="${value}"[^>]*>${label}</option>`));
  }
  assert.match(html, /<option value="4" selected>4초<\/option>/);
  assert.match(js, /if \(data\.get\("resultHoldSec"\) !== null\) setup\.resultHoldSec = Number\(data\.get\("resultHoldSec"\)\)/);
  // A valid prefill outside the listed choices is added, never mapped to another one.
  assert.match(js, /key === "resultHoldSec" && field\.options/);
});

test('lobby tournaments level up by time by default with a hand-period alternative', () => {
  const html=read('lobby.html'),js=read('lobby.js');
  assert.match(html, /<select name="levelMode"[^>]*>\s*<option value="time" selected>시간<\/option>\s*<option value="hands">핸드 수<\/option>/);
  assert.match(html, /name="levelMinutes" type="number" value="2" min="1" max="60"/);
  assert.match(html, /id="level-every-field" hidden/);
  assert.match(html, /name="levelEvery" type="number" value="8" min="1"/);
  // Only the chosen period reaches the setup, so the other default never conflicts.
  assert.match(js, /data\.get\("levelMode"\) === "hands" \? "levelEvery" : "levelMinutes"/);
  assert.match(js, /defaults\.levelEvery !== undefined\) form\.elements\.levelMode\.value = "hands"/);
});
test('#430 the host chooses what spectators see when opening the room, and no screen states "all cards" as a fact',()=>{
  const html=read('lobby.html'),js=read('lobby.js'),join=read('join.html'),joinJs=read('join.js'),app=read('app.js'),help=read('help-panel.js');
  const select=html.match(/<select[^>]*id="spectator-cards"[^>]*>[\s\S]*?<\/select>/);
  assert.ok(select,'a select beside the action time limit');
  assert.deepEqual([...select[0].matchAll(/<option value="([^"]+)"([^>]*)>([^<]+)</g)].map(m=>[m[1],m[3],/selected/.test(m[2])]),
    [['all','모든 카드',true],['public','공개된 카드만',false]]);
  assert.ok(html.indexOf('id="action-timeout"')<html.indexOf('id="spectator-cards"')&&html.indexOf('id="spectator-cards"')<html.indexOf('id="room-open"'));
  // It is a room option, not a game setup field: the setup the start sends has no such key.
  assert.doesNotMatch(select[0],/name=/);
  assert.match(js,/const spectatorCards = spectatorCardsChoice\(\$\("spectator-cards"\)\?\.value\)/);
  assert.match(js,/room\.spectatorCards/,'the open room panel shows the chosen value');
  assert.ok(html.includes('id="room-spectator-cards"'));
  assert.ok(html.includes('탈락한 사람과 게임 시작 뒤 들어온 사람'));
  // The sentences that said every card is shown now follow the value or are neutral.
  assert.equal(join.includes('관전자에게는 모든 카드가 공개됩니다'),false);
  assert.equal(help.includes('관전자에게는 모든 카드가 공개됩니다'),false);
  assert.equal(html.includes('관전자에게 모든 카드가 실시간 공개됩니다'),false);
  assert.match(joinJs,/state\.room\.spectatorCards === 'public'/);
  assert.match(app,/view\?\.spectatorCards === 'public' \? '관전 중 · 공개된 카드만 표시'/);
  assert.ok(join.includes('id="waiting-spectator-cards"'),'the waiting screen shows the room value');
  assert.match(joinJs,/waiting-spectator-cards/);
});
test('#430 the lobby sends exactly the chosen value and holds the selector still while a room is live',()=>{
  const js=read('lobby.js');
  assert.match(js,/const spectatorCards = spectatorCardsChoice\(\$\("spectator-cards"\)\?\.value\)/);
  assert.match(js,/\$\("spectator-cards"\)\.disabled\s*=\s*roomIsLive\(\)/);
  assert.match(js,/\$\("spectator-cards"\)\.value\s*=\s*snapshot\.room\.spectatorCards === "public" \? "public" : "all"/);
});
