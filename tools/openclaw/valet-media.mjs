import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {encodeIma} from './passport-ima.mjs';

// Internal launch references never cross the device wire. A reference is bound to
// already-validated, connection-owned context, then removed after session creation.
export function createBookLaunches({now = Date.now} = {}) {
    const entries = new Map();
    function prune() { for (const [key, value] of entries) if (value.expires <= now()) entries.delete(key); }
    return {
        issue(context, model) {
            prune(); if (entries.size >= 32) throw Error('Book call launch slots are busy');
            const key = `valet-book:${randomBytes(24).toString('hex')}`;
            entries.set(key, {context: structuredClone(context), model, expires: now() + 30000}); return key;
        },
        get(key) { prune(); const value = entries.get(key); if (!value) throw Error('Book call launch expired'); return value; },
        remove(key) { entries.delete(key); }
    };
}
export const bookLaunches = createBookLaunches();

export function speechPcm(encoded, format, {spawnProcess = spawn, signal} = {}) {
    if (typeof encoded !== 'string' || encoded.length > 8 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded))
        return Promise.reject(Error('Invalid speech audio'));
    const audio = Buffer.from(encoded, 'base64');
    if (!audio.length) return Promise.reject(Error('Empty speech audio'));
    if (format === 'pcm_24000') {
        if (audio.length % 2 || audio.length > 24000 * 2 * 120) return Promise.reject(Error('Invalid PCM speech'));
        return Promise.resolve(audio);
    }
    // Conversion is local, bounded, and has no network-capable demuxer.
    return new Promise((resolve, reject) => {
        const process = spawnProcess('ffmpeg', ['-hide_banner','-loglevel','error','-nostdin','-protocol_whitelist','pipe',
            '-i','pipe:0','-t','120','-ac','1','-ar','24000','-f','s16le','pipe:1'], {stdio:['pipe','pipe','pipe'], signal});
        let done = false, total = 0; const chunks = [];
        const finish = error => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); if (error) { process.kill(); reject(error); } else resolve(Buffer.concat(chunks)); };
        const abort = () => finish(Error('Speech cancelled'));
        const timer = setTimeout(() => finish(Error('Speech conversion timeout')), 20000); timer.unref?.();
        signal?.addEventListener('abort', abort, {once:true});
        if (signal?.aborted) return abort();
        process.stdout.on('data', chunk => { total += chunk.length; if (total > 24000*2*120) finish(Error('Speech too long')); else chunks.push(chunk); });
        process.stderr.on('data', () => {}); process.stdin.on('error', () => {});
        process.on('error', () => finish(Error('Install ffmpeg on the gateway for this speech format')));
        process.on('close', code => finish(code || !total || total % 2 ? Error('Speech conversion failed') : null));
        process.stdin.end(audio);
    });
}
// 80 ms device frames (3840 bytes of 24 kHz PCM16) from PCM that arrives in pieces of any size;
// one IMA state and sequence across the whole answer.
export function createSpeechFramer() {
    const state = {index:0}; let sequence = 0, rest = Buffer.alloc(0);
    const frame = pcm => ({type:'audio', audioBase64:'passport-ima:' + encodeIma(pcm, state).toString('base64'), sequence:++sequence});
    return {
        push(chunk) {
            rest = rest.length ? Buffer.concat([rest, chunk]) : Buffer.from(chunk);
            const out = [];
            while (rest.length >= 3840) { out.push(frame(rest.subarray(0, 3840))); rest = rest.subarray(3840); }
            return out;
        },
        flush() {
            const tail = rest.subarray(0, rest.length - rest.length % 2); rest = Buffer.alloc(0);
            return tail.length ? [frame(tail)] : [];
        }
    };
}
export async function* speechFrames(pcm) {
    const framer = createSpeechFramer();
    yield* framer.push(pcm); yield* framer.flush();
}

export const MANDARIN_INSTRUCTIONS = '用自然、地道的标准普通话朗读，像中国大陆的播音员，语气亲切，不要带外国口音。';

