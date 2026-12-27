// Records what the tabs play. The container has no sound card, so this is the
// only place where the sound can be heard. The room (server/browser.js) opens
// this page, calls start() and gets the packets through `sendSound`.
const captured = new Set();
let mixer;

async function capture(tab) {
  if (!mixer || captured.has(tab.id)) return;
  captured.add(tab.id);
  try {
    const chromeMediaSourceId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId } } });
    const source = mixer.context.createMediaStreamSource(stream);
    source.connect(mixer);
    stream.getTracks()[0].onended = () => {
      source.disconnect();
      captured.delete(tab.id);
    };
  } catch {
    captured.delete(tab.id); // tried again when the tab changes
  }
}

async function start() {
  captured.add((await chrome.tabs.getCurrent()).id); // not this one
  const context = new AudioContext({ sampleRate: 48000 });
  await context.audioWorklet.addModule('encoder.js');
  const encoder = new AudioWorkletNode(context, 'encoder', { channelCount: 2, channelCountMode: 'explicit', numberOfOutputs: 1 });
  encoder.port.onmessage = ({ data }) => sendSound(btoa(String.fromCharCode(...data)));
  mixer = new GainNode(context);
  mixer.connect(encoder).connect(context.destination); // silent, but it keeps the encoder running
  chrome.tabs.onCreated.addListener(capture);
  chrome.tabs.onUpdated.addListener((id, change, tab) => capture(tab));
  (await chrome.tabs.query({})).forEach(capture);
  return context.state;
}
