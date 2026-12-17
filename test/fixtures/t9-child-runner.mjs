import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distDir = path.resolve(process.cwd(), 'dist');
const { runCli } = await import(pathToFileURL(path.join(distDir, 'cli.js')).href);
const { defaultRunCommand } = await import(pathToFileURL(path.join(distDir, 'local-media.js')).href);

const mode = process.env.T9_MODE; // 'create' | 'resume'
const homeDir = process.env.VIDEOFLOW_HOME;
const repoDir = process.env.T9_REPO_DIR;
const projectId = process.env.T9_PROJECT_ID;
const logFile = process.env.T9_LOG_FILE;
const readyFile = process.env.T9_READY_FILE;
const holdFile = process.env.T9_HOLD_FILE;
const pauseOnConcat = process.env.T9_PAUSE_ON_CONCAT === '1';
const holdOnConcat = process.env.T9_HOLD_ON_CONCAT === '1';
const useRealMedia = process.env.T9_REAL_MEDIA === '1';

function appendLog(event) {
  fs.appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, mode, event })}\n`, 'utf8');
}

function writeAudibleWav(filePath, durationMs = 600, sampleRate = 44_100) {
  const frames = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const dataSize = frames * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12_000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

const VALID_3_SHOT_JSON = JSON.stringify({
  topic: '为什么天空是蓝色的',
  scenes: [
    {
      id: 'scene_01',
      narration: '晴天抬头看，天空总是呈现清澈的蓝色。',
      visual: '蓝天与白云的广角画面',
      duration_ms: 1000,
      asset_id: 'still_sky',
    },
    {
      id: 'scene_02',
      narration: '太阳光其实由多种颜色的光混合而成。',
      visual: '阳光穿过大气层的示意图',
      duration_ms: 1000,
      asset_id: 'still_sun',
    },
    {
      id: 'scene_03',
      narration: '蓝光波长更短，更容易被大气分子散射。',
      visual: '地球大气层散射蓝光示意图',
      duration_ms: 1000,
      asset_id: 'still_earth',
    },
  ],
});

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const deps = {
  ...(useRealMedia
    ? {}
    : {
        which: (bin) => `/usr/local/bin/${bin}`,
        encoders: () => ' V..... libx264\n A..... aac\n',
        filters: () => ' TSC subtitles V->V Render text subtitles\n',
      }),
  proveIsolation: () => ({
    networkIsolation: { confirmed: true, detail: 'seatbelt loopback-only' },
    listenerOwnership: {
      confirmed: true,
      pid: process.pid,
      address: '127.0.0.1:11435',
      detail: 'owned by dedicated ollama',
    },
    localWeights: {
      confirmed: true,
      model: 'gpt-oss:20b',
      digest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      detail: 'verified local digest',
    },
    cloudDisabled: { confirmed: true, detail: 'no cloud fallback' },
  }),
  runAgent: async ({ profile }) => {
    appendLog('agent');
    const outIdx = profile.args.indexOf('-o');
    const outFile = outIdx >= 0 ? profile.args[outIdx + 1] : undefined;
    if (outFile) {
      fs.writeFileSync(outFile, VALID_3_SHOT_JSON, 'utf8');
    }
    return { exitCode: 0, aborted: false, durationMs: 5, stdout: '', stderr: '' };
  },
  synthesizeSpeech: ({ outWavPath }) => {
    appendLog('speech');
    writeAudibleWav(outWavPath, 600);
  },
  runCommand: (bin, args) => {
    if (bin.endsWith('ffprobe')) {
      appendLog('probe');
      if (useRealMedia) {
        return defaultRunCommand(bin, args);
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          streams: [
            { codec_type: 'video', codec_name: 'h264' },
            { codec_type: 'audio', codec_name: 'aac' },
          ],
          format: { duration: '3.900' },
        }),
        stderr: '',
      };
    }
    const isConcat = args.includes('concat');
    const isDecode = args.includes('-xerror');
    if (isDecode) {
      appendLog('decode');
    } else if (isConcat) {
      appendLog('concat');
      const outArg = args[args.length - 1];
      if (pauseOnConcat && outArg) {
        fs.mkdirSync(path.dirname(outArg), { recursive: true });
        fs.writeFileSync(outArg, Buffer.from('partial-concat-temp'));
        if (readyFile) {
          fs.writeFileSync(readyFile, `${process.pid}\n`, 'utf8');
        }
        // Wait indefinitely until killed with SIGKILL
        while (true) {
          sleepSync(100);
        }
      }
      if (holdOnConcat && holdFile) {
        if (readyFile) {
          fs.writeFileSync(readyFile, `${process.pid}\n`, 'utf8');
        }
        while (fs.existsSync(holdFile)) {
          sleepSync(25);
        }
      }
    }
    if (useRealMedia) {
      return defaultRunCommand(bin, args);
    }
    const outArg = args[args.length - 1];
    if (outArg && outArg !== '-' && outArg.endsWith('.mp4')) {
      fs.mkdirSync(path.dirname(outArg), { recursive: true });
      fs.writeFileSync(outArg, Buffer.from('mock-mp4-bytes'));
    }
    return { status: 0, stdout: '', stderr: '' };
  },
};

const argv =
  mode === 'create'
    ? ['create', '为什么天空是蓝色的', '--workflow', 'animated-explainer', '--project', projectId]
    : ['resume', projectId];

const res = await runCli(argv, {
  repoDir,
  homeDir,
  explainerDeps: deps,
});

process.stdout.write(res.stdout);
process.stderr.write(res.stderr);
process.exit(res.exitCode);