// OpenAI streams the PCM while it is still generating: hand each piece on as it arrives, so the
// device starts speaking after the first ~0.5 s instead of after the whole answer (user 2026-12-09).
export async function* openaiSpeechStream(text, config, options = {}) {
    const response = await openaiSpeechResponse(text, config, options);
    let length = 0, odd = null;
    for await (let chunk of response.body) {
        chunk = Buffer.from(chunk);
        length += chunk.length; if (length > 24000*2*120) throw Error('Speech exceeds device limit');
        if (odd) { chunk = Buffer.concat([odd, chunk]); odd = null; }
        if (chunk.length % 2) { odd = chunk.subarray(chunk.length - 1); chunk = chunk.subarray(0, chunk.length - 1); }
        if (chunk.length) yield chunk;
    }
    if (!length || length % 2) throw Error('Invalid OpenAI PCM speech');
}
export async function openaiSpeech(text, config, options = {}) {
    const chunks = [];
    for await (const chunk of openaiSpeechStream(text, config, options)) chunks.push(chunk);
    return Buffer.concat(chunks);
}
async function openaiSpeechResponse(text, config, {signal, fetchImpl = fetch} = {}) {
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text)>4096) throw Error('Invalid speech text');
    const {lstat,readFile} = await import('node:fs/promises');
    const {homedir} = await import('node:os');
    const variable = config.apiKeyEnv ?? 'OPENAI_API_KEY';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) throw Error('Invalid speech credential variable');
    let key = process.env[variable];
    if (!key && config.apiKeyFile) {
        const file = config.apiKeyFile.replace(/^~(?=\/)/, homedir());
        const stat = await lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.mode & 0o077 || stat.size>4096) throw Error('Speech key file must be private (0600)');
        key = (await readFile(file,'utf8')).trim();
    }
    if (typeof key!=='string' || !key || /\s/.test(key)) throw Error('OpenAI speech credential unavailable');
    const url = new URL(config.url ?? 'https://api.openai.com/v1/audio/speech');
    if (url.protocol!=='https:' || /\s/.test(config.url ?? '') || url.username || url.password || url.search || url.hash) throw Error('Speech requires credential-free HTTPS');
    const model=config.model ?? 'gpt-4o-mini-tts', voice=config.voice ?? 'coral';
    if ([model,voice].some(x=>typeof x!=='string'||!x||x.length>128||/\s/.test(x))) throw Error('Invalid speech model or voice');
    // OpenAI's voices read Chinese with a foreign accent unless told otherwise (user 2026-12-09: 「洋腔洋调」).
    const instructions = config.instructions ?? (/[\u3400-\u9fff]/.test(text) ? MANDARIN_INSTRUCTIONS : undefined);
    if (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > 1000)) throw Error('Invalid speech instructions');
    const response = await fetchImpl(url,{method:'POST',redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(60000),...(signal?[signal]:[])]),
        headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify({input:text,model,voice,response_format:'pcm',...(instructions ? {instructions} : {})})});
    if (!response.ok) { await response.body?.cancel(); throw Error('OpenAI speech request failed; check credentials and model'); }
    return response;
}

// Debugging aid (speech.recordDir in the plugin config): keep what the device was sent — the text and
// the 24 kHz PCM as WAV — for the last 10 answers. Added 2026-12-09: the user heard English speech
// while the answer text was Chinese, and nothing on the gateway showed what had been sent.
export async function recordSpeechFile(dir, {runId, text, pcm}) {
    try {
        const {mkdir, writeFile, readdir, rm} = await import('node:fs/promises');
        const {homedir} = await import('node:os');
        const path = await import('node:path');
        const root = dir.replace(/^~(?=\/)/, homedir());
        await mkdir(root, {recursive: true, mode: 0o700});
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const base = path.join(root, `${stamp}-${String(runId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)}`);
        const head = Buffer.alloc(44);
        head.write('RIFF'); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
        head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(24000, 24); head.writeUInt32LE(48000, 28);
        head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
        await writeFile(base + '.wav', Buffer.concat([head, pcm]), {mode: 0o600});
        await writeFile(base + '.txt', String(text ?? ''), {mode: 0o600});
        const files = (await readdir(root)).filter(f => f.endsWith('.wav')).sort();
        for (const old of files.slice(0, Math.max(0, files.length - 10)))
            await Promise.all([rm(path.join(root, old), {force: true}), rm(path.join(root, old.replace(/\.wav$/, '.txt')), {force: true})]);
    } catch {}
}
