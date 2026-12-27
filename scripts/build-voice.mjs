#!/usr/bin/env node
// Records the voice alerts: every sentence of ParkingVoice.clips(), in Russian
// and English, into assets/voice/<lang>/*.mp3. Run it again after changing a
// pkSay… phrase, the tariff or the free minutes (a test compares
// assets/voice/script.json with the translations and fails until you do), then
// bump VOICE_VERSION in js/parking-session.js.
//
//   python3 -m venv tts && tts/bin/pip install piper-tts
//   (download the two .onnx models below, each with its .onnx.json)
//   node scripts/build-voice.mjs --piper tts/bin/piper --voices <folder>
//
// Needs ffmpeg. Voices, both free for any use:
//   ru_RU-natasha-medium   SOVA TTS "Natasha", CC BY 4.0 (credited in js/vendor/LICENSES.txt)
//   en_US-ljspeech-high    LJ Speech, public domain
// from https://huggingface.co/rhasspy/piper-voices

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const option = (name) => process.argv[process.argv.indexOf(`--${name}`) + 1];
const piper = resolve(option('piper')), voices = resolve(option('voices'));

const LANGS = {
  // A touch slower than reading aloud: it is heard over an engine.
  ru: { model: 'ru_RU-natasha-medium', pace: 1.06 },
  en: { model: 'en_US-ljspeech-high', pace: 1.02 },
};
// Words the voices stress wrongly on their own.
const SAY = {
  ru: [[/сомони/g, 'сомони́'], [/потом/g, 'пото́м']],
  en: [[/somoni/g, 'somonee']],
};

const page = vm.createContext({
  console, Date, Intl,
  localStorage: { getItem: () => null, setItem() {} },
  document: { addEventListener() {} }, window: { addEventListener() {} },
});
for (const file of ['js/i18n.js', 'js/parking.js', 'js/parking-session.js']) {
  vm.runInContext(readFileSync(resolve(root, file), 'utf8'), page);
}
const script = JSON.parse(vm.runInContext(`JSON.stringify(Object.fromEntries(['ru', 'en'].map((lang) => [lang,
  Object.fromEntries(Object.entries(ParkingVoice.clips()).map(([name, [key, vars]]) => [name, ParkingVoice.text(lang, key, vars)]))])))`, page));

const temp = mkdtempSync(join(tmpdir(), 'nur-voice-'));
const jobs = Object.entries(script).flatMap(([lang, lines]) => Object.entries(lines).map(([name, text]) => async () => {
  const wav = join(temp, `${lang}-${name}.wav`);
  const spoken = SAY[lang].reduce((s, [from, to]) => s.replace(from, to), text);
  await run(piper, ['-m', join(voices, `${LANGS[lang].model}.onnx`), '-f', wav,
    '--length-scale', String(LANGS[lang].pace), '--sentence-silence', '0.28', '--', spoken]);
  mkdirSync(resolve(root, 'assets/voice', lang), { recursive: true });
  // Trim silence at both ends, even out the loudness, leave a soft tail.
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', wav, '-af',
    'silenceremove=start_periods=1:start_threshold=-50dB,areverse,silenceremove=start_periods=1:start_threshold=-50dB,areverse,' +
    'highpass=f=70,loudnorm=I=-16:TP=-1.5:LRA=7,apad=pad_dur=0.12',
    '-ac', '1', '-ar', '24000', '-b:a', '48k', resolve(root, 'assets/voice', lang, `${name}.mp3`)]);
}));
await Promise.all(Array.from({ length: Math.max(1, cpus().length >> 1) }, async () => {
  while (jobs.length) await jobs.shift()();
}));
rmSync(temp, { recursive: true, force: true });
writeFileSync(resolve(root, 'assets/voice/script.json'), `${JSON.stringify(script, null, 1)}\n`);
console.log(Object.entries(script).map(([lang, lines]) => `${lang}: ${Object.keys(lines).length} phrases`).join(', '));
