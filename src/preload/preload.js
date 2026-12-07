'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const EVENTS = new Set([
  'copilot:event', 'meeting:started', 'meeting:ended', 'audio:control', 'overlay:status',
  'overlay:nav', 'overlay:focusAsk', 'overlay:collapsed', 'settings:changed'
]);

const invoke = (ch, ...args) => ipcRenderer.invoke(ch, ...args);

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  info: () => invoke('app:info'),

  getSettings: () => invoke('settings:get'),
  saveSettings: (patch) => invoke('settings:save', patch),

  getWorkspace: () => invoke('workspace:get'),
  addResumeDialog: () => invoke('resume:addDialog'),
  addResumePath: (p) => invoke('resume:addPath', p),
  removeResume: () => invoke('resume:remove'),
  addDocsDialog: () => invoke('docs:addDialog'),
  addDocsPaths: (paths) => invoke('docs:addPaths', paths),
  removeDoc: (docId) => invoke('docs:remove', docId),
  docSections: (docId) => invoke('docs:sections', docId),
  pathForFile: (file) => webUtils.getPathForFile(file),

  testLLM: () => invoke('test:llm'),
  testSTT: () => invoke('test:stt'),
  askMicPermission: () => invoke('perm:mic'),

  ask: (text, origin) => invoke('copilot:ask', text, origin),
  answerNow: () => invoke('copilot:answerNow'),
  clearBuffer: () => invoke('copilot:clearBuffer'),
  screenshot: (note) => invoke('copilot:screenshot', note),

  meetingStart: (audio) => invoke('meeting:start', audio),
  meetingEnd: () => invoke('meeting:end'),
  togglePause: () => invoke('meeting:togglePause'),
  toggleClickThrough: () => invoke('overlay:toggleClickThrough'),
  toggleCollapse: () => invoke('overlay:toggleCollapse'),
  hideOverlay: () => invoke('overlay:hide'),
  cycleOpacity: () => invoke('overlay:cycleOpacity'),

  openNotes: (p) => invoke('notes:open', p),
  openNotesFolder: () => invoke('notes:openFolder'),

  sendUtterance: (u) => ipcRenderer.send('audio:utterance', u),
  sendVad: (v) => ipcRenderer.send('audio:vad', v),
  audioError: (message) => ipcRenderer.send('audio:error', message),

  on: (channel, cb) => {
    if (!EVENTS.has(channel)) return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  }
});
